'use client';

import { useId, useRef, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import type { HealthView } from '@aim/core/events';
import type { NotifyEventName } from '@aim/core/notifications';
import { AppSettingsSchema } from '@aim/core/settings';
import type { AppSettings, GeneralSettings, NotifierInstance, SourceInstance } from '@aim/core/settings';
import { ApiError, api, errorMessages } from '../../lib/api.ts';
import type { FieldError } from '../../lib/api.ts';
import { sameJson } from '../../lib/json.ts';
import { messagesAt } from '../../lib/schema-form.ts';
import type { Claim } from '../../lib/schema-form.ts';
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
import { ImportBehaviour } from './ImportBehaviour.tsx';
import { NotifierInstanceForm } from './NotifierInstanceForm.tsx';
import { PipelineList } from './PipelineList.tsx';
import { RootPicker } from './RootPicker.tsx';
import type { Widgets } from './SchemaForm.tsx';
import { SourceList } from './SourceList.tsx';

/** Custom SchemaForm widgets by their `widget` meta name: `dir` is the directory picker. */
const WIDGETS: Widgets = { dir: RootPicker };
const REGISTERED = Object.keys(WIDGETS);

/** What a PUT of the whole document came to. */
type PutResult =
  | { kind: 'saved' }
  /** Written, but the worker was down for the reload: it reads it at its next start (R85). */
  | { kind: 'not-reloaded' }
  | { kind: 'refused'; errors: FieldError[] }
  | { kind: 'failed'; lines: string[] };

/** A section's last save; a refusal keeps its errors for the fields and the summary lines for the rest. */
type Outcome = Exclude<PutResult, { kind: 'refused' }> | { kind: 'refused'; errors: FieldError[]; lines: string[] };

/** A 503 comes only from before the write (R85): nothing was saved. */
const WORKER_DOWN = 'Not saved: the worker is unreachable. Try again.';
/** Nothing is sent when the stored document cannot be read first (R88). */
const NOT_READ = 'Not saved: could not read the current settings. Try again.';

/** The stored document as `GET /api/settings` answers it now, in pipeline order; undefined when it cannot be read. */
async function currentSettings(): Promise<AppSettings | undefined> {
  try {
    const { settings } = await api<MaskedSettings>('/api/settings');
    return inPipelineOrder(settings);
  } catch {
    return undefined;
  }
}

async function putSettings(doc: AppSettings): Promise<PutResult> {
  try {
    const answer = await api<{ ok: true; reloaded?: boolean } | undefined>('/api/settings', { method: 'PUT', json: doc });
    return answer?.reloaded === false ? { kind: 'not-reloaded' } : { kind: 'saved' };
  } catch (err) {
    if (err instanceof ApiError && err.status === 503) return { kind: 'failed', lines: [WORKER_DOWN] };
    if (err instanceof ApiError && err.errors?.length) return { kind: 'refused', errors: err.errors };
    return { kind: 'failed', lines: [...new Set(errorMessages(err))] };
  }
}

/**
 * Save, and what the section's last save came to. "Saved" shows only while the section holds
 * nothing newer (an edit made while the save was in flight keeps the section dirty).
 */
function SaveBar({ dirty, busy, locked, outcome }: Readonly<{ dirty: boolean; busy: boolean; locked: boolean; outcome?: Outcome }>): ReactElement {
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="primary" loading={busy} disabled={!dirty || locked}>
          Save
        </Button>
        {outcome?.kind === 'saved' && !dirty && <output className={MUTED}>Saved</output>}
      </div>
      {outcome?.kind === 'not-reloaded' && (
        <output className={`block ${WARNING}`}>Saved, but the worker did not reload; it picks the change up at its next start.</output>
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
  onSave,
  children,
}: Readonly<{
  title: string;
  dirty: boolean;
  busy: boolean;
  locked: boolean;
  outcome?: Outcome;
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
        <SaveBar dirty={dirty} busy={busy} locked={locked} outcome={outcome} />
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
  /** The masked document from `readSettingsMasked`: the only settings a client component gets (R68). */
  initial: MaskedSettings;
  username: string;
  /** The account is the AIM_USERNAME one, whose password the env resets at every start. */
  envUser: boolean;
  /** `AIM_AUTH=off`: there is no login, so no password or sessions to manage. */
  authDisabled?: boolean;
  /** The worker's last delivery per notifier id (`/state` `health.notifiers`, R117), as at page load; none when the worker could not say. */
  notifierHealth?: HealthView['notifiers'];
  /** The container's zone, in which a last delivery's time shows (R78). */
  tz: string;
}

const NO_DELIVERIES: HealthView['notifiers'] = {};

/**
 * Settings (`/settings`): Import behaviour, the sources, the pipeline, notifications, each saved on its own,
 * and the account. A section's Save PUTs the whole document: the stored one, read just before,
 * with that section's edits, so another section's unsaved edits never go with it. The document is checked
 * against the schema first; a refusal's errors show under the section's fields and the rest,
 * with a "Not saved." line, by its Save. Saves wait for each other. A notifier whose last
 * delivery failed is flagged; that shows as the page loaded, with no live updates.
 */
export function SettingsPage({
  initial,
  username,
  envUser,
  authDisabled = false,
  notifierHealth = NO_DELIVERIES,
  tz,
}: Readonly<SettingsPageProps>): ReactElement {
  const { plugins, plugin_errors } = initial;
  const [doc, setDoc] = useState(() => inPipelineOrder(initial.settings));
  const [general, setGeneral] = useState(() => generalFormOf(doc.general));
  const [pipeline, setPipeline] = useState(() => pipelineOf(doc));
  const [notifiers, setNotifiers] = useState(() => doc.notifiers);
  const [sources, setSources] = useState(() => doc.sources);
  /** The events the Notifications page keeps (`general.inbox_events`, the "AIM" row): the Notifications section's, R338. */
  const [inbox, setInbox] = useState(() => doc.general.inbox_events);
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
   * Saves `section` (R88): reads the stored document first, so a change made since elsewhere (the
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
        ? await putSettings(parsed.data)
        : { kind: 'refused', errors: issuesOf(parsed.error) };
      if (result.kind === 'refused') {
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
      <SettingsSection
        title="Import behaviour"
        {...sectionProps('general', !sameJson(general, generalFormOf(doc.general)))}
        onSave={() =>
          void save(
            'general',
            // An emptied number is left out: the schema fills in its default. inbox_events is the
            // Notifications section's (R338): the stored one goes through untouched (R370).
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
        {...sectionProps('sources', !sameJson(sources, doc.sources))}
        onSave={() =>
          void save(
            'sources',
            (stored) => ({ ...stored, sources }),
            sourceClaims(sources, plugins, REGISTERED),
            (saved) => setSources(afterSave(sources, saved.sources)),
          )
        }
      >
        <SourceList sources={sources} plugins={plugins} pluginErrors={plugin_errors} errors={errorsOf('sources')} widgets={WIDGETS} onChange={changeSources} />
      </SettingsSection>
      <SettingsSection
        title="Pipeline"
        {...sectionProps('pipeline', !sameJson(pipeline, pipelineOf(doc)))}
        onSave={() =>
          void save('pipeline', (stored) => ({ ...stored, ...pipeline }), pipelineClaims(pipeline, plugins, REGISTERED), (saved) =>
            setPipeline(afterSave(pipeline, pipelineOf(saved))),
          )
        }
      >
        <PipelineList
          transforms={pipeline.transforms}
          exporters={pipeline.exporters}
          plugins={plugins}
          errors={errorsOf('pipeline')}
          widgets={WIDGETS}
          onChange={changePipeline}
        />
      </SettingsSection>
      <SettingsSection
        title="Notifications"
        {...sectionProps('notifiers', !sameJson(notifiers, doc.notifiers) || !sameJson(inbox, doc.general.inbox_events))}
        onSave={() =>
          void save(
            'notifiers',
            // inbox_events is `general`'s only key this section owns: the rest of the stored general stays.
            (stored) => ({ ...stored, general: { ...stored.general, inbox_events: inbox }, notifiers }),
            notifierClaims(notifiers, plugins, REGISTERED),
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
                  widgets={WIDGETS}
                  onChange={(next) => changeNotifiers(notifiers.map((n, i) => (i === index ? next : n)))}
                  onRemove={() => changeNotifiers(notifiers.filter((_, i) => i !== index))}
                />
              </li>
            ))}
          </ul>
        )}
        <AddInstance kind="notifier" plugins={plugins} onAdd={(p) => changeNotifiers([...notifiers, newNotifier(p)])} />
      </SettingsSection>
      <AccountSection username={username} envUser={envUser} authDisabled={authDisabled} />
    </div>
  );
}
