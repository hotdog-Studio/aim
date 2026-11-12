import { useEffect, useId, useRef, useState } from 'react';
import type { ChangeEvent, ReactElement } from 'react';
import type { TestOption } from '@aim/core/plugins';
import { isMasked } from '@aim/core/secrets';
import { useDraftText } from '../../hooks/useDraftText.ts';
import { api, errorMessages } from '../../lib/api.ts';
import type { FieldError } from '@aim/core/util';
import { isRecord } from '../../lib/json.ts';
import {
  isPathKey,
  labelOf,
  messagesAt,
  optionsFrom,
  optionsUrl,
  propertiesOf,
  testOptionsKey,
  textOf,
  valueFromText,
  widgetOf,
  withValue,
} from '../../lib/schema-form.ts';
import type { Control, JsonSchema } from '../../lib/schema-form.ts';
import { Checkbox } from '../ui/Checkbox.tsx';
import { Field } from '../ui/Field.tsx';
import { FOCUS_RING } from '../ui/focusRing.ts';
import { scrollRegion } from '../ui/scrollRegion.ts';
import { FIELD_ERROR, HINT, LINK_BUTTON, MUTED } from '../ui/text.ts';

/**
 * What a custom widget gets. `value` is the stored value, or the schema default while there is
 * none; `onChange(undefined)` removes the key so the default applies on save. `error` holds the
 * messages at `path` (the dotted path errors use, e.g. `exporters.0.config.root`) and the paths
 * under it. The widget renders its own label and error; `schema` is its property's JSON Schema
 * (`description`, `default` and any meta such as `widget`).
 */
export interface WidgetProps {
  value: unknown;
  onChange(v: unknown): void;
  error?: string;
  schema: Record<string, unknown>;
  path: string;
  label: string;
}
export type Widget = (props: WidgetProps) => ReactElement;
/** Custom widgets by the name a property's `widget` meta gives (Task 41 registers `dir`). */
export type Widgets = Readonly<Record<string, Widget>>;

/** The lists a Test answered with (`TestResult.options`), by key. */
export type TestLists = Readonly<Record<string, readonly TestOption[]>>;

export interface SchemaFormProps {
  schema: Record<string, unknown>;
  value: Record<string, unknown>;
  onChange(next: Record<string, unknown>): void;
  errors: readonly FieldError[];
  /** The dotted path of `value` in the settings document, e.g. `exporters.0.config`. */
  pathPrefix: string;
  widgets?: Widgets;
  /** The lists the instance's last Test answered with (`TestResult.options`), by key: what a `test:<key>` options field is a select over. */
  testOptions?: TestLists;
}

const NO_WIDGETS: Widgets = {};

interface FieldProps {
  name: string;
  prop: JsonSchema;
  /** The stored value, or the property's default while there is none. */
  value: unknown;
  label: string;
  help?: string;
  error?: string;
  onChange(next: unknown): void;
}

type TextControl = Extract<Control, 'text' | 'integer' | 'number' | 'lines'>;

/** Text, numbers and line lists: what is typed is shown as typed while focused (useDraftText). */
function TextInput({ control, name, prop, value, label, help, error, onChange }: Readonly<FieldProps & { control: TextControl }>): ReactElement {
  const draft = useDraftText(textOf(value));
  const handlers = {
    value: draft.value,
    onFocus: draft.onFocus,
    onBlur: draft.onBlur,
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      draft.onType(e.target.value);
      onChange(valueFromText(control, e.target.value, prop));
    },
  };
  if (control === 'lines') {
    return (
      <Field label={label} help={help ?? 'One per line.'} error={error}>
        <textarea rows={3} className="w-full font-mono" {...handlers} />
      </Field>
    );
  }
  if (control === 'text') {
    return (
      <Field label={label} help={help} error={error}>
        <input className={isPathKey(name) ? 'w-full font-mono' : 'w-full'} {...handlers} />
      </Field>
    );
  }
  const bound = (key: 'minimum' | 'maximum'): number | undefined => {
    const n = prop[key];
    return typeof n === 'number' ? n : undefined;
  };
  return (
    <Field label={label} help={help} error={error}>
      <input
        type="number"
        className="w-full"
        min={bound('minimum')}
        max={bound('maximum')}
        step={control === 'integer' ? 1 : 'any'}
        {...handlers}
      />
    </Field>
  );
}

/**
 * A secret: a password input holding the mask the API sent. Focusing it clears it for a new
 * value; typing replaces it. Emptying it never deletes a saved secret (R86): the saved mask is
 * emitted again and shows on blur, so the key stays and the server keeps the stored value. A
 * secret that was never saved (no mask yet) is removed when emptied. The saved mask is the one it
 * mounted with, or a newer one handed down (a save's read-back); the help spells it out, since
 * the password input hides its last four characters, until the next save.
 */
