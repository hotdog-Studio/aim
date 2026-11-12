'use client';

import { DEFAULT_EXTENSIONS } from '@aim/core/settings';
import { UPLOAD_VOLUME_PREFIX } from '@aim/core/upload';
import type { UploadCheck } from '@aim/core/upload';
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import type { ChangeEvent, ReactElement, RefObject } from 'react';
import { formatBytes } from '../../lib/format.ts';
import type { ExporterRef } from '../../lib/types.ts';
import { isBusy } from '../../lib/upload/engine.ts';
import type { UploadCard, UploadEngine } from '../../lib/upload/engine.ts';
import { pickedFromFiles } from '../../lib/upload/entries.ts';
import type { Dropped, PickedFile } from '../../lib/upload/entries.ts';
import { canKeepFolders, keepFoldersNeedHttps } from '../../lib/upload/kept-folders.ts';
import { deviceLabel } from '../../lib/upload/label.ts';
import { awaitsRepick } from '../../lib/upload/state.ts';
import type { EngineState } from '../../lib/upload/state.ts';
import { Button } from '../ui/Button.tsx';
import { ExporterChecklist } from '../ui/ExporterChecklist.tsx';
import { ERROR, HINT, LINK_BUTTON, MUTED, WARNING } from '../ui/text.ts';
import { KeptList } from './KeptList.tsx';
import { MONO } from './text.ts';
import { useDropZone } from './useDropZone.ts';
import { useKeptFolders } from './useKeptFolders.ts';
import { useUpload } from './UploadProvider.tsx';
import { uploadProgress } from './UploadStatusLine.tsx';

const KEEP_OPEN = 'Keep this page open and your device awake until the upload finishes.';
const RESUME_PROMPT = 'Pick the same photos again to resume; what already arrived is kept.';
const CARDS_UNREAD = "The device list could not be read; uploading as this browser's own device.";
const DROP_TOO_LATE = 'An upload started while the folder was being read; drop it again when it is done.';
const BORDER = 'border-zinc-300 dark:border-zinc-700';
/** The panel while files are dragged over it: a blue ring and border, in the one accent. */
const BORDER_DROPPING = 'border-blue-600 ring-2 ring-blue-600 dark:border-blue-400 dark:ring-blue-400';
/** The "Upload as" value of a new card; a browser id is 32 hex, so it never collides. */
const NEW_DEVICE = 'new';
/** The panel still shows an upload that has ended: done or failed, its job named until Clear or a new pick. */
const hasEnded = ({ phase, jobId }: EngineState): boolean => jobId !== undefined && (phase === 'done' || phase === 'failed');
/** React has no prop for it; the attribute alone turns the picker into a folder picker. */
const FOLDER_PICK: Record<string, string> = { webkitdirectory: '' };
/**
 * What "Choose photos…" offers: photos, videos and audio, and the import's default extensions by name, since
 * Chrome and Edge on Windows filter the dialog by the OS's MIME registrations, which lack the RAW types
 * (R273). The `.xmp` sidecars too (D15), so a picked RAW can be picked with its edits. iOS still shows its Photos picker.
 */
const PHOTO_PICK = ['image/*', 'video/*', 'audio/*', ...DEFAULT_EXTENSIONS.split(',').map((ext) => `.${ext}`), '.xmp'].join(',');

const filesCount = (n: number): string => (n === 1 ? '1 file' : `${n} files`);
const browserIdOf = (volumeId: string): string =>
  volumeId.startsWith(UPLOAD_VOLUME_PREFIX) ? volumeId.slice(UPLOAD_VOLUME_PREFIX.length) : volumeId;
// The folder picker is offered only where the browser has one; on the server (and so at hydration) it is not.
const neverChanges = (): (() => void) => () => undefined;
const canPickFolders = (): boolean => 'webkitdirectory' in HTMLInputElement.prototype;
const cannotPickFolders = (): boolean => false;
/** "Keep a folder…" needs Chromium's `showDirectoryPicker`; the same rule on the server and at hydration: not there. */
const useCanKeepFolders = (): boolean => useSyncExternalStore(neverChanges, canKeepFolders, cannotPickFolders);
/** Chromium without a secure context has no `showDirectoryPicker`: where the button would be, one line says why (D18). */
const useKeepNeedsHttps = (): boolean => useSyncExternalStore(neverChanges, keepFoldersNeedHttps, cannotPickFolders);
const NEEDS_HTTPS = 'Keep a folder… needs AIM over HTTPS';

