// What the Settings page's "Load from a file" window works out in the browser: the ticks, the button's count, the apply's body, and the
// notes on a card that follow the ticks. Pure: the window holds the state and the calls.

import type { ItemList } from '@aim/core/settings-file';
import { removingAfterImport } from '@aim/core/settings-file';
import { trimRules } from '@aim/core/rules';
import type { CardView, FileList, ItemView } from '../server/settings-file-list.ts';
import { formatTimestamp } from './format.ts';
import { PROBLEM, afterImportLine, trimmedLines } from './settings-file-notes.ts';

/** The keys typed in the list: item key, then the secret field's dotted path, then the text. */
export type Typed = Record<string, Record<string, string>>;

/** What is ticked: item keys (`list:id`), the general settings, card ids. */
export interface Ticks {
  items: ReadonlySet<string>;
  general: boolean;
  cards: ReadonlySet<string>;
}

/** The ids of the destinations and transforms this machine has. */
export interface HereIds {
  exporters: readonly string[];
  transforms: readonly string[];
}

export interface ApplyBody {
  file: unknown;
  password?: string;
  revision: number;
  ticked: { items: string[]; general: boolean; cards: string[] };
  keys: Typed;
}

/** The four lists of items, in the order the window shows them, each under the name the Settings page gives it. */
export const ITEM_GROUPS: ReadonlyArray<{ list: ItemList; title: string }> = [
  { list: 'exporters', title: 'Destinations' },
  { list: 'transforms', title: 'Transforms' },
  { list: 'notifiers', title: 'Notifiers' },
  { list: 'sources', title: 'Sources' },
];

export const MARK_TEXT: Record<ItemView['mark'], string> = {
  new: 'new',
  replaces: 'replaces the one here',
  same: 'already the same',
  not_on_system: 'not on this system',
  cannot_come_in: 'cannot come in',
};

export const CARD_MARK_TEXT: Record<CardView['mark'], string> = {
  new: 'new',
  replaces: 'replaces what is set here',
  same: 'already the same',
  cannot_come_in: 'cannot come in',
};

const PLATFORM_NAME: Record<FileList['head']['platform'], string> = { win32: 'Windows', linux: 'Linux', darwin: 'macOS' };

/** "From: AIM 1.20.9 on Windows, 2026-12-28, without passwords and keys"; the day is the one `tz` shows. */
export function headLine(head: FileList['head'], tz: string): string {
  const day = formatTimestamp(head.saved_at, tz).slice(0, 10);
  return `From: AIM ${head.aim_version} on ${PLATFORM_NAME[head.platform]}, ${day}, ${head.secrets ? 'with' : 'without'} passwords and keys`;
}

/** What a card is called in the list: its nickname, else the label it was read with, else its id. */
export const cardName = (card: Pick<CardView, 'id' | 'nickname' | 'label'>): string => card.nickname ?? card.label ?? card.id;

// ── The ticks ────────────────────────────────────────────────────────────────

/** Whether the general settings can be ticked: the file changes some, and the check found nothing wrong with them. */
export const generalTickable = (list: FileList): boolean => list.general !== null && list.general.errors.length === 0;

/** The list's own ticks: the new items and cards are ticked, whatever would replace something is not, and the general settings never are. */
export function initialTicks(list: FileList): Ticks {
  return {
    items: new Set(list.items.filter((item) => item.ticked).map((item) => item.key)),
    general: false,
    cards: new Set(list.cards.filter((card) => card.ticked).map((card) => card.id)),
  };
}

/**
 * The ticks across a new list: what was in the old list with the same mark keeps its tick (if it can still be ticked), what is new, or
 * what the new list marks otherwise (a new item that now replaces one), takes the new list's word.
 */
export function keepTicks(before: FileList, mine: Ticks, after: FileList): Ticks {
  const itemMarks = new Map(before.items.map((item) => [item.key, item.mark]));
  const cardMarks = new Map(before.cards.map((card) => [card.id, card.mark]));
  return {
    items: new Set(after.items.filter((item) => (itemMarks.get(item.key) === item.mark ? mine.items.has(item.key) && item.tickable : item.ticked)).map((item) => item.key)),
    general: generalTickable(after) && mine.general,
    cards: new Set(after.cards.filter((card) => (cardMarks.get(card.id) === card.mark ? mine.cards.has(card.id) && card.tickable : card.ticked)).map((card) => card.id)),
  };
}

/** `ticks` with the item `key` ticked or not. */
export function withItemTick(ticks: Ticks, key: string, on: boolean): Ticks {
  const rest = [...ticks.items].filter((one) => one !== key);
  return { ...ticks, items: new Set(on ? [...rest, key] : rest) };
}

/** `ticks` with the cards `ids` ticked or not. */
export function withCardTicks(ticks: Ticks, ids: readonly string[], on: boolean): Ticks {
  const rest = [...ticks.cards].filter((id) => !ids.includes(id));
  return { ...ticks, cards: new Set(on ? [...rest, ...ids] : rest) };
}

const filledBox = (typed: Typed, item: ItemView, path: string): boolean => (typed[item.key]?.[path] ?? '') !== '';

/** Whether an item may be ticked now: the list says it can come in, and every key box it needs holds something. */
export function canTick(item: ItemView, typed: Typed): boolean {
  return item.tickable && item.keys.every((box) => !box.required || filledBox(typed, item, box.path));
}

