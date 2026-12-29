'use client';

import { Fragment, useId } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { CARD_MARK_TEXT, ITEM_GROUPS, MARK_TEXT, canTick, cardName, cardNotes, rowLines } from '../../lib/settings-file-client.ts';
import type { HereIds, Ticks, Typed } from '../../lib/settings-file-client.ts';
import { GENERAL_KEY, PROBLEM, isAfterImportLine, movingCardsLine, problemLines } from '../../lib/settings-file-notes.ts';
import type { CardView, FileList, ItemView } from '../../server/settings-file-list.ts';
import { Details } from '../ui/Details.tsx';
import { Field } from '../ui/Field.tsx';
import { ERROR, HINT, MUTED } from '../ui/text.ts';
import { generalLabel } from './ImportBehaviour.tsx';

/** What the checks refused on a load, by item key and by card id; the rest is `errors`. */
export interface Refusal {
  items: Readonly<Record<string, readonly string[]>>;
  cards: Readonly<Record<string, readonly string[]>>;
  errors: readonly string[];
}

interface Tick {
  checked: boolean;
  disabled: boolean;
  /** Some but not all of what the box stands for is ticked. */
  mixed?: boolean;
  /** The id of the line that says why the box is off, so a screen reader hears it with the box. */
  describedBy?: string;
  onChange(on: boolean): void;
}

/** A row's first line: its tick box (when it can have one), its name and its mark. */
function RowHead({ name, mark, tick }: Readonly<{ name: string; mark: string; tick?: Tick }>): ReactElement {
  const markClass = mark.startsWith(PROBLEM) ? ERROR : MUTED;
  return (
    <div className="flex flex-wrap items-baseline gap-x-2">
      {tick === undefined ? (
        <span>{name}</span>
      ) : (
        <label className="flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={tick.checked}
            disabled={tick.disabled}
            aria-describedby={tick.describedBy}
            ref={(box) => {
              if (box !== null) box.indeterminate = tick.mixed === true;
            }}
            onChange={(e) => tick.onChange(e.target.checked)}
          />
          <span>{name}</span>
        </label>
      )}
      <span className={markClass}>{mark}</span>
    </div>
  );
}