type ButtonRef = RefObject<HTMLButtonElement | null>;

/** The focus is on nothing: on the page's body, where it falls when the focused control is removed. */
const focusLost = (): boolean => document.activeElement === null || document.activeElement === document.body;

/** Where the focus may go once a retried check answers, and the call that says Try again was pressed. */
interface RetryFocus {
  retried(): void;
  tryAgain: ButtonRef;
  start: ButtonRef;
  change: ButtonRef;
}

/**
 * "Try again" goes with its alert as the check starts again, and the focus with it. Once the check
 * has answered, the focus goes to the new "Try again" of a second refusal, else to what the check
 * enabled: Start upload, or the exporters' "change" when there is nothing new to send. Unless the
 * user has put the focus somewhere meanwhile: then it stays there.
 *
 * The invariant it leans on: `retried()` is always followed by a phase change through `hashing`.
 * "Try again" renders only when `phase === 'idle' && checkRefused`, and `engine.retryCheck()` is a
 * no-op in any other state, so a click that reaches it always starts `recheck()`, which patches
 * `phase: 'hashing'`. The effect therefore waits out `hashing` (the check running) and acts on the
 * state that follows it; were `retried()` ever called without that change, the flag would stay set
 * and the next state change would steal the focus.
 */
function useFocusAfterRetry(state: EngineState): RetryFocus {
  const retrying = useRef(false);
  const tryAgain = useRef<HTMLButtonElement>(null);
  const start = useRef<HTMLButtonElement>(null);
  const change = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!retrying.current || state.phase === 'hashing') return;
    retrying.current = false;
    if (!focusLost()) return;
    [tryAgain, start, change].find((ref) => ref.current !== null && !ref.current.disabled)?.current?.focus();
  }, [state]);
  return {
    retried: () => {
      retrying.current = true;
    },
    tryAgain,
    start,
    change,
  };
}

export interface UploadPanelProps {
  /** The upload cards (GET /api/volumes, fstype 'upload'): the volume id and its name. */
  cards: Array<{ id: string; label: string }>;
  exporters: ExporterRef[];
  /** The upload cards could not be read: a hint under "Upload as" says why none is listed. */
  cardsUnread?: boolean;
}

interface CardOption {
  id: string;
  label: string;
  own: boolean;
}

/** The upload cards as browser ids, this browser's remembered card first. */
function cardOptions(cards: UploadPanelProps['cards'], ownId: string): CardOption[] {
  const options = cards.map((c) => ({ id: browserIdOf(c.id), label: c.label, own: browserIdOf(c.id) === ownId }));
  return [...options.filter((o) => o.own), ...options.filter((o) => !o.own)];
}

/**
 * "Upload as": this browser's card first, "(this device)", then the other upload cards; "New device…"
 * (named after the browser) only while this browser has no card in the list (R267). The engine's card
 * always carries the listed label of a card that exists, pushed in as soon as `cards` shows it, so a
 * manifest never names an existing card after the user agent.
 */
function CardChooser({
  cards,
  engine,
  card,
  disabled,
  ended,
}: Readonly<{
  cards: UploadPanelProps['cards'];
  engine: UploadEngine;
  card: UploadCard;
  disabled: boolean;
  /** The panel still shows an upload that has ended (done or failed): its card is left as it was sent. */
  ended: boolean;
}>): ReactElement {
  const options = cardOptions(cards, engine.identity.cardId ?? engine.identity.id);
  const own = options.find((o) => o.own);
  const listed = options.find((o) => o.id === card.id);
  // The listed card the engine names; a new card while this browser's own is listed becomes that one.
  const target = listed ?? (card.isNew ? own : undefined);
  const stale = target !== undefined && (card.isNew || card.name !== target.label);
  // A card the engine uploads as that the list does not hold (deleted since, or not listed yet) is shown as itself, never as another (SW-B-12).
  const unlisted = !card.isNew && listed === undefined;
  const value = listed === undefined || card.isNew ? (own?.id ?? NEW_DEVICE) : card.id;
  const shown = unlisted ? card.id : value;

  // `target` is rebuilt every render: its id and label are what the effect depends on. Never while a job
  // runs, nor while an ended upload is still shown: a re-check then would replace its done or failed state.
  useEffect(() => {
    if (disabled || ended || !stale || target === undefined) return;
    void engine.setCard({ id: target.id, name: target.label, isNew: false });
  }, [engine, disabled, ended, stale, target?.id, target?.label]);

  function choose(e: ChangeEvent<HTMLSelectElement>): void {
    const option = options.find((o) => o.id === e.target.value);
    const next: UploadCard =
      option === undefined
        ? { id: engine.identity.id, name: deviceLabel(navigator.userAgent), isNew: true }
        : { id: option.id, name: option.label, isNew: false };
    void engine.setCard(next);
  }

  return (
    <label className="flex flex-wrap items-center gap-2">
      <span className={MUTED}>Upload as</span>
      <select value={shown} onChange={choose} disabled={disabled}>
        {unlisted && <option value={card.id}>{card.id === engine.identity.cardId ? `${card.name} (this device)` : card.name}</option>}
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.own ? `${o.label} (this device)` : o.label}
          </option>
        ))}
        {own === undefined && <option value={NEW_DEVICE}>New device…</option>}
      </select>
    </label>
  );
}

