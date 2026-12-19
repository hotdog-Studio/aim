import { useEffect, useState } from 'react';
import type { ReactElement, SubmitEvent } from 'react';
import { isDropVolume } from '@aim/core/drop';
import type { AfterImport } from '@aim/core/drop';
import { CardRulesSchema } from '@aim/core/rules';
import type { CardRules, OverrideKey } from '@aim/core/rules';
import { api, errorMessages } from '../../lib/api.ts';
import { overrideKeyOf } from '../../lib/types.ts';
import type { ExporterRef, RulesContext, RulesExporter } from '../../lib/types.ts';
import { Button } from '../ui/Button.tsx';
import { Field } from '../ui/Field.tsx';
import { ERROR, HINT, MUTED } from '../ui/text.ts';

/** A boolean a card may override: left to the global setting, or forced on or off. */
type Tri = 'inherit' | 'on' | 'off';

/** What a drop card does with its imported files: the folder's own setting, or one of its choices. */
type AfterImportChoice = 'inherit' | AfterImport;

/** The form's part of one instance list (exporters or transforms). */
interface ListState {
  /** The card stores no list and follows the global one: the boxes show it and cannot be edited. */
  inherit: boolean;
  /** The ids the card's own list holds (used while `inherit` is off): instances the context lists, enabled or not. */
  checked: string[];
  /** Stored ids the settings no longer hold (deleted instances): shown, and left out of the next save. */
  removed: string[];
  /** The card's stored rules had a list, even an empty one: the section stays on screen so that it can be undone. */
  stored: boolean;
}

type ListName = 'exporters' | 'transforms';

interface FormState {
  exporters: ListState;
  transforms: ListState;
  /** Exporter id → the text typed for its type's override. */
  overrides: Partial<Record<string, string>>;
  auto_import: Tri;
  require_dcim: Tri;
  extensions: string;
  clock_offset: string;
  after_import: AfterImportChoice;
}

const OVERRIDE_LABELS: Record<OverrideKey, string> = {
  folder_template: 'Folder template',
  album_template: 'Album template',
  path: 'Path',
};

const OFFSET_ERROR = 'Use a value like +1h, -30m or +90s';
const SAVED_FOR_MS = 3000;
const LEGEND = 'mb-1 font-semibold';

function triOf(value: boolean | undefined): Tri {
  if (value === undefined) return 'inherit';
  return value ? 'on' : 'off';
}

/** An instance's name, marked when it is disabled: its box still works, so a rule naming it is kept (R82). */
const labelOf = (item: ExporterRef): string => (item.enabled ? item.name : `${item.name} (disabled)`);

/** The exporters, enabled or not, that offer an override, each with its key. */
function overridable(context: RulesContext): Array<{ exporter: RulesExporter; key: OverrideKey }> {
  return context.exporters.flatMap((exporter) => {
    const key = overrideKeyOf(exporter.type);
    return key === undefined ? [] : [{ exporter, key }];
  });
}

/** One list's state from the stored ids; `alsoNamed` are further stored ids (override keys) to report if unknown. */
function listOf(stored: string[] | undefined, items: ExporterRef[], alsoNamed: string[] = []): ListState {
  const known = new Set(items.map((item) => item.id));
  const ids = stored ?? [];
  return {
    inherit: stored === undefined,
    checked: ids.filter((id) => known.has(id)),
    removed: [...new Set([...ids, ...alsoNamed])].filter((id) => !known.has(id)),
    stored: stored !== undefined,
  };
}

function formOf(rules: CardRules | null, context: RulesContext): FormState {
  const overrides: FormState['overrides'] = {};
  for (const { exporter, key } of overridable(context)) {
    const value = rules?.exporter_overrides?.[exporter.id]?.[key];
    if (typeof value === 'string') overrides[exporter.id] = value;
  }
  return {
    exporters: listOf(rules?.exporters, context.exporters, Object.keys(rules?.exporter_overrides ?? {})),
    transforms: listOf(rules?.transforms, context.transforms),
    overrides,
    auto_import: triOf(rules?.auto_import),
    require_dcim: triOf(rules?.require_dcim),
    extensions: rules?.extensions ?? '',
    clock_offset: rules?.clock_offset ?? '',
    after_import: rules?.after_import ?? 'inherit',
  };
}