/**
 * The ticks and the typed keys after `text` is typed in the box at `path` of `item`. A box the item needs, emptied again, takes the
 * item's tick with it: filling it again does not tick the item on its own.
 */
export function afterTyping(ticks: Ticks, typed: Typed, item: ItemView, path: string, text: string): { ticks: Ticks; typed: Typed } {
  const next: Typed = { ...typed, [item.key]: { ...typed[item.key], [path]: text } };
  const needed = item.keys.some((box) => box.required && box.path === path);
  return { typed: next, ticks: text === '' && needed ? withItemTick(ticks, item.key, false) : ticks };
}

/** The ticks that count: an item ticked and then left without a key it needs counts as unticked. */
export function ticksInEffect(list: FileList, ticks: Ticks, typed: Typed): Ticks {
  return {
    items: new Set(list.items.filter((item) => ticks.items.has(item.key) && canTick(item, typed)).map((item) => item.key)),
    general: generalTickable(list) && ticks.general,
    cards: new Set(list.cards.filter((card) => ticks.cards.has(card.id) && card.tickable).map((card) => card.id)),
  };
}

export interface Counts {
  items: number;
  cards: number;
}

/** What the Load button counts: the ticked items, the general settings as one more, and the ticked cards. */
export function loadCounts(list: FileList, ticks: Ticks, typed: Typed): Counts {
  const live = ticksInEffect(list, ticks, typed);
  return { items: live.items.size + (live.general ? 1 : 0), cards: live.cards.size };
}

/** "Load 6 items and 11 cards", the singular for one. */
export function loadLabel(counts: Counts): string {
  const items = counts.items === 1 ? 'item' : 'items';
  const cards = counts.cards === 1 ? 'card' : 'cards';
  return `Load ${counts.items} ${items} and ${counts.cards} ${cards}`;
}

/** The apply's body: the file again, the revision the list was built on, what is ticked, and the keys typed for the ticked items (no empty box). */
export function applyBody(file: unknown, password: string | undefined, list: FileList, ticks: Ticks, typed: Typed): ApplyBody {
  const live = ticksInEffect(list, ticks, typed);
  const items = list.items.filter((item) => live.items.has(item.key));
  const keys: Typed = {};
  for (const item of items) {
    const boxes = Object.entries(typed[item.key] ?? {}).filter(([, text]) => text !== '');
    if (boxes.length > 0) keys[item.key] = Object.fromEntries(boxes);
  }
  return {
    file,
    ...(password === undefined ? {} : { password }),
    revision: list.revision,
    ticked: { items: items.map((item) => item.key), general: live.general, cards: list.cards.filter((card) => live.cards.has(card.id)).map((card) => card.id) },
    keys,
  };
}

// ── The notes on a card ──────────────────────────────────────────────────────

/**
 * The ids of the destinations and transforms that will be here once what is ticked has come in. An id of this machine's that a file item
 * has too, and that is not ticked, is left out: a card that names it meant the file's item, not this machine's.
 */
function presentAfter(list: FileList, ticks: Ticks, here: HereIds): { exporters: ReadonlySet<string>; transforms: ReadonlySet<string> } {
  const comingIn = (which: ItemList): string[] => list.items.filter((item) => item.list === which && ticks.items.has(item.key)).map((item) => item.id);
  const meantByFile = (which: ItemList): ReadonlySet<string> => new Set(list.items.filter((item) => item.list === which && item.idTaken && !ticks.items.has(item.key)).map((item) => item.id));
  const kept = (which: 'exporters' | 'transforms'): string[] => here[which].filter((id) => !meantByFile(which).has(id));
  return {
    exporters: new Set([...kept('exporters'), ...comingIn('exporters')]),
    transforms: new Set([...kept('transforms'), ...comingIn('transforms')]),
  };
}

/**
 * What a card's rules lose as the ticks stand: one line names what the card no longer uses (each destination or transform that will not be
 * here), and when that leaves no destination a second line says the card sends its files nowhere until one is picked; after those lines, one
 * says when its rules move or delete the files after import. A card that cannot come in keeps the list's words on why; a card with no rules, or one already the same, has none. `ticks` are the
 * ticks in effect.
 */
export function cardNotes(list: FileList, card: CardView, ticks: Ticks, here: HereIds): string[] {
  if (card.mark === 'cannot_come_in') return card.notes.filter((note) => note.startsWith(PROBLEM));
  if (card.mark === 'same' || card.rules === null) return [];
  const removes = afterImportLine(removingAfterImport(card.rules.after_import));
  const { rules, taken } = trimRules(card.rules, presentAfter(list, ticks, here));
  if (taken.length === 0) return removes;
  const nameOf = (id: string): string => list.items.find((item) => item.id === id && (item.list === 'exporters' || item.list === 'transforms'))?.name ?? id;
  const emptied = (card.rules.exporters ?? []).length > 0 && (rules.exporters ?? []).length === 0;
  return [...trimmedLines(taken.map((id) => nameOf(id)), emptied), ...removes];
}

/** A row's mark and notes for the page: a row that cannot come in says why in its mark, and keeps its other notes. */
export function rowLines(markText: string, notes: readonly string[]): { mark: string; notes: string[] } {
  const why = notes.find((note) => note.startsWith(`${PROBLEM}: `));
  if (why === undefined) return { mark: markText, notes: [...notes] };
  return { mark: why, notes: notes.filter((note) => note !== why) };
}