/**
 * "Choose photos…" and, where the browser can, "Choose a folder…": buttons that open hidden file inputs;
 * and, on Chromium (`onKeep` given), "Keep a folder…", which keeps the folder for later; on Chromium over plain
 * http (`needsHttps`) the one line that says that button needs AIM over HTTPS (D18).
 */
function Pickers({
  onPick,
  onKeep,
  needsHttps = false,
}: Readonly<{ onPick(files: PickedFile[]): void; onKeep?: () => void; needsHttps?: boolean }>): ReactElement {
  const photos = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const folders = useSyncExternalStore(neverChanges, canPickFolders, cannotPickFolders);

  function picked(e: ChangeEvent<HTMLInputElement>): void {
    const files = Array.from(e.target.files ?? []);
    e.target.value = ''; // so picking the same files again is a change again
    if (files.length > 0) onPick(pickedFromFiles(files));
  }

  return (
    <div className="flex flex-wrap gap-2">
      <Button onClick={() => photos.current?.click()}>Choose photos…</Button>
      <input ref={photos} type="file" multiple accept={PHOTO_PICK} hidden aria-label="Photos" onChange={picked} />
      {folders && (
        <>
          <Button onClick={() => folder.current?.click()}>Choose a folder…</Button>
          <input ref={folder} type="file" hidden aria-label="Folder" {...FOLDER_PICK} onChange={picked} />
        </>
      )}
      {onKeep !== undefined && <Button onClick={onKeep}>Keep a folder…</Button>}
      {onKeep === undefined && needsHttps && <p className={`${HINT} self-center`}>{NEEDS_HTTPS}</p>}
    </div>
  );
}

/**
 * Why files are not sent: hidden ones, types the import list leaves out, sidecars of files already imported (D15), and
 * sidecars that cannot be told apart because they or their file were picked more than once under one path (D50); when one of
 * those is a clip's essential file (a P2 audio channel) the clip will fail without it, and the line says so.
 */
function ignoredHint(ignored: UploadCheck['ignored']): string {
  const reasons = new Set(ignored.map((f) => f.reason));
  const why = ['hidden files', 'types the import list leaves out'];
  if (reasons.has('sidecar')) why.push('sidecars of files already imported');
  const fails = reasons.has('same_path_essential');
  if (reasons.has('same_path') || fails) why.push('sidecars picked more than once under one path');
  const list = why.length === 2 ? why.join(', or ') : `${why.slice(0, -1).join(', ')}, or ${why.at(-1)}`;
  return `${ignored.length} ignored: ${list}${fails ? '; a clip that needs one (a P2 audio channel) will fail without it' : ''}`;
}

/** What was picked, how far hashing is, and what the check found. */
function Summary({ state }: Readonly<{ state: EngineState }>): ReactElement | null {
  const { picked, bytesPicked, hashed, phase, check } = state;
  if (picked === 0) return phase === 'idle' ? <p className={MUTED}>Nothing picked yet.</p> : null;
  const checked = check !== undefined && phase !== 'hashing';
  return (
    <div>
      <p className={MONO}>{`${filesCount(picked)} · ${formatBytes(bytesPicked)}`}</p>
      {phase === 'hashing' && <p className={MONO}>{`Checking ${hashed}/${picked}…`}</p>}
      {checked && (
        <p className={MONO}>
          {`${check.send.length} new · ${check.skipped.length} already imported · ${formatBytes(check.bytes_to_send)} to send`}
        </p>
      )}
      {checked && check.ignored.length > 0 && (
        <p className={HINT}>{ignoredHint(check.ignored)}</p>
      )}
    </div>
  );
}