/** The ids checked, in pipeline order; only instances the form offers. */
const checkedIds = (items: ExporterRef[], checked: string[]): string[] =>
  items.filter((item) => checked.includes(item.id)).map((item) => item.id);

/** The ids the global list runs: the enabled instances, which a card with no list of its own inherits. */
const inheritedIds = (items: ExporterRef[]): string[] => items.filter((item) => item.enabled).map((item) => item.id);

/** What a card's own list that holds nothing means for each section. */
const NONE_HINT: Record<ListName, string> = {
  exporters: 'None: this card is not imported (it waits with "No exporters enabled").',
  transforms: 'None: no transforms run for this card.',
};

/**
 * The rules the form holds: only what differs from inheriting, with text trimmed and blanks
 * left out. `{}` means the card inherits everything. A list the card owns is stored as ticked,
 * an empty one too (it runs none); ids of deleted instances are left out.
 */
function rulesFrom(form: FormState, context: RulesContext): CardRules {
  const rules: CardRules = {};
  if (!form.exporters.inherit) rules.exporters = checkedIds(context.exporters, form.exporters.checked);
  if (!form.transforms.inherit) rules.transforms = checkedIds(context.transforms, form.transforms.checked);
  const overrides: Record<string, Record<string, string>> = {};
  for (const { exporter, key } of overridable(context)) {
    const value = form.overrides[exporter.id]?.trim();
    if (value) overrides[exporter.id] = { [key]: value };
  }
  if (Object.keys(overrides).length > 0) rules.exporter_overrides = overrides;
  if (form.auto_import !== 'inherit') rules.auto_import = form.auto_import === 'on';
  if (form.require_dcim !== 'inherit') rules.require_dcim = form.require_dcim === 'on';
  const extensions = form.extensions.trim();
  if (extensions) rules.extensions = extensions;
  const offset = form.clock_offset.trim();
  if (offset) rules.clock_offset = offset;
  if (form.after_import !== 'inherit') rules.after_import = form.after_import;
  return rules;
}

/**
 * "Use the global list", then one checkbox per instance, disabled ones marked. With the global
 * list in use the boxes show what it runs (the enabled instances) and cannot be changed; with
 * it off they are the card's own list, which may be empty. Under them: what an empty own list
 * means, and the stored ids a save will drop.
 */
function CheckList({
  name,
  items,
  list,
  onInherit,
  onChange,
}: Readonly<{
  name: ListName;
  items: ExporterRef[];
  list: ListState;
  onInherit(inherit: boolean): void;
  onChange(checked: string[]): void;
}>): ReactElement {
  const { inherit, removed } = list;
  const checked = inherit ? inheritedIds(items) : list.checked;
  return (
    <fieldset>
      <legend className={LEGEND}>{name === 'exporters' ? 'Exporters' : 'Transforms'}</legend>
      <label className="mb-1 flex items-center gap-1.5">
        <input type="checkbox" checked={inherit} onChange={(e) => onInherit(e.target.checked)} />
        <span>Use the global list</span>
      </label>
      <div className="flex flex-wrap gap-x-3 gap-y-1">
        {items.map((item) => (
          <label key={item.id} className="flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={checked.includes(item.id)}
              disabled={inherit}
              onChange={(e) => onChange(e.target.checked ? [...checked, item.id] : checked.filter((id) => id !== item.id))}
            />
            <span>{labelOf(item)}</span>
          </label>
        ))}
      </div>
      {!inherit && checked.length === 0 && <p className={HINT}>{NONE_HINT[name]}</p>}
      {removed.length > 0 && <p className={HINT}>{`removed on save: ${removed.join(', ')}`}</p>}
    </fieldset>
  );
}

