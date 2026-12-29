import type { z } from 'zod';
import type { Db } from '@aim/core/db';
import { HttpError } from '@aim/core/events';
import type { ToolView } from '@aim/core/events';
import type { CardRules } from '@aim/core/rules';
import { stripSecrets } from '@aim/core/secrets';
import type { JsonSchema } from '@aim/core/secrets';
import type { AppSettings } from '@aim/core/settings';
import { cardsToWrite, itemRemovesFiles, markCards, markGeneral, removingAfterImport } from '@aim/core/settings-file';
import type { CardMark, ItemMark, MergeChoice, RemovingAfterImport, SettingsFileHead } from '@aim/core/settings-file';
import { GENERAL_KEY, afterImportLine, switchedOffNote } from '../lib/settings-file-notes.ts';
import { needsNotes } from '../lib/tools.ts';
import { settingsHealth } from './dashboard.ts';
import { MergeRefusedError, mapLists, NEED_KIND, blame, comes, instancesOf, keysOf, loadContext, marksOf, openFile, planMerge, presentOf, trialCards, trimNotes, unboxedNote } from './settings-file-plan.ts';
import type { CardToWrite, Config, Context, ImportAnswer, Instance, KeyBox, Plan, Typed } from './settings-file-plan.ts';
import { volumeCards } from './settings-file.ts';
import type { SettingsFileReadBodySchema } from './settings-file.ts';
import { declaredOnly, validateDocument } from './settings.ts';

// ── The list ─────────────────────────────────────────────────────────────────

type ViewMark = ItemMark['mark'] | 'cannot_come_in';

export interface ItemView extends Omit<ItemMark, 'mark'> {
  mark: ViewMark;
  notes: string[];
  keys: Array<{ path: string; label: string; required: boolean; masked: boolean }>;
  /** The item's config without its secrets. */
  values: Config;
  tickable: boolean;
  ticked: boolean;
}

export interface CardView extends Omit<CardMark, 'mark'> {
  mark: CardMark['mark'] | 'cannot_come_in';
  label: string | null;
  nickname: string | null;
  /** The rules as the file has them, whole: the browser trims them again as the ticks change. */
  rules: CardRules | null;
  notes: string[];
  tickable: boolean;
  ticked: boolean;
}

export interface FileList {
  head: Pick<SettingsFileHead, 'aim_version' | 'platform' | 'packaging' | 'saved_at' | 'secrets'>;
  revision: number;
  items: ItemView[];
  /** The general settings as one item that would change values; `errors` is what the check found on them (they then cannot come in). */
  general: { mark: 'replaces'; changes: string[]; errors: string[] } | null;
  cards: CardView[];
  /** What the check found that is on no item of the file (a stored document that is already invalid); the apply refuses on it. */
  errors: string[];
}

/** What the check says of one item of the file: its boxes, the keys it cannot be saved without, and the words that stop it. */
interface ItemState {
  mark: ItemMark;
  boxes: KeyBox[];
  unboxed: string[];
  required: ReadonlySet<string>;
  problem: string | undefined;
}

function stateOf(ctx: Context, mark: ItemMark, errors: ReadonlyArray<{ rest: string; message: string }>): ItemState {
  const { boxes, unboxed } = keysOf(ctx, mark);
  const onBox = (rest: string): boolean => boxes.some((box) => rest === `config.${box.path}`);
  return {
    mark,
    boxes,
    unboxed,
    required: new Set(boxes.filter((box) => errors.some((error) => error.rest === `config.${box.path}`)).map((box) => box.path)),
    problem: errors.find((error) => !onBox(error.rest))?.message,
  };
}

async function toolsReport(): Promise<ToolView[]> {
  return (await settingsHealth()).tools;
}

function valuesOf(item: Instance, schema: JsonSchema | undefined): Config {
  return schema === undefined ? {} : stripSecrets(declaredOnly(item.config, schema) as Config, schema);
}

/** What the file's item does to the files after an import when it takes them away, for an item that can come in; else nothing. */
function removalOf(ctx: Context, mark: ItemMark): RemovingAfterImport | undefined {
  const item = comes(mark.mark) ? instancesOf(ctx.opened.body.settings, mark.list).find((one) => one.id === mark.id) : undefined;
  return item === undefined ? undefined : itemRemovesFiles(mark.list, item.config);
}

function noteLines(state: ItemState, plan: Plan, tools: readonly ToolView[], removes: RemovingAfterImport | undefined): string[] {
  const { mark } = state;
  const needs = NEED_KIND[mark.list];
  return [
    ...(plan.off.get(mark.key) ?? []).map((reason) => switchedOffNote(reason)),
    ...afterImportLine(removes),
    ...(comes(mark.mark) && needs !== undefined ? needsNotes(tools, needs, mark.type) : []),
    ...(mark.mark === 'new' && mark.sameName ? ['another one here has the same name'] : []),
    ...state.unboxed.map((path) => unboxedNote(path)),
    ...(state.problem === undefined ? [] : [`cannot come in: ${state.problem}`]),
  ];
}