/**
 * "inherits card rules: Immich, NAS" with a change link that opens the same checkbox panel as
 * Import ▾ (the enabled exporters); applying it checks the files again for the chosen ones.
 */
function ExportersLine({
  exporters,
  chosen,
  onChoose,
  changeRef,
}: Readonly<{ exporters: ExporterRef[]; chosen: string[] | undefined; onChoose(ids: string[] | undefined): void; changeRef: ButtonRef }>): ReactElement {
  const enabled = exporters.filter((e) => e.enabled);
  const [open, setOpen] = useState(false);
  const names = enabled.filter((e) => chosen === undefined || chosen.includes(e.id)).map((e) => e.name);
  let text = names.join(', ');
  if (chosen === undefined) text = names.length > 0 ? `inherits card rules: ${text}` : 'inherits card rules';

  function apply(ids: string[] | undefined): void {
    setOpen(false);
    onChoose(ids);
  }

  return (
    <div>
      <p className="flex flex-wrap items-baseline gap-x-2">
        <span className={MUTED}>Exporters</span>
        <span>{text}</span>
        <button
          ref={changeRef}
          type="button"
          className={LINK_BUTTON}
          aria-expanded={open}
          aria-label="Change exporters"
          onClick={() => setOpen(!open)}
        >
          change
        </button>
      </p>
      {/* Each opening starts from what is in play. */}
      {open && <ExporterChecklist exporters={exporters} initial={chosen} action="Apply" onConfirm={apply} className="mt-1" />}
    </div>
  );
}

/** Where a started upload is: queued, its progress, the resume prompt, done. */
function JobLines({ state }: Readonly<{ state: EngineState }>): ReactElement {
  const { phase } = state;
  const repick = awaitsRepick(state);
  const sending = phase === 'receiving' || phase === 'finishing' || (phase === 'paused' && !repick);
  return (
    <>
      {phase === 'queued' && <p className={MUTED}>Queued behind other imports</p>}
      {sending && (
        <p className={MONO} data-volatile>
          {uploadProgress(state)}
        </p>
      )}
      {repick && <p className={WARNING}>{RESUME_PROMPT}</p>}
      {phase === 'done' && <p className={MUTED}>Upload sent. The import carries on like any other job.</p>}
    </>
  );
}

/**
 * The engine's message: an amber status line while it reconnects, whatever the message says (R294),
 * else an alert, with "Try again" after a refused check, a signed-out one included (R296).
 */
function MessageLine({
  state,
  onRetry,
  tryAgainRef,
}: Readonly<{ state: EngineState; onRetry(): void; tryAgainRef: ButtonRef }>): ReactElement | null {
  const { message, reconnecting, checkRefused } = state;
  if (message === undefined) return null;
  if (reconnecting) return <output className={`block ${WARNING}`}>{message}</output>;
  return (
    <p role="alert" className={ERROR}>
      {message}
      {checkRefused && (
        // Underlined, as a link in a sentence is: red and blue alone do not tell it from the text.
        <button ref={tryAgainRef} type="button" className={`ml-2 underline ${LINK_BUTTON}`} onClick={onRetry}>
          Try again
        </button>
      )}
    </p>
  );
}

function Actions({ state, engine, startRef }: Readonly<{ state: EngineState; engine: UploadEngine; startRef: ButtonRef }>): ReactElement {
  const { phase, check, picked } = state;
  if (isBusy(state)) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        {/* D13: at any time a job exists; the file in flight is left out. Cancel still discards. */}
        {state.jobId !== undefined && <Button onClick={() => void engine.importArrived()}>Import what arrived</Button>}
        <Button variant="danger" onClick={() => void engine.cancel()}>
          Cancel
        </Button>
      </div>
    );
  }
  const nothingNew = phase === 'checked' && check?.send.length === 0;
  const ready = phase === 'checked' && check !== undefined && check.send.length > 0;
  const ended = phase === 'done' || phase === 'failed';
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button ref={startRef} variant="primary" disabled={!ready} onClick={() => void engine.start()}>
        Start upload
      </Button>
      {picked > 0 && <Button onClick={() => void engine.cancel()}>{ended ? 'Clear' : 'Cancel'}</Button>}
      {nothingNew && <span className={HINT}>Nothing new to upload</span>}
    </div>
  );
}