function TriSelect({
  label,
  value,
  inherited,
  onChange,
}: Readonly<{ label: string; value: Tri; inherited: boolean; onChange(value: Tri): void }>): ReactElement {
  return (
    <Field label={label}>
      <select value={value} onChange={(e) => onChange(e.target.value as Tri)}>
        <option value="inherit">{`inherits: ${inherited ? 'on' : 'off'}`}</option>
        <option value="on">on</option>
        <option value="off">off</option>
      </select>
    </Field>
  );
}

export interface RulesFormProps {
  volumeId: string;
  rules: CardRules | null;
  context: RulesContext;
  /** Runs once the worker has stored the rules, with what it stored: null when the card inherits everything. */
  onSaved(rules: CardRules | null): void;
}

/**
 * A card's rules (spec "Per-card rules"): exporters and transforms to run, one override per
 * exporter that offers one, auto-import and Only camera folders, extensions and the clock offset,
 * and for a drop folder's card what happens to its files after import.
 * Anything left blank or on "inherits" is not part of the rules, and a form with nothing set
 * saves `rules: null`. Each list is the global one ("Use the global list") or the card's own, which
 * may be empty: no exporters (the card is not imported) or no transforms.
 * The offset is checked here first; the worker checks the rest.
 * Disabled instances are offered too, so a rule that names one survives an unrelated save; ids
 * of deleted instances are listed as "removed on save" and dropped (R82).
 */