function SecretInput({ prop, value, label, help, error, onChange }: Readonly<FieldProps>): ReactElement {
  const shown = textOf(value);
  const masked = isMasked(shown);
  const [savedMask, setSavedMask] = useState(masked ? shown : undefined);
  if (masked && shown !== savedMask) setSavedMask(shown);
  const draft = useDraftText(shown, masked);
  const hint = savedMask === undefined ? help : [help, `Saved: ${savedMask}`].filter(Boolean).join(' ');
  return (
    <Field label={label} help={hint} error={error}>
      <input
        type="password"
        autoComplete="new-password"
        className="w-full"
        value={draft.value}
        placeholder={savedMask === undefined ? undefined : 'Leave empty to keep the saved secret'}
        onFocus={draft.onFocus}
        onBlur={draft.onBlur}
        onChange={(e) => {
          const text = e.target.value;
          draft.onType(text);
          onChange(text === '' && savedMask !== undefined ? savedMask : valueFromText('secret', text, prop));
        }}
      />
    </Field>
  );
}

function EnumSelect({ prop, value, label, help, error, onChange }: Readonly<FieldProps>): ReactElement {
  const options = (prop['enum'] as unknown[]).map((option) => textOf(option));
  const current = value === undefined ? '' : textOf(value);
  const hasDefault = prop['default'] !== undefined;
  return (
    <Field label={label} help={help} error={error}>
      <select
        className="w-full"
        value={current}
        onChange={(e) => {
          const picked = (prop['enum'] as unknown[]).find((o) => textOf(o) === e.target.value);
          onChange(picked ?? (e.target.value === '' ? undefined : e.target.value));
        }}
      >
        {!hasDefault && <option value="">—</option>}
        {current !== '' && !options.includes(current) && <option value={current}>{current}</option>}
        {options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    </Field>
  );
}

/**
 * A select filled from `GET /api/<options>`; a stored value the list lacks stays offered. A
 * failed load says why, with Try again, which asks once more. Try again goes with its alert, so it
 * hands the focus to the select it loads; should that load fail too, the new Try again takes it,
 * unless the user has moved it meanwhile.
 */
function OptionsSelect({ value, label, help, error, onChange, source }: Readonly<FieldProps & { source: string }>): ReactElement {
  const [options, setOptions] = useState<string[]>();
  const [loadError, setLoadError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const select = useRef<HTMLSelectElement>(null);
  const tryAgain = useRef<HTMLButtonElement>(null);
  const retried = useRef(false);
  const url = optionsUrl(source);
  useEffect(() => {
    if (!retried.current || options === undefined) return; // still loading
    retried.current = false;
    if (loadError !== undefined && document.activeElement === select.current) tryAgain.current?.focus();
  }, [options, loadError]);
  useEffect(() => {
    if (url === undefined) {
      setOptions([]);
      setLoadError(`"${source}" is not a list AIM serves`);
      return;
    }
    let live = true;
    api<unknown>(url).then(
      (body) => {
        if (live) setOptions(optionsFrom(body));
      },
      (err: unknown) => {
        if (!live) return;
        setOptions([]);
        setLoadError(errorMessages(err).join(' '));
      },
    );
    return () => {
      live = false;
    };
  }, [source, url, attempt]);
  function retry(): void {
    select.current?.focus();
    retried.current = true;
    setOptions(undefined);
    setLoadError(undefined);
    setAttempt((n) => n + 1);
  }
  const current = textOf(value);
  const listed = options ?? [];
  return (
    <div>
      <Field label={label} help={help} error={error}>
        <select
          ref={select}
          className="w-full"
          value={current}
          onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
        >
          <option value="">{options === undefined ? 'Loading…' : 'Choose…'}</option>
          {current !== '' && !listed.includes(current) && <option value={current}>{current}</option>}
          {listed.map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
      </Field>
      {loadError && (
        <p role="alert" className={FIELD_ERROR}>
          {`Could not load the choices: ${loadError}`}
          {url !== undefined && (
            // Underlined, as a link in a sentence is: red and blue alone do not tell it from the text.
            <button ref={tryAgain} type="button" className={`ml-2 underline ${LINK_BUTTON}`} onClick={retry}>
              Try again
            </button>
          )}
        </p>
      )}
    </div>
  );
}

const TEST_LIST_HINT = 'Press Test to load the list';

/**
 * A field whose choices come from the instance's last Test (`options: 'test:<key>'`, R597): a select of that list, storing the
 * choice's value and showing its label; a stored value the list lacks stays offered. Until a Test has answered with the list
 * (or when it is empty) it is a text input holding the stored value, with the hint to press Test.
 */
function TestOptionsSelect({
  choices,
  ...field
}: Readonly<FieldProps & { choices: readonly TestOption[] | undefined }>): ReactElement {
  if (choices === undefined || choices.length === 0) return <TextInput {...field} control="text" help={field.help ?? TEST_LIST_HINT} />;
  const current = textOf(field.value);
  return (
    <Field label={field.label} help={field.help} error={field.error}>
      <select className="w-full" value={current} onChange={(e) => field.onChange(e.target.value === '' ? undefined : e.target.value)}>
        <option value="">Choose…</option>
        {current !== '' && !choices.some((c) => c.value === current) && <option value={current}>{current}</option>}
        {choices.map((c) => (
          <option key={c.value} value={c.value}>
            {c.label}
          </option>
        ))}
      </select>
    </Field>
  );
}

/** A value no control edits (a record, a list of objects, a secret that is not text), shown as JSON. */
function ReadOnly({ value, label, help, error }: Readonly<FieldProps>): ReactElement {
  const labelId = useId();
  return (
    <div>
      <span id={labelId} className={`mb-0.5 block ${MUTED}`}>
        {label}
      </span>
      <pre
        {...scrollRegion({ labelledBy: labelId })}
        className={`overflow-x-auto rounded-sm border border-zinc-200 p-1 font-mono text-xs dark:border-zinc-800 ${FOCUS_RING}`}
      >
        {value === undefined ? '—' : JSON.stringify(value, null, 2)}
      </pre>
      <p className={HINT}>{help ? `${help} Not editable here.` : 'Not editable here.'}</p>
      {error && <p className={FIELD_ERROR}>{error}</p>}
    </div>
  );
}

/** Controls that take the full width of the form's two columns. */
const WIDE: ReadonlySet<Control> = new Set(['lines', 'fieldset', 'json', 'widget']);

function SchemaField({
  name,
  prop,
  stored,
  path,
  errors,
  widgets,
  registered,
  testOptions,
  onChange,
}: Readonly<{
  name: string;
  prop: JsonSchema;
  stored: unknown;
  path: string;
  errors: readonly FieldError[];
  widgets: Widgets;
  registered: readonly string[];
  testOptions?: TestLists;
  onChange(next: unknown): void;
}>): ReactElement {
  const control = widgetOf(prop, registered);
  const description = prop['description'];
  const field: FieldProps = {
    name,
    prop,
    value: stored ?? prop['default'],
    label: labelOf(name, prop),
    help: typeof description === 'string' ? description : undefined,
    error: messagesAt(errors, path, control !== 'fieldset'),
    onChange,
  };
  switch (control) {
    case 'widget': {
      const Custom = widgets[prop['widget'] as string]!;
      return <Custom value={field.value} onChange={onChange} error={field.error} schema={prop} path={path} label={field.label} />;
    }
    case 'secret':
      return <SecretInput {...field} />;
    case 'options':
      return <OptionsSelect {...field} source={prop['options'] as string} />;
    case 'testOptions':
      return <TestOptionsSelect {...field} choices={testOptions?.[testOptionsKey(prop)!]} />;
    case 'enum':
      return <EnumSelect {...field} />;
    case 'checkbox':
      return <Checkbox label={field.label} help={field.help} error={field.error} checked={field.value === true} onChange={onChange} />;
    case 'fieldset':
      return (
        <fieldset className="space-y-2 rounded-sm border border-zinc-300 p-2 dark:border-zinc-700">
          <legend className="px-1 font-semibold">{field.label}</legend>
          {field.help && <p className={HINT}>{field.help}</p>}
          <SchemaForm
            schema={prop}
            value={isRecord(field.value) ? field.value : {}}
            onChange={onChange}
            errors={errors}
            pathPrefix={path}
            widgets={widgets}
            testOptions={testOptions}
          />
          {field.error && <p className={FIELD_ERROR}>{field.error}</p>}
        </fieldset>
      );
    case 'json':
      return <ReadOnly {...field} />;
    default:
      return <TextInput {...field} control={control} />;
  }
}

/**
 * A plugin config's form, generated from its JSON Schema: one control per declared property, in
 * declaration order (see `widgetOf` for which), labelled by `title` or the key in words, with the
 * `description` as help and the errors at `pathPrefix.<key>` under each. Every change emits the
 * whole config: an emptied text or number field removes its key so the default applies, other
 * keys (undeclared ones too) pass through untouched.
 */
export function SchemaForm({
  schema,
  value,
  onChange,
  errors,
  pathPrefix,
  widgets = NO_WIDGETS,
  testOptions,
}: Readonly<SchemaFormProps>): ReactElement {
  const registered = Object.keys(widgets);
  return (
    <div className="grid gap-x-3 gap-y-2 sm:grid-cols-2">
      {propertiesOf(schema).map(([key, prop]) => {
        const wide = WIDE.has(widgetOf(prop, registered)) || isPathKey(key);
        return (
          <div key={key} className={wide ? 'min-w-0 sm:col-span-2' : 'min-w-0'}>
            <SchemaField
              name={key}
              prop={prop}
              stored={Object.hasOwn(value, key) ? value[key] : undefined}
              path={`${pathPrefix}.${key}`}
              errors={errors}
              widgets={widgets}
              registered={registered}
              testOptions={testOptions}
              onChange={(next) => onChange(withValue(value, key, next))}
            />
          </div>
        );
      })}
    </div>
  );
}
