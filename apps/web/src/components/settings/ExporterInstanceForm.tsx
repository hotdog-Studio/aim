import { useState } from 'react';
import type { ReactElement } from 'react';
import { resolveGroup } from '@aim/core/plugins';
import type { PluginDescription, TestResult } from '@aim/core/plugins';
import type { ExporterInstance, GroupSettings, TransformInstance } from '@aim/core/settings';
import { useDraftText } from '../../hooks/useDraftText.ts';
import { api } from '../../lib/api.ts';
import type { FieldError } from '../../lib/api.ts';
import { layoutSchemaSplit } from '../../lib/layout-editor.ts';
import { mergedGroup, patchedTransform } from '../../lib/settings-form.ts';
import { linesOf, messagesAt, textOf } from '../../lib/schema-form.ts';
import { Checkbox } from '../ui/Checkbox.tsx';
import { Field } from '../ui/Field.tsx';
import { FIELD_ERROR, HINT } from '../ui/text.ts';
import { GroupFields } from './GroupFields.tsx';
import { LayoutEditor } from './LayoutEditor.tsx';
import { SchemaForm } from './SchemaForm.tsx';
import type { TestLists, Widgets } from './SchemaForm.tsx';
import { TestButton } from './TestButton.tsx';

/** The pipeline lists an instance can sit in; its error paths start `<list>.<index>`. */
export type PipelineListName = 'exporters' | 'transforms';

export interface ExporterInstanceFormProps<T extends ExporterInstance> {
  list: PipelineListName;
  instance: T;
  index: number;
  /** The plugin describing the instance's type; an instance of an unknown type gets no form. */
  plugin: PluginDescription;
  errors: readonly FieldError[];
  widgets?: Widgets;
  onChange(next: T): void;
}

const isTransform = (instance: ExporterInstance): instance is TransformInstance => 'apply_to' in instance;

const KINDS = [
  { kind: 'photo', label: 'Photos' },
  { kind: 'video', label: 'Videos' },
  { kind: 'audio', label: 'Audio' },
] as const;

type TransformPatch = Partial<Pick<TransformInstance, 'apply_to' | 'keep_original' | 'group'>>;

/**
 * A transform's filter (spec "Transform plugins"): the kinds and extensions it applies to, and whether originals are kept; for a
 * type that takes groups (R538) also how its groups form, with the type's own defaults shown for what is left unset.
 */
function TransformFilter({
  instance,
  plugin,
  prefix,
  errors,
  onPatch,
}: Readonly<{
  instance: TransformInstance;
  plugin: PluginDescription;
  prefix: string;
  errors: readonly FieldError[];
  onPatch(patch: TransformPatch): void;
}>): ReactElement {
  const { kinds, extensions } = instance.apply_to;
  const typed = useDraftText(textOf(extensions ?? []));
  const kindsError = messagesAt(errors, `${prefix}.apply_to.kinds`);
  return (
    <>
      <fieldset className="space-y-2 rounded-sm border border-zinc-300 p-2 dark:border-zinc-700">
        <legend className="px-1 font-semibold">Applies to</legend>
        <div className="flex flex-wrap gap-x-3">
          {KINDS.map(({ kind, label }) => (
            <Checkbox
              key={kind}
              label={label}
              checked={kinds.includes(kind)}
              onChange={(on) =>
                onPatch({
                  apply_to: { ...instance.apply_to, kinds: KINDS.map((k) => k.kind).filter((k) => (k === kind ? on : kinds.includes(k))) },
                })
              }
            />
          ))}
        </div>
        {kindsError && <p className={FIELD_ERROR}>{kindsError}</p>}
        <Field
          label="Extensions"
          help="One per line; leave empty for every file of those kinds."
          error={messagesAt(errors, `${prefix}.apply_to.extensions`)}
        >
          <textarea
            rows={2}
            className="w-full font-mono"
            value={typed.value}
            onFocus={typed.onFocus}
            onBlur={typed.onBlur}
            onChange={(e) => {
              typed.onType(e.target.value);
              const lines = linesOf(e.target.value);
              onPatch({ apply_to: lines.length > 0 ? { kinds, extensions: lines } : { kinds } });
            }}
          />
        </Field>
      </fieldset>
      <Checkbox
        label="Keep the original"
        checked={instance.keep_original}
        error={messagesAt(errors, `${prefix}.keep_original`, false)}
        onChange={(on) => onPatch({ keep_original: on })}
      />
      {plugin.groups !== undefined && (
        <GroupFields
          group={instance.group}
          defaults={resolveGroup(plugin.groups)}
          prefix={prefix}
          errors={errors}
          onPatch={(patch: GroupSettings) => onPatch({ group: mergedGroup(instance.group, patch) })}
        />
      )}
    </>
  );
}

/**
 * One pipeline instance's settings: the type's hint when it has one (R596), its config, generated from the type's JSON Schema; for a
 * transform, the filter; and a Test button when the type supports one, which tests the config as
 * held here (masked secrets included) under the instance's id, so the server restores the saved
 * secrets (R66).
 *
 * A folder-like type (one whose schema has `folder_template`) edits the layout keys it declares,
 * and its roots when it declares `root`, in the LayoutEditor; a SchemaForm of the remaining
 * fields follows. Both emit the whole config, so neither drops the other's keys. `widgets`
 * carries the custom widgets (such as `dir`) down to SchemaForm. The form holds the lists the instance's last Test answered with
 * (`TestResult.options`, R597): a field marked `options: 'test:<key>'` is a select over them. A later Test that answers with no
 * lists (a failure) leaves the last ones in place, and an edit to the config does not drop them.
 */
export function ExporterInstanceForm<T extends ExporterInstance>({
  list,
  instance,
  index,
  plugin,
  errors,
  widgets,
  onChange,
}: Readonly<ExporterInstanceFormProps<T>>): ReactElement {
  const prefix = `${list}.${index}`;
  const [tested, setTested] = useState<TestLists>();
  const test = (): Promise<TestResult> =>
    api<TestResult>('/api/exporters/test', {
      method: 'POST',
      json: { id: instance.id, type: instance.type, config: instance.config },
    });
  const layout = layoutSchemaSplit(plugin.schema);
  const setConfig = (config: Record<string, unknown>): void => onChange({ ...instance, config });
  return (
    <div className="space-y-2">
      {plugin.hint && <p className={HINT}>{plugin.hint}</p>}
      {layout && (
        <LayoutEditor value={instance.config} errors={errors} pathPrefix={`${prefix}.config`} fields={layout.fields} onChange={setConfig} />
      )}
      <SchemaForm
        schema={layout?.rest ?? plugin.schema}
        value={instance.config}
        errors={errors}
        pathPrefix={`${prefix}.config`}
        widgets={widgets}
        testOptions={tested}
        onChange={setConfig}
      />
      {list === 'transforms' && isTransform(instance) && (
        <TransformFilter
          instance={instance}
          plugin={plugin}
          prefix={prefix}
          errors={errors}
          onPatch={(patch) => onChange(patchedTransform(instance, patch))}
        />
      )}
      {list === 'exporters' && plugin.supportsTest && (
        <TestButton run={test} subject={instance.config} onResult={(result) => setTested((lists) => result.options ?? lists)} />
      )}
    </div>
  );
}
