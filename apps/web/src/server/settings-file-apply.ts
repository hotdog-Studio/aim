import type { Db } from '@aim/core/db';
import { cardsToWrite, markGeneral } from '@aim/core/settings-file';
import type { ItemMark, MergeChoice } from '@aim/core/settings-file';
import type { AppSettings } from '@aim/core/settings';
import type { FieldError } from '@aim/core/util';
import { buildList } from './settings-file-list.ts';
import type { FileList } from './settings-file-list.ts';
import { MergeRefusedError, blame, comes, keysOf, loadContext, marksOf, offeredKeys, openFile, planMerge, presentOf, trialCards, trimNotes, unboxedNote, unclaimed } from './settings-file-plan.ts';
import type { CardToWrite, Context, ImportAnswer, Plan } from './settings-file-plan.ts';
import type { SettingsFileApplyBody } from './settings-file.ts';
import { persistSettings, validateDocument } from './settings.ts';
import { SLOW_TIMEOUT_MS, WorkerDownError, workerJson } from './worker-client.ts';

/** Text of a file that reaches the console: its shape cut down, so a line of the log is never what the file says. */
const plain = (text: string): string => text.replaceAll(/[^\w.+-]/g, '?').slice(0, 40);

// ── Applying ─────────────────────────────────────────────────────────────────

export interface ApplyAnswer {
  ok: true;
  revision: number;
  reloaded: boolean;
  came_in: string[];
  switched_off: Array<{ key: string; why: string }>;
  left_out: Array<{ key: string; why: string }>;
  cards: { written: boolean; count: number };
  /** Only when the settings came in and the cards did not. */
  message?: string;
}

export type ApplyResult =
  | { kind: 'applied'; answer: ApplyAnswer }
  | { kind: 'stale'; list: FileList }
  | { kind: 'refused'; items: Array<{ key: string; errors: string[] }>; cards: Array<{ id: string; errors: string[] }>; errors: FieldError[] };

export const CARDS_NOT_WRITTEN = 'The settings came in; the cards did not. Load the file again for the cards.';

interface Checked {
  plan: Plan;
  cards: CardToWrite[];
  marks: ItemMark[];
  /** The general settings are ticked and would change. */
  general: boolean;
  /** Something for the document is ticked: an item that can come in, or the general settings that would change. */
  changesDocument: boolean;
}

/** The whole of what is ticked, checked as one: the document by the worker's validate, the cards by its trial. A refusal saves nothing. */
async function checkTicked(ctx: Context, input: SettingsFileApplyBody): Promise<Checked | Extract<ApplyResult, { kind: 'refused' }>> {
  const marks = marksOf(ctx);
  const choice: MergeChoice = { items: input.ticked.items, general: input.ticked.general };
  let plan: Plan;
  try {
    plan = await planMerge(ctx, choice, offeredKeys(ctx, marks, input.keys));
  } catch (e) {
    if (e instanceof MergeRefusedError) return { kind: 'refused', items: [], cards: [], errors: [{ path: '', message: e.message }] };
    throw e;
  }
  const general = input.ticked.general && markGeneral(ctx.opened.body.settings.general, ctx.here.general).mark === 'replaces';
  const blamed = blame(await validateDocument(plan.settings), ctx, plan, new Set(input.ticked.items), general);
  const hidden = unclaimed(marks, new Set(input.ticked.items));
  const cards = cardsToWrite(ctx.opened.body.cards, input.ticked.cards, presentOf(plan.settings, hidden), plan.ids);
  const refused = (await trialCards(cards, plan.settings)).filter((one) => one.errors.length > 0);
  if (blamed.byItem.size === 0 && blamed.loose.length === 0 && refused.length === 0) {
    const ticked = new Set(input.ticked.items);
    return { plan, cards, marks, general, changesDocument: general || marks.some((mark) => comes(mark.mark) && ticked.has(mark.key)) };
  }
  return {
    kind: 'refused',
    items: [...blamed.byItem].map(([key, errors]) => ({ key, errors: errors.map((error) => error.message) })),
    cards: refused.map((one) => ({ id: one.id, errors: one.errors.map((error) => error.message) })),
    errors: blamed.loose,
  };
}

/** The log line when the document came in and the cards did not; the reason follows. */
const CARDS_NOT_WRITTEN_LOG = 'The settings came in, but the cards could not be written:';

/** The longest a worker's sentence is logged: well above any it says, so none is cut in practice. */
const LOGGED_SENTENCE_MAX = 200;

/**
 * A worker's words as one line of the log, readable: what could split or forge a line (control characters, line and paragraph separators, the
 * bidirectional overrides and isolates) becomes a space, and a text over `LOGGED_SENTENCE_MAX` characters ends with a mark where it is cut.
 */
function oneLine(text: string): string {
  const clean = text.replaceAll(/[\p{Cc}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069]+/gu, ' ').trim();
  return clean.length > LOGGED_SENTENCE_MAX ? `${clean.slice(0, LOGGED_SENTENCE_MAX)}…` : clean;
}