/** Lines under a row, small and indented under its name. */
function RowNotes({ lines, tone = HINT, id }: Readonly<{ lines: readonly string[]; tone?: string; id?: string }>): ReactElement | null {
  if (lines.length === 0) return null;
  return (
    <ul id={id} className={`ml-5 ${tone}`}>
      {lines.map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ul>
  );
}

function Group({ title, children }: Readonly<{ title: string; children: ReactNode }>): ReactElement {
  const id = useId();
  return (
    <section aria-labelledby={id} className="space-y-1">
      <h4 id={id} className="font-semibold">
        {title}
      </h4>
      <ul className="divide-y divide-zinc-200 dark:divide-zinc-800">{children}</ul>
    </section>
  );
}

/** An item's values without its secrets: name and value, the value as text. */
function Values({ values }: Readonly<{ values: ItemView['values'] }>): ReactElement {
  const entries = Object.entries(values);
  if (entries.length === 0) return <p className={HINT}>No values.</p>;
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 font-mono text-xs">
      {entries.map(([name, value]) => (
        <Fragment key={name}>
          <dt className={MUTED}>{name}</dt>
          <dd className="break-all">{typeof value === 'string' ? value : JSON.stringify(value)}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

function ItemRow({
  item,
  ticked,
  typed,
  refused,
  onTick,
  onType,
}: Readonly<{
  item: ItemView;
  ticked: boolean;
  typed: Typed;
  refused: readonly string[];
  onTick(key: string, on: boolean): void;
  onType(item: ItemView, path: string, text: string): void;
}>): ReactElement {
  const lines = rowLines(MARK_TEXT[item.mark], item.notes);
  const neededId = useId();
  const needed = item.keys.filter((box) => box.required && (typed[item.key]?.[box.path] ?? '') === '').map((box) => `${box.label} is needed to load this`);
  const describedBy = needed.length === 0 ? undefined : neededId;
  return (
    <li aria-label={item.name} className="space-y-1 py-1.5">
      <RowHead
        name={item.name}
        mark={lines.mark}
        tick={
          item.tickable
            ? { checked: ticked, disabled: !canTick(item, typed), describedBy, onChange: (on) => onTick(item.key, on) }
            : undefined
        }
      />
      <RowNotes lines={lines.notes} />
      <RowNotes id={neededId} lines={needed} />
      <RowNotes lines={problemLines(refused)} tone={`text-xs ${ERROR}`} />
      {item.keys.map((box) => (
        <div key={box.path} className="ml-5 max-w-sm">
          <Field label={box.label}>
            <input
              type={box.masked ? 'password' : 'text'}
              autoComplete="off"
              className="w-full"
              aria-label={`${box.label} for ${item.name}`}
              value={typed[item.key]?.[box.path] ?? ''}
              onChange={(e) => onType(item, box.path, e.target.value)}
            />
          </Field>
        </div>
      ))}
      <div className="ml-5">
        <Details
          summary={
            <>
              See details…<span className="sr-only"> of {item.name}</span>
            </>
          }
        >
          <Values values={item.values} />
        </Details>
      </div>
    </li>
  );
}

/** The general settings as one row: its values that would change, or, when the check refused them, why they cannot come in (no box). */
function GeneralRow({
  general,
  ticked,
  refused,
  onTick,
}: Readonly<{ general: NonNullable<FileList['general']>; ticked: boolean; refused: readonly string[]; onTick(on: boolean): void }>): ReactElement {
  const { changes, errors } = general;
  const noun = changes.length === 1 ? 'value' : 'values';
  const mark = errors.length === 0 ? `changes ${changes.length} ${noun}: ${changes.map((key) => generalLabel(key)).join(', ')}` : `${PROBLEM}: ${errors.join('; ')}`;
  return (
    <li aria-label="General settings" className="py-1.5">
      <RowHead name="General settings" mark={mark} tick={errors.length === 0 ? { checked: ticked, disabled: false, onChange: onTick } : undefined} />
      <RowNotes lines={problemLines(refused)} tone={`text-xs ${ERROR}`} />
    </li>
  );
}

function CardRow({
  card,
  ticked,
  notes,
  refused,
  onTick,
}: Readonly<{ card: CardView; ticked: boolean; notes: readonly string[]; refused: readonly string[]; onTick(id: string, on: boolean): void }>): ReactElement {
  const name = cardName(card);
  const lines = rowLines(CARD_MARK_TEXT[card.mark], notes);
  return (
    <li aria-label={name} className="py-1.5">
      <RowHead name={name} mark={lines.mark} tick={card.tickable ? { checked: ticked, disabled: false, onChange: (on) => onTick(card.id, on) } : undefined} />
      <RowNotes lines={lines.notes} />
      <RowNotes lines={problemLines(refused)} tone={`text-xs ${ERROR}`} />
    </li>
  );
}

/** A card of the list as its row, with the notes and the refusal the list holds for it. */
function ListedCard({
  card,
  ticks,
  notes,
  refusal,
  onTickCards,
}: Readonly<{
  card: CardView;
  ticks: Ticks;
  notes: Readonly<Record<string, readonly string[]>>;
  refusal: Refusal | undefined;
  onTickCards(ids: readonly string[], on: boolean): void;
}>): ReactElement {
  return (
    <CardRow
      card={card}
      ticked={ticks.cards.has(card.id)}
      notes={notes[card.id] ?? []}
      refused={refusal?.cards[card.id] ?? []}
      onTick={(id, on) => onTickCards([id], on)}
    />
  );
}

/** Cards new to this machine, folded into one line with one box for all of them, and each of them one box when it is opened. */
function NewCards({
  cards,
  ticks,
  notes,
  refusal,
  onTickCards,
}: Readonly<{
  cards: readonly CardView[];
  ticks: Ticks;
  notes: Readonly<Record<string, readonly string[]>>;
  refusal: Refusal | undefined;
  onTickCards(ids: readonly string[], on: boolean): void;
}>): ReactElement {
  const label = `${cards.length} new cards`;
  const ids = cards.map((card) => card.id);
  const count = ids.filter((id) => ticks.cards.has(id)).length;
  const trimmed = cards.filter((card) => (notes[card.id] ?? []).some((line) => !isAfterImportLine(line))).length;
  const removing = cards.filter((card) => (notes[card.id] ?? []).some((line) => isAfterImportLine(line))).length;
  const lines = [...(trimmed === 0 ? [] : [`${trimmed} with names taken out of their rules`]), ...(removing === 0 ? [] : [movingCardsLine(removing)])];
  return (
    <li aria-label={label} className="space-y-1 py-1.5">
      <RowHead name={label} mark="" tick={{ checked: count === ids.length, mixed: count > 0 && count < ids.length, disabled: false, onChange: (on) => onTickCards(ids, on) }} />
      <RowNotes lines={lines} />
      <div className="ml-5">
        <Details summary="See the cards…">
          <ul>
            {cards.map((card) => (
              <ListedCard key={card.id} card={card} ticks={ticks} notes={notes} refusal={refusal} onTickCards={onTickCards} />
            ))}
          </ul>
        </Details>
      </div>
    </li>
  );
}

/**
 * The list a load shows: the items by group, the general settings, then the cards. `ticks` are the ticks in effect; each change is told
 * to the window, which holds them. The notes on the cards are worked out here from the ticks, so they follow every change.
 */
export function ListView({
  list,
  ticks,
  typed,
  here,
  refusal,
  onTickItem,
  onTickGeneral,
  onTickCards,
  onType,
}: Readonly<{
  list: FileList;
  ticks: Ticks;
  typed: Typed;
  here: HereIds;
  refusal: Refusal | undefined;
  onTickItem(key: string, on: boolean): void;
  onTickGeneral(on: boolean): void;
  onTickCards(ids: readonly string[], on: boolean): void;
  onType(item: ItemView, path: string, text: string): void;
}>): ReactElement {
  const notes = Object.fromEntries(list.cards.map((card) => [card.id, cardNotes(list, card, ticks, here)]));
  const fresh = list.cards.filter((card) => card.mark === 'new');
  const folded = fresh.length > 1;
  return (
    <div className="space-y-3">
      {ITEM_GROUPS.map(({ list: which, title }) => {
        const items = list.items.filter((item) => item.list === which);
        if (items.length === 0) return null;
        return (
          <Group key={which} title={title}>
            {items.map((item) => (
              <ItemRow key={item.key} item={item} ticked={ticks.items.has(item.key)} typed={typed} refused={refusal?.items[item.key] ?? []} onTick={onTickItem} onType={onType} />
            ))}
          </Group>
        );
      })}
      {list.general !== null && (
        <Group title="General">
          <GeneralRow general={list.general} ticked={ticks.general} refused={refusal?.items[GENERAL_KEY] ?? []} onTick={onTickGeneral} />
        </Group>
      )}
      {list.cards.length > 0 && (
        <Group title="Cards">
          {folded && <NewCards cards={fresh} ticks={ticks} notes={notes} refusal={refusal} onTickCards={onTickCards} />}
          {list.cards
            .filter((card) => !folded || card.mark !== 'new')
            .map((card) => (
              <ListedCard key={card.id} card={card} ticks={ticks} notes={notes} refusal={refusal} onTickCards={onTickCards} />
            ))}
        </Group>
      )}
    </div>
  );
}