function itemView(ctx: Context, state: ItemState, plan: Plan, tools: readonly ToolView[]): ItemView {
  const { mark } = state;
  const item = instancesOf(ctx.opened.body.settings, mark.list).find((one) => one.id === mark.id);
  const blocked = state.problem !== undefined;
  const tickable = comes(mark.mark) && !blocked;
  const removes = removalOf(ctx, mark);
  return {
    ...mark,
    mark: blocked ? 'cannot_come_in' : mark.mark,
    notes: noteLines(state, plan, tools, removes),
    keys: state.boxes.map((box) => ({ ...box, required: state.required.has(box.path) })),
    values: item === undefined ? {} : valuesOf(item, ctx.schemaOf(mark.list, mark.type)),
    tickable,
    // A new item starts ticked, unless it needs a key still or takes the files away after an import: that takes a tick given on purpose.
    ticked: tickable && mark.mark === 'new' && state.required.size === 0 && removes === undefined,
  };
}

/** The settings with the file's items that cannot come in (by their merged ids) taken out: what a card's rules are checked against. */
function withoutItems(settings: AppSettings, gone: ReadonlySet<string>): AppSettings {
  return mapLists(settings, (_list, items) => items.filter((item) => !gone.has(item.id)));
}

function cardViews(ctx: Context, marks: readonly CardMark[], written: readonly CardToWrite[], trial: ImportAnswer['cards']): CardView[] {
  return marks.map((mark) => {
    const card = ctx.opened.body.cards.find((one) => one.id === mark.id);
    const mine = written.find((one) => one.card.id === mark.id);
    const problem = trial.find((one) => one.id === mark.id)?.errors[0]?.message;
    const tickable = mark.mark !== 'same' && problem === undefined;
    const removes = mark.mark === 'same' ? undefined : removingAfterImport(card?.rules?.after_import);
    return {
      ...mark,
      mark: problem === undefined ? mark.mark : 'cannot_come_in',
      label: card?.label ?? null,
      nickname: card?.nickname ?? null,
      rules: card?.rules ?? null,
      notes: [...(card === undefined || mine === undefined ? [] : trimNotes(ctx, card, mine)), ...afterImportLine(removes), ...(problem === undefined ? [] : [`cannot come in: ${problem}`])],
      tickable,
      // A new card starts ticked, unless its rules take the files away after an import: that takes a tick given on purpose.
      ticked: tickable && mark.mark === 'new' && removes === undefined,
    };
  });
}

/**
 * The list a load shows: each item, the general settings and each card of the file with its mark, notes and boxes. The worker is asked
 * about the folders and for one check of the document as it would be with every item that can come in; a card's rules are checked
 * against that document too, without the items that failed it.
 */
export async function buildList(db: Db, ctx: Context): Promise<FileList> {
  const { body, head } = ctx.opened;
  const marks = marksOf(ctx);
  const general = markGeneral(body.settings.general, ctx.here.general);
  const choice: MergeChoice = { items: marks.filter((mark) => comes(mark.mark)).map((mark) => mark.key), general: general.mark === 'replaces' };
  const plan = await planOrRefuse(ctx, choice, {});
  const blamed = blame(await validateDocument(plan.settings), ctx, plan, new Set(choice.items), choice.general);
  const states = marks.map((mark) => stateOf(ctx, mark, blamed.byItem.get(mark.key) ?? []));
  const gone = new Set(states.filter((state) => state.problem !== undefined && state.mark.mark === 'new').map((state) => plan.ids[state.mark.id] ?? state.mark.id));
  const here = volumeCards(db);
  const cardMarks = markCards(body.cards, here);
  const written = cardsToWrite(body.cards, body.cards.map((card) => card.id), presentOf(withoutItems(plan.settings, gone)), plan.ids);
  const trial = await trialCards(written, withoutItems(plan.settings, gone));
  const tools = await toolsReport();
  return {
    head: { aim_version: head.aim_version, platform: head.platform, packaging: head.packaging, saved_at: head.saved_at, secrets: ctx.opened.secrets },
    revision: ctx.revision,
    items: states.map((state) => itemView(ctx, state, plan, tools)),
    general: general.mark === 'replaces' ? { mark: 'replaces', changes: general.changes, errors: (blamed.byItem.get(GENERAL_KEY) ?? []).map((one) => one.message) } : null,
    cards: cardViews(ctx, cardMarks, written, trial),
    errors: blamed.loose.map((error) => error.message),
  };
}

/** `planMerge`, with a file the merge does not fit refused as a file. */
async function planOrRefuse(ctx: Context, choice: MergeChoice, keys: Typed): Promise<Plan> {
  try {
    return await planMerge(ctx, choice, keys);
  } catch (e) {
    if (e instanceof MergeRefusedError) throw new HttpError(400, 'file', { message: `This file does not fit the settings here: ${e.message}` });
    throw e;
  }
}

/** A file read into the list the owner ticks. Refusals (400): `password`, `locked` and `file`, as `openFile` gives them. */
export async function readToList(db: Db, input: z.infer<typeof SettingsFileReadBodySchema>): Promise<FileList> {
  return buildList(db, await loadContext(db, await openFile(input.file, input.password)));
}
