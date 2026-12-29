'use client';

import { useId, useRef, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import type { HealthView, ToolView } from '@aim/core/events';
import type { NotifyEventName } from '@aim/core/notifications';
import { AppSettingsSchema } from '@aim/core/settings';
import type { AppSettings, GeneralSettings, NotifierInstance, SourceInstance } from '@aim/core/settings';
import { useDesktop } from '../../hooks/useDesktop.ts';
import { ApiError, api, errorMessages } from '../../lib/api.ts';
import type { FieldError } from '@aim/core/util';
import { sameJson } from '../../lib/json.ts';
import { ACCOUNT_ANCHOR } from '../../lib/other-devices.ts';
import { messagesAt } from '../../lib/schema-form.ts';
import type { Claim } from '../../lib/schema-form.ts';
import { mergeEdits } from '../../lib/settings-merge.ts';
import {
  errorLine,
  generalClaims,
  generalFormOf,
  generalFrom,
  inPipelineOrder,
  issuesOf,
  newNotifier,
  notifierClaims,
  pipelineClaims,
  pluginFor,
  savedForm,
  sourceClaims,
  structureOf,
  unclaimed,
} from '../../lib/settings-form.ts';
import type { GeneralForm, PipelineLists, SectionName } from '../../lib/settings-form.ts';
import type { MaskedSettings } from '../../server/settings.ts';
import { Button } from '../ui/Button.tsx';
import { ERROR, HINT, MUTED, WARNING } from '../ui/text.ts';
import { AccountSection } from './AccountSection.tsx';
import { AddInstance } from './AddInstance.tsx';
import { EventChecklist } from './EventChecklist.tsx';
import { FilePicker } from './FilePicker.tsx';
import { ImportBehaviour } from './ImportBehaviour.tsx';
import { NotifierInstanceForm } from './NotifierInstanceForm.tsx';
import { DesktopAppSection } from './DesktopAppSection.tsx';
import { PipelineList } from './PipelineList.tsx';
import { RootPicker } from './RootPicker.tsx';
import { SettingsFileSection } from './SettingsFileSection.tsx';
import type { Widgets } from './SchemaForm.tsx';
import { SourceList } from './SourceList.tsx';
import { ToolsSection } from './ToolsSection.tsx';

/** Custom SchemaForm widgets by their `widget` meta name: `dir` is the directory picker. */
const WIDGETS: Widgets = { dir: RootPicker };
/**
 * The same in the desktop app, which also has the system's file dialog: `file` is the file picker. A browser does not
 * register it, so a `file` field falls through to its plain text input there, exactly as a field with no widget does.
 */
const APP_WIDGETS: Widgets = { ...WIDGETS, file: FilePicker };

/** What a PUT of the whole document came to. */
type PutResult =
  /** Written; `revision` is the stored document's new one, when the answer says; `warnings` the enabled instances that need a tool that is not installed. */
  | { kind: 'saved'; revision?: number; warnings?: string[] }
  /** Written, but the worker was down for the reload: it reads it at its next start. */
  | { kind: 'not-reloaded'; revision?: number }
  | { kind: 'refused'; errors: FieldError[] }
  /** Not written: the stored document changed since the page loaded it (409); this is the current one. */
  | { kind: 'stale'; settings: AppSettings; revision: number }
  | { kind: 'failed'; lines: string[] };

/** A section's last save; a refusal keeps its errors for the fields and the summary lines for the rest. */
type Outcome = Exclude<PutResult, { kind: 'refused' | 'stale' }> | { kind: 'stale' } | { kind: 'refused'; errors: FieldError[]; lines: string[] };

/** What a stale save tells the user, in the section saved: nothing was written, the page was reloaded. */
const CHANGED_ELSEWHERE = 'Settings changed elsewhere; reloaded';

/** A 503 comes only from before the write: nothing was saved. */
const WORKER_DOWN = 'Not saved: the worker is unreachable. Try again.';
/** Nothing is sent when the stored document cannot be read first. */
const NOT_READ = 'Not saved: could not read the current settings. Try again.';

/** The stored document and its revision as `GET /api/settings` answers them now, the document in pipeline order; undefined when they cannot be read. */
async function storedDocument(): Promise<{ settings: AppSettings; revision: number } | undefined> {
  try {
    const { settings, revision } = await api<MaskedSettings>('/api/settings');
    return { settings: inPipelineOrder(settings), revision };
  } catch {
    return undefined;
  }
}

/** The stored document as `GET /api/settings` answers it now, in pipeline order; undefined when it cannot be read. */
async function currentSettings(): Promise<AppSettings | undefined> {
  return (await storedDocument())?.settings;
}

/** The 409 a PUT answers when its revision is behind: `{ error: 'stale', settings, revision }`, as the result; undefined for any other error. */
function staleOf(err: ApiError): PutResult | undefined {
  const parsed = AppSettingsSchema.safeParse(err.details?.['settings']);
  const revision = err.details?.['revision'];
  if (err.status !== 409 || !parsed.success || typeof revision !== 'number') return undefined;
  return { kind: 'stale', settings: parsed.data, revision };
}

/** What a save's answer adds to the outcome: the new revision, and the tool warnings when there are some. */
function savedFields(answer: { revision?: number; warnings?: string[] } | undefined): { revision?: number; warnings?: string[] } {
  const revision = answer?.revision === undefined ? {} : { revision: answer.revision };
  const warnings = Array.isArray(answer?.warnings) && answer.warnings.length > 0 ? { warnings: answer.warnings } : {};
  return { ...revision, ...warnings };
}

/** PUTs `doc` as built on `revision`, the stored document's revision the page last knew. */
async function putSettings(doc: AppSettings, revision: number): Promise<PutResult> {
  try {
    const answer = await api<{ ok: true; reloaded?: boolean; revision?: number; warnings?: string[] } | undefined>('/api/settings', {
      method: 'PUT',
      json: { ...doc, revision },
    });
    const saved = savedFields(answer);
    return answer?.reloaded === false ? { kind: 'not-reloaded', ...saved } : { kind: 'saved', ...saved };
  } catch (err) {
    if (err instanceof ApiError) {
      const stale = staleOf(err);
      if (stale !== undefined) return stale;
    }
    if (err instanceof ApiError && err.status === 503) return { kind: 'failed', lines: [WORKER_DOWN] };
    if (err instanceof ApiError && err.errors?.length) return { kind: 'refused', errors: err.errors };
    return { kind: 'failed', lines: [...new Set(errorMessages(err))] };
  }
}

/**
 * Save, and what the section's last save came to. "Saved" shows only while the section holds
 * nothing newer (an edit made while the save was in flight keeps the section dirty).
 */
function SaveBar({
  dirty,
  busy,
  locked,
  outcome,
  showWarnings = false,
}: Readonly<{ dirty: boolean; busy: boolean; locked: boolean; outcome?: Outcome; showWarnings?: boolean }>): ReactElement {
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="primary" loading={busy} disabled={!dirty || locked}>
          Save
        </Button>
        {outcome?.kind === 'saved' && !dirty && <output className={MUTED}>Saved</output>}
      </div>
      {showWarnings && outcome?.kind === 'saved' && !dirty && (outcome.warnings ?? []).length > 0 && (
        <output className={`block ${WARNING}`}>
          {(outcome.warnings ?? []).map((line) => (
            <span key={line} className="block">
              {line}
            </span>
          ))}
        </output>
      )}
      {outcome?.kind === 'not-reloaded' && (
        <output className={`block ${WARNING}`}>Saved, but the worker did not reload; it picks the change up at its next start.</output>
      )}
      {outcome?.kind === 'stale' && (
        <div role="alert" className={ERROR}>
          <p>{CHANGED_ELSEWHERE}</p>
        </div>
      )}
      {outcome?.kind === 'refused' && (
        <div role="alert" className={ERROR}>
          <p>Not saved.</p>
          {outcome.lines.length > 0 && (
            <ul className="list-disc pl-5">
              {outcome.lines.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      {outcome?.kind === 'failed' && (
        <div role="alert" className={ERROR}>
          {outcome.lines.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
      )}
    </div>
  );
}

/** One saved section: its heading, its form, and its own Save. Nothing saves on its own. */
function SettingsSection({
  title,
  dirty,
  busy,
  locked,
  outcome,
  showWarnings,
  onSave,
  children,
}: Readonly<{
  title: string;
  dirty: boolean;
  busy: boolean;
  locked: boolean;
  outcome?: Outcome;
  /** Show the tool warnings a save answered (the Sources and Pipeline sections: the instances that need a tool live there). */
  showWarnings?: boolean;
  onSave(): void;
  children: ReactNode;
}>): ReactElement {
  const id = useId();
  return (
    <section aria-labelledby={id} className="space-y-3 border-t border-zinc-200 pt-3 dark:border-zinc-800">
      <h2 id={id} className="font-semibold">
        {title}
      </h2>
      <form
        noValidate
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          onSave();
        }}
      >
        {children}
        <SaveBar dirty={dirty} busy={busy} locked={locked} outcome={outcome} showWarnings={showWarnings} />
      </form>
    </section>
  );
}

const pipelineOf = (doc: AppSettings): PipelineLists => ({ transforms: doc.transforms, exporters: doc.exporters });

/**
 * A section's draft once its save succeeded: `saved` (the saved form of `sent`, its secrets
 * masked), unless it was edited while the save was in flight; then the newer edit stays, and
 * the section stays dirty. Drafts compare by value, whatever their keys' order (`sameJson`).
 */
function afterSave<T>(sent: T, saved: T): (current: T) => T {
  return (current) => (sameJson(current, sent) ? saved : current);
}

export interface SettingsPageProps {
  /** The masked document from `readSettingsMasked`: the only settings a client component gets. */
  initial: MaskedSettings;
  username: string;
  /** The account is the AIM_USERNAME one, whose password the env resets at every start. */
  envUser: boolean;
  /** `AIM_AUTH=off`: there is no login, so no password or sessions to manage. */
  authDisabled?: boolean;
  /** The worker's last delivery per notifier id (`/state` `health.notifiers`), as at page load; none when the worker could not say. */
  notifierHealth?: HealthView['notifiers'];
  /** What the worker repaired when it read the stored settings (`/state` `health.settings_repairs`), as at page load; none when nothing was or the worker could not say. */
  repairs?: readonly string[];
  /** The worker's tools report (`/state` `health.tools`), as at page load; none when the worker could not say. */
  tools?: readonly ToolView[];
  /** Whether that report has been made (`health.tools_checked`): false reads "Checking…" in the Tools section, not an empty list. Default true. */
  toolsChecked?: boolean;
  /** Why the tools report failed (`health.tools_error`), while none has been made: the Tools section then says the check failed. */
  toolsError?: string;
  /** The container's zone, in which a last delivery's time shows. */
  tz: string;
}

const NO_DELIVERIES: HealthView['notifiers'] = {};
const NO_REPAIRS: readonly string[] = [];
const NO_TOOLS: readonly ToolView[] = [];

/**
 * Settings (`/settings`): Import behaviour, the sources, the pipeline, notifications, each saved on its own,
 * the settings file (save the set-up to a file, load one) and the account. A section's Save PUTs the whole document: the stored one, read just before,
 * with that section's edits, so another section's unsaved edits never go with it. The document is checked
 * against the schema first; a refusal's errors show under the section's fields and the rest,
 * with a "Not saved." line, by its Save. Saves wait for each other. A save also sends the
 * revision of the document the page was built on; when the server's moved on (another tab, the
 * API) it answers 409 with the current document: nothing is saved, every section reloads with the
 * user's unsaved edits kept where the server did not change the same key, and the section saved
 * says "Settings changed elsewhere; reloaded". A notifier whose last
 * delivery failed is flagged; that shows as the page loaded, with no live updates. So do the repairs the worker made reading the stored
 * settings: an instance it dropped is not in use, and a banner at the top says which.
 */
export function SettingsPage({
  initial,
  username,
  envUser,
  authDisabled = false,
  notifierHealth = NO_DELIVERIES,
  repairs = NO_REPAIRS,
  tools = NO_TOOLS,
  toolsChecked = true,
  toolsError,
  tz,
}: Readonly<SettingsPageProps>): ReactElement {
  const { plugins, plugin_errors } = initial;
  const widgets = useDesktop() === undefined ? WIDGETS : APP_WIDGETS;
  const registered = Object.keys(widgets);
  const [doc, setDoc] = useState(() => inPipelineOrder(initial.settings));
  const [general, setGeneral] = useState(() => generalFormOf(doc.general));
  const [pipeline, setPipeline] = useState(() => pipelineOf(doc));
  const [notifiers, setNotifiers] = useState(() => doc.notifiers);
  const [sources, setSources] = useState(() => doc.sources);
  /** The events the Notifications page keeps (`general.inbox_events`, the "AIM" row): the Notifications section's. */
  const [inbox, setInbox] = useState(() => doc.general.inbox_events);
  /** The stored document's revision as the page last knew it: a save sends it back, and a 409 means it is behind. */
  const [revision, setRevision] = useState(initial.revision);
  const [outcomes, setOutcomes] = useState<Partial<Record<SectionName, Outcome>>>({});
  const [saving, setSaving] = useState<SectionName>();
  /** Each section's count of structure edits (a move, an add, a remove): a refusal's indexes hold only while it is unchanged. */
  const moves = useRef<Record<SectionName, number>>({ general: 0, sources: 0, pipeline: 0, notifiers: 0 });

  const setOutcome = (section: SectionName, outcome: Outcome | undefined): void =>
    setOutcomes((all) => ({ ...all, [section]: outcome }));

  /**
   * An edit drops the section's last outcome, except a refusal's field errors while every
   * instance stays where it was: after a move, an add or a remove their indexes are stale.
   */
  function edited(section: SectionName, moved: boolean): void {
    if (moved) moves.current[section] += 1;
    setOutcomes((all) => {
      const last = all[section];
      if (last === undefined || (last.kind === 'refused' && !moved)) return all;
      return { ...all, [section]: undefined };
    });
  }

  /** Every section but `saved` that holds no edits (its draft is `before`'s) takes its values from `stored`. */
  function follow(saved: SectionName, before: AppSettings, stored: AppSettings): void {
    if (saved !== 'general') setGeneral(afterSave(generalFormOf(before.general), generalFormOf(stored.general)));
    if (saved !== 'sources') setSources(afterSave(before.sources, stored.sources));
    if (saved !== 'pipeline') setPipeline(afterSave(pipelineOf(before), pipelineOf(stored)));
    if (saved !== 'notifiers') {
      setNotifiers(afterSave(before.notifiers, stored.notifiers));
      setInbox(afterSave(before.general.inbox_events, stored.general.inbox_events));
    }
  }

  /**
   * The stored document changed under the page (a 409 to `section`'s save): every
   * section is reloaded from `theirs`, `doc` being what the drafts were made from. A draft keeps
   * its unsaved edits where the server did not change the same key (`mergeEdits`), a key the
   * server changed takes its value, and `section` says why nothing was saved. Edits made while
   * the request was in flight are in the drafts already, so they stay.
   */
  function reloadFrom(section: SectionName, theirs: AppSettings, newRevision: number): void {
    takeStored(theirs, newRevision);
    setOutcomes({ [section]: { kind: 'stale' } });
  }

  /** Every section takes `theirs` (with the user's unsaved edits kept where the server did not change the same key), and the revision. */
  function takeStored(theirs: AppSettings, newRevision: number): void {
    const server = inPipelineOrder(theirs);
    setGeneral((now) => mergeEdits(generalFormOf(doc.general), now, generalFormOf(server.general)));
    setSources((now) => mergeEdits(doc.sources, now, server.sources));
    setPipeline((now) => pipelineOf(inPipelineOrder({ ...server, ...mergeEdits(pipelineOf(doc), now, pipelineOf(server)) })));
    setNotifiers((now) => mergeEdits(doc.notifiers, now, server.notifiers));
    setInbox((now) => mergeEdits(doc.general.inbox_events, now, server.general.inbox_events));
    setDoc(server);
    setRevision(newRevision);
  }

  /** A load put items in the stored settings: the page reads the document again, so every section shows them. */
  async function reloadAfterLoad(): Promise<void> {
    const stored = await storedDocument();
    if (stored !== undefined) takeStored(stored.settings, stored.revision);
  }

  /**
   * Saves `section`: reads the stored document first, so a change made since elsewhere (the
   * dashboard's auto-import toggle, another tab) is not undone, and sends it with only this
   * section's draft laid over it (`withDraft`). On success its saved form (`savedForm`: the secrets
   * masked as the server shows them, so a secret typed for this save shows as its mask) becomes
   * `doc`: `reset` hands the section its draft back from it, through `afterSave`, so an edit made
   * while the request was in flight is kept, and the other sections follow it unless they hold edits.
   * A refusal's errors carry the indexes of the document sent: when an instance was moved, added
   * or removed while it was in flight, they would land under the wrong instances, so they all go
   * to the summary instead, each named by the instance it was about.
   */
  async function save(
    section: SectionName,
    withDraft: (stored: AppSettings) => AppSettings,
    claims: readonly Claim[],
    reset: (saved: AppSettings) => void,
  ): Promise<void> {
    setSaving(section);
    setOutcome(section, undefined);
    const movesAtSend = moves.current[section];
    try {
      const stored = await currentSettings();
      if (stored === undefined) {
        setOutcome(section, { kind: 'failed', lines: [NOT_READ] });
        return;
      }
      const next = withDraft(stored);
      const parsed = AppSettingsSchema.safeParse(next);
      const result: PutResult = parsed.success
        ? await putSettings(parsed.data, revision)
        : { kind: 'refused', errors: issuesOf(parsed.error) };
      if (result.kind === 'stale') {
        reloadFrom(section, result.settings, result.revision);
      } else if (result.kind === 'refused') {
        const moved = moves.current[section] !== movesAtSend;
        const summary = moved ? result.errors : unclaimed(result.errors, section, claims);
        const lines = summary.map((e) => errorLine(e, next));
        setOutcome(section, { kind: 'refused', errors: moved ? [] : result.errors, lines: [...new Set(lines)] });
      } else if (result.kind === 'failed') {
        setOutcome(section, result);
      } else if (parsed.success) {
        const saved = savedForm(parsed.data, plugins);
        follow(section, doc, saved);
        setDoc(saved);
        if (result.revision !== undefined) setRevision(result.revision);
        reset(saved);
        setOutcome(section, result);
      }
    } finally {
      setSaving(undefined);
    }
  }

  const errorsOf = (section: SectionName): FieldError[] => {
    const last = outcomes[section];
    return last?.kind === 'refused' ? last.errors : [];
  };
  const unsaved = {
    general: !sameJson(general, generalFormOf(doc.general)),
    sources: !sameJson(sources, doc.sources),
    pipeline: !sameJson(pipeline, pipelineOf(doc)),
    notifiers: !sameJson(notifiers, doc.notifiers) || !sameJson(inbox, doc.general.inbox_events),
  };
  const sectionProps = (section: SectionName, dirty: boolean) => ({
    dirty,
    busy: saving === section,
    locked: saving !== undefined && saving !== section,
    outcome: outcomes[section],
  });

  const changeGeneral = (next: GeneralForm): void => {
    setGeneral(next);
    edited('general', false);
  };
  const changeSources = (next: SourceInstance[]): void => {
    edited('sources', structureOf({ sources: next }) !== structureOf({ sources }));
    setSources(next);
  };
  const changePipeline = (next: PipelineLists): void => {
    edited('pipeline', structureOf(next) !== structureOf(pipeline));
    setPipeline(next);
  };
  const changeInbox = (next: NotifyEventName[]): void => {
    setInbox(next);
    edited('notifiers', false);
  };
  const changeNotifiers = (next: NotifierInstance[]): void => {
    edited('notifiers', structureOf({ notifiers: next }) !== structureOf({ notifiers }));
    setNotifiers(next);
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-semibold">Settings</h1>
        <p className={MUTED}>Changes apply to the next job.</p>
      </div>
      {repairs.length > 0 && (
        <output className="block space-y-1 rounded-sm border border-amber-700/40 px-2 py-1 dark:border-amber-400/40">
          <p>
            Part of the stored settings could not be used, so AIM runs without it. A save clears this warning but does not bring back
            what was dropped: add a missing destination or other item again, then save.
          </p>
          <ul className="list-disc pl-5">
            {[...new Set(repairs)].map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </output>
      )}
      <DesktopAppSection authDisabled={authDisabled} tz={tz} />
      <SettingsSection
        title="Import behaviour"
        {...sectionProps('general', unsaved.general)}
        onSave={() =>
          void save(
            'general',
            // An emptied number is left out: the schema fills in its default. inbox_events is the
            // Notifications section's: the stored one goes through untouched.
            (stored) => ({ ...stored, general: { ...(generalFrom(general) as GeneralSettings), inbox_events: stored.general.inbox_events } }),
            generalClaims(),
            (saved) => setGeneral(afterSave(general, generalFormOf(saved.general))),
          )
        }
      >
        <ImportBehaviour form={general} errors={errorsOf('general')} onChange={changeGeneral} />
      </SettingsSection>
      <SettingsSection
        title="Sources"
        showWarnings
        {...sectionProps('sources', unsaved.sources)}
        onSave={() =>
          void save(
            'sources',
            (stored) => ({ ...stored, sources }),
            sourceClaims(sources, plugins, registered),
            (saved) => setSources(afterSave(sources, saved.sources)),
          )
        }
      >
        <SourceList
          sources={sources}
          plugins={plugins}
          pluginErrors={plugin_errors}
          errors={errorsOf('sources')}
          widgets={widgets}
          tools={tools}
          onChange={changeSources}
        />
      </SettingsSection>
      <SettingsSection
        title="Pipeline"
        showWarnings
        {...sectionProps('pipeline', unsaved.pipeline)}
        onSave={() =>
          void save('pipeline', (stored) => ({ ...stored, ...pipeline }), pipelineClaims(pipeline, plugins, registered), (saved) =>
            setPipeline(afterSave(pipeline, pipelineOf(saved))),
          )
        }
      >
        <PipelineList
          transforms={pipeline.transforms}
          exporters={pipeline.exporters}
          plugins={plugins}
          errors={errorsOf('pipeline')}
          widgets={widgets}
          tools={tools}
          onChange={changePipeline}
        />
      </SettingsSection>
      <SettingsSection
        title="Notifications"
        {...sectionProps('notifiers', unsaved.notifiers)}
        onSave={() =>
          void save(
            'notifiers',
            // inbox_events is `general`'s only key this section owns: the rest of the stored general stays.
            (stored) => ({ ...stored, general: { ...stored.general, inbox_events: inbox }, notifiers }),
            notifierClaims(notifiers, plugins, registered),
            (saved) => {
              setNotifiers(afterSave(notifiers, saved.notifiers));
              setInbox(afterSave(inbox, saved.general.inbox_events));
            },
          )
        }
      >
        <EventChecklist
          legend="AIM"
          events={inbox}
          hint="Kept on the Notifications page"
          error={messagesAt(errorsOf('notifiers'), 'general.inbox_events')}
          onChange={changeInbox}
        />
        {notifiers.length === 0 ? (
          <p className={HINT}>No notifiers yet.</p>
        ) : (
          <ul className="space-y-2">
            {notifiers.map((notifier, index) => (
              <li key={notifier.id} aria-label={notifier.name}>
                <NotifierInstanceForm
                  instance={notifier}
                  index={index}
                  plugin={pluginFor(plugins, 'notifier', notifier.type)}
                  errors={errorsOf('notifiers')}
                  lastDelivery={notifierHealth[notifier.id]}
                  tz={tz}
                  widgets={widgets}
                  onChange={(next) => changeNotifiers(notifiers.map((n, i) => (i === index ? next : n)))}
                  onRemove={() => changeNotifiers(notifiers.filter((_, i) => i !== index))}
                />
              </li>
            ))}
          </ul>
        )}
        <AddInstance kind="notifier" plugins={plugins} onAdd={(p) => changeNotifiers([...notifiers, newNotifier(p)])} />
      </SettingsSection>
      <SettingsFileSection
        unsaved={Object.values(unsaved).some(Boolean)}
        tz={tz}
        here={{ exporters: doc.exporters.map((one) => one.id), transforms: doc.transforms.map((one) => one.id) }}
        onLoaded={reloadAfterLoad}
      />
      <ToolsSection tools={tools} toolsChecked={toolsChecked} toolsError={toolsError} plugins={plugins} />
      <div id={ACCOUNT_ANCHOR}>
        <AccountSection username={username} envUser={envUser} authDisabled={authDisabled} />
      </div>
    </div>
  );
}
