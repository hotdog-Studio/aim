'use client';

import { useState } from 'react';
import type { ReactElement } from 'react';
import { ApiError, api, errorMessages } from '../../lib/api.ts';
import { isRecord } from '../../lib/json.ts';
import { afterTyping, applyBody, headLine, initialTicks, keepTicks, loadCounts, loadLabel, ticksInEffect, withCardTicks, withItemTick } from '../../lib/settings-file-client.ts';
import type { HereIds, Ticks, Typed } from '../../lib/settings-file-client.ts';
import type { ApplyAnswer } from '../../server/settings-file-apply.ts';
import type { FileList } from '../../server/settings-file-list.ts';
import { Button } from '../ui/Button.tsx';
import { ERROR, MUTED, WARNING } from '../ui/text.ts';
import { FocusedLine, FocusedStatus } from './FocusedLine.tsx';
import { ListView } from './LoadSettingsList.tsx';
import type { Refusal } from './LoadSettingsList.tsx';

const TRUST = 'Only load a file you made or trust: a destination in it sends your photos where it says.';
const OWN_SETTINGS = "This machine's settings do not pass their checks; fix them on the Settings page, then load the file again:";
const STALE = 'The settings changed meanwhile; here is the list again';

/** What the person chose and the server read: the file as sent, the password that opened it (a locked file), and the list it made. */
export interface Loaded {
  file: unknown;
  password: string | undefined;
  list: FileList;
}

const textsOf = (value: unknown): string[] => (Array.isArray(value) ? value.filter((one): one is string => typeof one === 'string') : []);

/** The record of a 400's `items` or `cards`: each entry's key (or id) and its messages. */
function refusedBy(value: unknown, by: 'key' | 'id'): Record<string, string[]> {
  if (!Array.isArray(value)) return {};
  return Object.fromEntries(value.filter(isRecord).map((one) => [String(one[by]), textsOf(one['errors'])]));
}

/** What an apply that did not go through says: a new list (409), the reasons the checks refused (400), or lines to show. */
type Failure = { kind: 'stale'; list: FileList } | { kind: 'refused'; refusal: Refusal } | { kind: 'failed'; lines: string[] };

function failureOf(err: unknown): Failure {
  if (!(err instanceof ApiError)) return { kind: 'failed', lines: errorMessages(err) };
  const list = err.details?.['list'];
  if (err.status === 409 && isRecord(list)) return { kind: 'stale', list: list as unknown as FileList };
  if (err.status !== 400 || err.message !== 'validation') return { kind: 'failed', lines: errorMessages(err) };
  return {
    kind: 'refused',
    refusal: { items: refusedBy(err.details?.['items'], 'key'), cards: refusedBy(err.details?.['cards'], 'id'), errors: (err.errors ?? []).map((one) => one.message) },
  };
}

/** The lines above the list that say this machine's own settings fail their checks. */
function OwnSettings({ lines }: Readonly<{ lines: readonly string[] }>): ReactElement | null {
  if (lines.length === 0) return null;
  return (
    <div className={ERROR}>
      <p>{OWN_SETTINGS}</p>
      <ul className="list-disc pl-5">
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The list of what a file would bring in, with a tick box per item and per card, and the Load button. The ticks and the keys typed are
 * held here, in the page's memory only, until the window closes. A load that went through is told to `onApplied`; one that did not stays
 * here: with a new list when the settings changed meanwhile, or with the reasons on the rows.
 */
export function LoadSettingsReview({
  loaded,
  tz,
  here,
  onApplied,
  onStale,
  onBusy,
  onClose,
}: Readonly<{
  loaded: Loaded;
  tz: string;
  here: HereIds;
  onApplied(answer: ApplyAnswer, list: FileList): void;
  /** Told when an apply found the settings changed meanwhile, so the page reads them again (`here` follows what is stored). */
  onStale(): void | Promise<void>;
  /** Told when a load starts and when it is over, so the window can stay open while one runs. */
  onBusy(busy: boolean): void;
  onClose(): void;
}>): ReactElement {
  const [list, setList] = useState(loaded.list);
  const [ticks, setTicks] = useState<Ticks>(() => initialTicks(loaded.list));
  const [typed, setTyped] = useState<Typed>({});
  const [notice, setNotice] = useState<string>();
  const [refusal, setRefusal] = useState<Refusal>();
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const live = ticksInEffect(list, ticks, typed);
  const counts = loadCounts(list, live, typed);
  const nothing = counts.items + counts.cards === 0;
  const loose = [...new Set([...list.errors, ...(refusal?.errors ?? [])])];

  async function load(): Promise<void> {
    setBusy(true);
    onBusy(true);
    setProblems([]);
    setRefusal(undefined);
    setNotice(undefined);
    try {
      const answer = await api<ApplyAnswer>('/api/settings/file/apply', { method: 'POST', json: applyBody(loaded.file, loaded.password, list, live, typed) });
      onApplied(answer, list);
    } catch (err) {
      const failure = failureOf(err);
      if (failure.kind === 'stale') {
        setList(failure.list);
        setTicks(keepTicks(list, live, failure.list));
        setNotice(STALE);
        void onStale();
      } else if (failure.kind === 'refused') {
        setRefusal(failure.refusal);
      } else {
        setProblems(failure.lines);
      }
    } finally {
      setBusy(false);
      onBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      <FocusedLine>
        <p>{headLine(list.head, tz)}</p>
      </FocusedLine>
      <p className={WARNING}>{TRUST}</p>
      {notice !== undefined && <FocusedStatus className="block">{notice}</FocusedStatus>}
      <OwnSettings lines={loose} />
      <ListView
        list={list}
        ticks={live}
        typed={typed}
        here={here}
        refusal={refusal}
        onTickItem={(key, on) => setTicks(withItemTick(ticks, key, on))}
        onTickGeneral={(on) => setTicks({ ...ticks, general: on })}
        onTickCards={(ids, on) => setTicks(withCardTicks(ticks, ids, on))}
        onType={(item, path, text) => {
          const next = afterTyping(ticks, typed, item, path, text);
          setTyped(next.typed);
          setTicks(next.ticks);
        }}
      />
      {refusal !== undefined && (
        <FocusedLine role="alert" className={ERROR}>
          Nothing was loaded.
        </FocusedLine>
      )}
      {problems.length > 0 && (
        <FocusedLine role="alert" className={ERROR}>
          {problems.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </FocusedLine>
      )}
      {nothing && <p className={MUTED}>Nothing is ticked.</p>}
      {/* The buttons stay at the foot of the window while a long list scrolls. */}
      <div className="sticky -bottom-4 -mx-4 -mb-4 flex justify-end gap-2 border-t border-zinc-200 bg-white px-4 py-2 dark:border-zinc-800 dark:bg-zinc-900">
        <Button disabled={busy} onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" loading={busy} disabled={loose.length > 0 || nothing} onClick={() => void load()}>
          {loadLabel(counts)}
        </Button>
      </div>
    </div>
  );
}