export function RulesForm({ volumeId, rules, context, onSaved }: Readonly<RulesFormProps>): ReactElement {
  const [form, setForm] = useState(() => formOf(rules, context));
  const [busy, setBusy] = useState(false);
  /** The form as the last save left it: "Saved" shows while the form is still that one, for 3 s at most. */
  const [savedAs, setSavedAs] = useState<FormState>();
  const [offsetError, setOffsetError] = useState<string>();
  const [errors, setErrors] = useState<string[]>([]);

  useEffect(() => {
    if (savedAs === undefined) return;
    const timer = setTimeout(() => setSavedAs(undefined), SAVED_FOR_MS);
    return () => clearTimeout(timer);
  }, [savedAs]);

  function set<K extends keyof FormState>(key: K, value: FormState[K]): void {
    setForm((f) => ({ ...f, [key]: value }));
  }

  function setOverride(exporterId: string, value: string): void {
    setForm((f) => ({ ...f, overrides: { ...f.overrides, [exporterId]: value } }));
  }

  function setChecked(name: ListName, checked: string[]): void {
    setForm((f) => ({ ...f, [name]: { ...f[name], checked } }));
  }

  /** Off starts the card's own list from what the global one runs; on drops the card's own ticks. */
  function setInherit(name: ListName, inherit: boolean): void {
    setForm((f) => ({
      ...f,
      [name]: { ...f[name], inherit, checked: inherit ? [] : inheritedIds(context[name]) },
    }));
  }

  /**
   * PATCHes the rules the form holds. Once stored, the form shows them as the server keeps them,
   * unless it was edited while the request was in flight: the newer edit stays, with no "Saved".
   */
  async function save(e: SubmitEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    const sent = form;
    setSavedAs(undefined);
    setOffsetError(undefined);
    setErrors([]);
    const held = rulesFrom(form, context);
    let next: CardRules | null = null;
    if (Object.keys(held).length > 0) {
      const parsed = CardRulesSchema.safeParse(held);
      if (!parsed.success) {
        const issues = parsed.error.issues;
        if (issues.some((i) => i.path[0] === 'clock_offset')) setOffsetError(OFFSET_ERROR);
        setErrors(issues.filter((i) => i.path[0] !== 'clock_offset').map((i) => `${i.path.join('.')}: ${i.message}`));
        return;
      }
      next = parsed.data;
    }
    setBusy(true);
    try {
      await api(`/api/volumes/${encodeURIComponent(volumeId)}`, { method: 'PATCH', json: { rules: next } });
      const stored = formOf(next, context);
      setForm((now) => (now === sent ? stored : now));
      setSavedAs(stored);
      onSaved(next);
    } catch (err) {
      setErrors(errorMessages(err, 'rules'));
    } finally {
      setBusy(false);
    }
  }

  const overrides = overridable(context);
  // No transforms at all: the section shows only to say what a save does to the stored ones.
  const showTransforms = context.transforms.length > 0 || form.transforms.removed.length > 0 || form.transforms.stored;
  return (
    <form onSubmit={(e) => void save(e)} className="max-w-xl space-y-3 py-1">
      <CheckList
        name="exporters"
        items={context.exporters}
        list={form.exporters}
        onInherit={(inherit) => setInherit('exporters', inherit)}
        onChange={(checked) => setChecked('exporters', checked)}
      />
      {showTransforms && (
        <CheckList
          name="transforms"
          items={context.transforms}
          list={form.transforms}
          onInherit={(inherit) => setInherit('transforms', inherit)}
          onChange={(checked) => setChecked('transforms', checked)}
        />
      )}
      {overrides.length > 0 && (
        <fieldset className="space-y-2">
          <legend className={LEGEND}>Per-exporter overrides</legend>
          {overrides.map(({ exporter, key }) => (
            <Field key={exporter.id} label={`${labelOf(exporter)} · ${OVERRIDE_LABELS[key]}`}>
              <input
                className="w-full font-mono"
                value={form.overrides[exporter.id] ?? ''}
                placeholder={`inherits: ${exporter[key] ?? '(default)'}`}
                onChange={(e) => setOverride(exporter.id, e.target.value)}
              />
            </Field>
          ))}
        </fieldset>
      )}
      <fieldset className="grid gap-2 sm:grid-cols-2">
        <legend className={LEGEND}>Behaviour</legend>
        <TriSelect
          label="Auto-import"
          value={form.auto_import}
          inherited={context.general.auto_import}
          onChange={(value) => set('auto_import', value)}
        />
        <TriSelect
          label="Only camera folders"
          value={form.require_dcim}
          inherited={context.general.require_dcim}
          onChange={(value) => set('require_dcim', value)}
        />
        <Field label="Extensions">
          <input
            className="w-full"
            value={form.extensions}
            placeholder={`inherits: ${context.general.extensions}`}
            onChange={(e) => set('extensions', e.target.value)}
          />
        </Field>
        {isDropVolume(volumeId) && (
          <Field label="After import" help="Move and delete need the drop folder mounted read-write, and take a file only once it is at every enabled destination that keeps a copy.">
            <select value={form.after_import} onChange={(e) => set('after_import', e.target.value as AfterImportChoice)}>
              <option value="inherit">{"inherits: the folder's setting"}</option>
              <option value="keep">keep</option>
              <option value="move">move</option>
              <option value="delete">delete</option>
            </select>
          </Field>
        )}
        <Field label="Clock offset" help="e.g. +1h, -30m, +90s" error={offsetError}>
          <input
            className="w-full"
            value={form.clock_offset}
            placeholder="+1h"
            aria-invalid={offsetError ? true : undefined}
            onChange={(e) => set('clock_offset', e.target.value)}
          />
        </Field>
      </fieldset>
      <div className="flex items-center gap-2">
        <Button type="submit" variant="primary" loading={busy}>
          Save
        </Button>
        {savedAs === form && <output className={MUTED}>Saved</output>}
      </div>
      {errors.length > 0 && (
        // The alert is a wrapper: a `role` on the `<ul>` itself would replace its list role and leave its `<li>`s in no list (axe `listitem`).
        <div role="alert" className={ERROR}>
          <ul>
            {errors.map((message) => (
              <li key={message}>{message}</li>
            ))}
          </ul>
        </div>
      )}
    </form>
  );
}
