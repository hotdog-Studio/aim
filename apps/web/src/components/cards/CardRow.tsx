'use client';

import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import type { CardRules } from '@aim/core/rules';
import { api, errorMessages } from '../../lib/api.ts';
import { formatBytes, formatTimestamp } from '../../lib/format.ts';
import type { RulesContext } from '../../lib/types.ts';
import type { VolumeListItem } from '../../server/queries.ts';
import { Badge } from '../ui/Badge.tsx';
import { Details } from '../ui/Details.tsx';
import { ERROR, MUTED } from '../ui/text.ts';
import { CardHistory } from './CardHistory.tsx';
import { DeleteCard } from './DeleteCard.tsx';
import { ForgetHistory } from './ForgetHistory.tsx';
import { NicknameEdit } from './NicknameEdit.tsx';
import { OfCard } from './OfCard.tsx';
import { RulesForm } from './RulesForm.tsx';

/** A listed card without its raw `rules` text: the row gets the rules parsed, and nothing in the browser reads the text. */
export type CardVolume = Omit<VolumeListItem, 'rules'>;

/** What the worker answers to a PATCH: the volume row, without the list's counts. */
type VolumeRow = Omit<VolumeListItem, 'job_count' | 'file_count' | 'last_job_at' | 'rules_errors'>;

/**
 * What a deleted card's row shrinks to. The delete button that had the focus is gone, so the
 * line takes it, and a screen reader announces it (an `<output>` is a live region).
 */
function CardDeleted(): ReactElement {
  const line = useRef<HTMLOutputElement>(null);
  useEffect(() => line.current?.focus(), []);
  return (
    <li className="rounded-sm border border-zinc-300 px-2 py-1.5 dark:border-zinc-700">
      <output ref={line} tabIndex={-1} className={MUTED}>
        Card deleted
      </output>
    </li>
  );
}

/** Where the last-seen time goes for a card whose row came from a settings file and has not been plugged in here. */
const NOT_SEEN_YET = 'Not seen on this machine yet';

const counted = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`;

export interface CardRowProps {
  volume: CardVolume;
  /** The card's stored rules, parsed on the server: null when it has none, or none that can be read. */
  rules: CardRules | null;
  context: RulesContext;
  tz: string;
}

/**
 * One bordered block per card ever seen. Line one: the name with its inline edit, label,
 * vendor and model, size, id, the rules tags and the Ignored toggle; line two: last seen (in
 * `tz`, or "Not seen on this machine yet" for a card never plugged in here), imports and
 * files. Under them the history and the rules form, and Forget history and
 * Delete card. A deleted card's row is replaced by one "Card deleted" line; its `<li>` stays until the next load.
 * The row keeps the card in its own state and takes each PATCH's answer, so no reload is needed.
 * Its controls' names end with the card's for screen readers (OfCard), as every row has the same.
 */
export function CardRow({ volume: initial, rules: initialRules, context, tz }: Readonly<CardRowProps>): ReactElement {
  const [volume, setVolume] = useState(initial);
  const [rules, setRules] = useState(initialRules);
  const [ignoring, setIgnoring] = useState(false);
  const [ignoreError, setIgnoreError] = useState<string>();
  const [forgotten, setForgotten] = useState(false);
  const [deleted, setDeleted] = useState(false);

  async function patch(body: { nickname: string } | { ignored: boolean }): Promise<void> {
    const row = await api<VolumeRow>(`/api/volumes/${encodeURIComponent(volume.id)}`, { method: 'PATCH', json: body });
    // The two fields these PATCHes change; the answer's raw rules text stays out of the state.
    setVolume((v) => ({ ...v, nickname: row.nickname, ignored: row.ignored }));
  }

  async function setIgnored(ignored: boolean): Promise<void> {
    setIgnoring(true);
    setIgnoreError(undefined);
    try {
      await patch({ ignored });
    } catch (err) {
      setIgnoreError(errorMessages(err, 'ignored').join(' '));
    } finally {
      setIgnoring(false);
    }
  }

  const model = [volume.vendor, volume.model].filter(Boolean).join(' ');
  const named = volume.nickname ?? volume.label; // the id is the name only when there is neither
  const name = named ?? volume.id;
  const invalid = volume.rules_errors.length > 0;

  if (deleted) return <CardDeleted />;
  return (
    <li className="rounded-sm border border-zinc-300 px-2 py-1.5 dark:border-zinc-700">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <NicknameEdit volume={volume} onSave={(nickname) => patch({ nickname })} />
        {volume.nickname !== null && volume.label && <span className={MUTED}>{volume.label}</span>}
        {model && <span className={MUTED}>{model}</span>}
        {volume.size !== null && <span className={`font-mono ${MUTED}`}>{formatBytes(volume.size)}</span>}
        {named !== null && <span className={`font-mono text-xs ${MUTED}`}>{volume.id}</span>}
        {rules !== null && <Badge tone="muted">rules</Badge>}
        {invalid && <Badge tone="fail">rules invalid</Badge>}
        <label className="ml-auto flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={Boolean(volume.ignored)}
            disabled={ignoring}
            onChange={(e) => void setIgnored(e.target.checked)}
          />
          <span>Ignored</span>
          <span className="sr-only">{` ${name}`}</span>
        </label>
      </div>
      {ignoreError && (
        <p role="alert" className={ERROR}>
          {ignoreError}
        </p>
      )}
      {invalid && (
        <ul className={ERROR}>
          {volume.rules_errors.map((message) => (
            <li key={message}>{message}</li>
          ))}
        </ul>
      )}
      <p className={MUTED}>
        {volume.last_seen === null ? (
          NOT_SEEN_YET
        ) : (
          <>
            {'last seen '}
            <span data-volatile>{formatTimestamp(volume.last_seen, tz)}</span>
          </>
        )}
        {` · ${counted(volume.job_count, 'import')} · ${counted(volume.file_count, 'file')}`}
      </p>
      <div className="mt-1 flex flex-wrap items-start gap-x-4 gap-y-1">
        <div className="min-w-0 flex-1 space-y-1">
          <CardHistory volumeId={volume.id} name={name} tz={tz} />
          <Details
            summary={
              <>
                Rules
                <OfCard name={name} />
              </>
            }
          >
            <RulesForm
              volumeId={volume.id}
              rules={rules}
              context={context}
              onSaved={(saved) => {
                setRules(saved);
                setVolume((v) => ({ ...v, rules_errors: [] })); // the worker stored them, so they check out
              }}
            />
          </Details>
        </div>
        <div data-card-controls className="flex flex-col items-start gap-2">
          <ForgetHistory
            volumeId={volume.id}
            name={name}
            onDone={() => {
              setForgotten(true);
              setVolume((v) => ({ ...v, file_count: 0 })); // the files count is the dedupe records just dropped
            }}
          />
          {forgotten && <p className={MUTED}>History forgotten</p>}
          <DeleteCard volumeId={volume.id} name={name} onDone={() => setDeleted(true)} />
        </div>
      </div>
    </li>
  );
}