/**
 * The inline upload panel (R243, never a modal): "Upload as", the pickers, what was picked and what
 * the check found, the exporters line, the job's progress or the resume prompt, the warning to keep
 * the page open (the wake lock's fallback), Start upload and Cancel. It reads the app shell's engine.
 */
export function UploadPanel({ cards, exporters, cardsUnread = false }: Readonly<UploadPanelProps>): ReactElement {
  const { state, engine, setOpen } = useUpload();
  const headingId = useId();
  // A job exists or is being made: the card and the picked files stay as they are until it ends or is
  // cancelled. A reloaded page hashing its re-pick for the paused job counts.
  const running = isBusy(state);
  const repick = awaitsRepick(state);
  const focus = useFocusAfterRetry(state);

  const [dropNote, setDropNote] = useState<string | undefined>(undefined);
  const pickable = !running || repick;

  // The note belongs to the pick it came with: a Start, a Cancel or a Clear (the picked files going) ends it.
  const pickedBefore = useRef(state.picked);
  useEffect(() => {
    const before = pickedBefore.current;
    pickedBefore.current = state.picked;
    if (running || (before > 0 && state.picked === 0)) setDropNote(undefined);
  }, [running, state.picked]);

  /**
   * Picks `files` by the engine's state NOW: a drop's walk can take long, and the state may have moved on
   * meanwhile. `from` is the kept folder they were walked from (stamped as sent when the upload finishes).
   */
  function pick(files: PickedFile[], from?: string): void {
    const now = engine.state;
    setDropNote(undefined);
    if (awaitsRepick(now) && now.jobId !== undefined) void engine.resume(now.jobId, files);
    else if (isBusy(now)) setDropNote(DROP_TOO_LATE);
    else void engine.pick(files, from === undefined ? {} : { from });
  }

  /** The files a walk found go to `pick`; the note it came with (what could not be read) joins any note `pick` left. */
  function landed(dropped: Dropped, note: string | undefined, from?: string): void {
    if (dropped.files.length > 0) pick(dropped.files, from);
    if (note !== undefined) setDropNote((late) => (late === undefined ? note : `${note} ${late}`));
  }

  const canKeep = useCanKeepFolders();
  const needsHttps = useKeepNeedsHttps();
  const kept = useKeptFolders({ engine, enabled: canKeep, ended: state.phase === 'done', onNote: setDropNote, onLanded: landed });
  const zone = useDropZone({ pickable, onNote: setDropNote, onLanded: (dropped, note) => landed(dropped, note) });

  function retry(): void {
    focus.retried();
    void engine.retryCheck();
  }

  return (
    <section
      aria-labelledby={headingId}
      className={`flex flex-col gap-2 rounded-sm border bg-zinc-50 p-3 dark:bg-zinc-900 ${zone.dropping ? BORDER_DROPPING : BORDER}`}
      {...zone.handlers}
    >
      <div className="flex items-center gap-2">
        <h2 id={headingId} className="font-semibold">
          Upload photos
        </h2>
        <Button size="sm" className="ml-auto" onClick={() => setOpen(false)}>
          Close
        </Button>
      </div>
      <CardChooser cards={cards} engine={engine} card={state.card} disabled={running} ended={hasEnded(state)} />
      {cardsUnread && <p className={HINT}>{CARDS_UNREAD}</p>}
      {pickable && <Pickers onPick={pick} onKeep={canKeep ? () => void kept.keep() : undefined} needsHttps={needsHttps} />}
      {pickable && <p className={HINT}>Or drop photos or a folder anywhere on this panel.</p>}
      {pickable && canKeep && <KeptList folders={kept.folders} onSend={(f) => void kept.sendNew(f)} onForget={(f) => void kept.forget(f)} />}
      <Summary state={state} />
      {state.phase === 'checked' && (
        <ExportersLine
          exporters={exporters}
          chosen={state.exporters}
          onChoose={(ids) => void engine.setExporters(ids)}
          changeRef={focus.change}
        />
      )}
      <JobLines state={state} />
      {dropNote !== undefined && (
        <p role="alert" className={ERROR}>
          {dropNote}
        </p>
      )}
      <MessageLine state={state} onRetry={retry} tryAgainRef={focus.tryAgain} />
      <p className={WARNING}>{KEEP_OPEN}</p>
      <Actions state={state} engine={engine} startRef={focus.start} />
    </section>
  );
}