/** The cards the worker refused at the write, each as `<id>: <path>: <message>` for every error of it, joined with a semicolon. */
function refusedCards(answer: ImportAnswer): string {
  const lines = answer.cards.flatMap((card) => card.errors.map((error) => `${plain(card.id)}: ${oneLine(error.path)}: ${oneLine(error.message)}`));
  return lines.length === 0 ? 'the import service did not write them' : lines.join('; ');
}

/** The cards written in one call after the document was. Whatever goes wrong here is told, never thrown: the settings are already in. */
async function writeCards(cards: readonly CardToWrite[], settings: AppSettings): Promise<{ written: boolean; count: number }> {
  if (cards.length === 0) return { written: true, count: 0 };
  try {
    const answer = await workerJson<ImportAnswer>('/volumes/import', {
      method: 'POST',
      body: JSON.stringify({ cards: cards.map((one) => one.card), settings, trial: false }),
      timeoutMs: SLOW_TIMEOUT_MS,
    });
    if (answer.written) return { written: true, count: cards.length };
    // A card's check failed at the real write (something changed since the trial): say which card and why, as a thrown error is said.
    console.error(CARDS_NOT_WRITTEN_LOG, refusedCards(answer));
  } catch (e) {
    if (!(e instanceof WorkerDownError)) console.error(CARDS_NOT_WRITTEN_LOG, e);
  }
  return { written: false, count: cards.length };
}

/** Why a card's rules lost names: what `trimNotes` says of it, in one line. */
function trimmedWhy(ctx: Context, one: CardToWrite): string {
  const original = ctx.opened.body.cards.find((card) => card.id === one.card.id) ?? one.card;
  return trimNotes(ctx, original, one).join('; ');
}

function answerOf(ctx: Context, input: SettingsFileApplyBody, checked: Checked, written: { revision: number; reloaded: boolean }, cards: { written: boolean; count: number }): ApplyAnswer {
  const ticked = new Set(input.ticked.items);
  const members = checked.marks.filter((mark) => ticked.has(mark.key));
  const unlisted = members.filter((mark) => mark.mark === 'not_on_system').map((mark) => ({ key: mark.key, why: 'not on this system' }));
  const unboxed = members.flatMap((mark) => {
    const paths = keysOf(ctx, mark).unboxed;
    return paths.length === 0 ? [] : [{ key: mark.key, why: paths.map((path) => unboxedNote(path)).join('; ') }];
  });
  const trimmed = checked.cards.filter((one) => one.taken.length > 0).map((one) => ({ key: `cards:${one.card.id}`, why: trimmedWhy(ctx, one) }));
  return {
    ok: true,
    revision: written.revision,
    reloaded: written.reloaded,
    came_in: [...members.filter((mark) => comes(mark.mark)).map((mark) => mark.key), ...(checked.general ? ['general'] : [])],
    switched_off: [...checked.plan.off].map(([key, reasons]) => ({ key, why: reasons.join('; ') })),
    left_out: [...unlisted, ...unboxed, ...trimmed],
    cards,
    ...(cards.written ? {} : { message: CARDS_NOT_WRITTEN }),
  };
}

/**
 * Brings in what was ticked, through the checks a save on the Settings page runs. The file is opened again (the server holds nothing
 * between the calls). A revision other than the stored one gives a new list and saves nothing, and so does a refusal in the check.
 * Then, in order: the document (one compare-and-swap write and the reload), then the cards in one call. A worker that is down before
 * the document is written throws, with nothing saved; one lost after it answers with `cards.written: false` and the message.
 */
export async function applyFromFile(db: Db, input: SettingsFileApplyBody): Promise<ApplyResult> {
  const opened = await openFile(input.file, input.password);
  const ctx = await loadContext(db, opened);
  if (input.revision !== ctx.revision) return { kind: 'stale', list: await buildList(db, ctx) };
  const checked = await checkTicked(ctx, input);
  if ('kind' in checked) return checked;
  // Nothing for the document ticked: it is not written, so the revision stays and the worker is not asked to reload what it already runs on.
  const written = checked.changesDocument ? await persistSettings(db, checked.plan.settings, input.revision) : { revision: ctx.revision, reloaded: true };
  if (written === undefined) return { kind: 'stale', list: await buildList(db, await loadContext(db, opened)) };
  const cards = await writeCards(checked.cards, checked.plan.settings);
  const answer = answerOf(ctx, input, checked, written, cards);
  const { head } = opened;
  console.info(
    `Settings loaded from a file made by AIM ${plain(head.aim_version)} on ${plain(head.platform)}: ${answer.came_in.length} items and ${cards.written ? cards.count : 0} cards in, ${answer.switched_off.length} switched off, ${answer.left_out.length} left out`,
  );
  return { kind: 'applied', answer };
}
