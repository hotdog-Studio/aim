import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { LAYOUT_PRESETS, PRESET_IDS } from '@aim/core/layout';
import type { PresetId, TreeNode } from '@aim/core/layout';
import { useDesktop } from '../../hooks/useDesktop.ts';
import { useDraftText } from '../../hooks/useDraftText.ts';
import { api } from '../../lib/api.ts';
import type { FieldError } from '@aim/core/util';
import {
  choicesOf,
  flagSetting,
  MIRRORED_KEYS,
  insertAt,
  isMirror,
  layoutProblems,
  presetOf,
  previewProblem,
  previewRequest,
  textSetting,
  verifyChoices,
  verifySetting,
  withAscMhl,
  withFolderTemplate,
  withPreset,
  withoutUndeclared,
} from '../../lib/layout-editor.ts';
import type { LayoutFields } from '../../lib/layout-editor.ts';
import { messagesAt, withValue } from '../../lib/schema-form.ts';
import { Checkbox } from '../ui/Checkbox.tsx';
import { Field } from '../ui/Field.tsx';
import { FIELD_ERROR, HINT } from '../ui/text.ts';
import { RootPicker } from './RootPicker.tsx';
import type { WidgetProps } from './SchemaForm.tsx';
import { TokenPalette } from './TokenPalette.tsx';
import { TreePreview } from './TreePreview.tsx';

export interface LayoutEditorProps {
  /** The instance's whole config, as held: keys may be unset (their defaults apply) or of the wrong type. */
  value: Readonly<Record<string, unknown>>;
  /** The whole config again, with the edit applied; keys the editor does not show pass through. */
  onChange(next: Record<string, unknown>): void;
  errors: readonly FieldError[];
  /** The dotted path of `value` in the settings document, e.g. `exporters.0.config`. */
  pathPrefix: string;
  /**
   * The editor's keys the type's schema declares (`layoutSchemaSplit`): only those are shown and
   * emitted, with the choices and defaults their schemas give; the root pickers come with `root`.
   */
  fields: LayoutFields;
}

const PREVIEW_DEBOUNCE_MS = 300;

/** The root pickers, with what the editor adds to their property schemas: the directory widget and help. */
const ROOTS: ReadonlyArray<{ key: string; label: string; schema: Record<string, unknown> }> = [
  { key: 'root', label: 'Root', schema: { type: 'string', widget: 'dir' } },
  { key: 'videos_root', label: 'Videos root', schema: { type: 'string', widget: 'dir', description: 'Optional: videos go here instead' } },
  { key: 'audio_root', label: 'Audio root', schema: { type: 'string', widget: 'dir', description: 'Optional: audio goes here instead' } },
];

interface Preview {
  tree: TreeNode | null;
  paths: string[];
  problem?: string;
}

/** What the editor's parts share: the config, the declared keys, each key's errors and a setter that emits. */
interface PartProps {
  value: Readonly<Record<string, unknown>>;
  fields: LayoutFields;
  /** The Card mirror preset is shown: it copies the card's tree whole, so the options that sort files by kind do not apply. */
  mirrored: boolean;
  errorAt(key: string): string | undefined;
  /** Emits a whole config (a change of more than one key). */
  emit(next: Record<string, unknown>): void;
  set(key: string, next: unknown): void;
}

/**
 * The preview of `body` (a JSON `previewRequest`), asked for 300 ms after it last changed; none
 * while it is undefined (the templates are wrong). Only the latest request's answer is shown; a
 * failed one keeps the last good tree and says why.
 */
function useLayoutPreview(body: string | undefined): Preview {
  const [preview, setPreview] = useState<Preview>({ tree: null, paths: [] });
  const latest = useRef(0);

  async function ask(json: string): Promise<void> {
    const request = ++latest.current;
    try {
      const { tree, paths } = await api<{ paths: string[]; tree: TreeNode }>('/api/layout/preview', {
        method: 'POST',
        json: JSON.parse(json),
      });
      if (request === latest.current) setPreview({ tree, paths });
    } catch (err) {
      if (request === latest.current) setPreview((last) => ({ tree: last.tree, paths: last.paths, problem: previewProblem(err) }));
    }
  }

  useEffect(() => {
    if (body === undefined) return;
    const timer = setTimeout(() => void ask(body), PREVIEW_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [body]);
  return preview;
}

/** A select over `options`; a stored value it does not offer stays shown, so it is not silently replaced. */
function Choice({
  label,
  help,
  error,
  value,
  options,
  onChange,
}: Readonly<{ label: string; help: string; error?: string; value: string; options: readonly string[]; onChange(v: string): void }>): ReactElement {
  return (
    <Field label={label} help={help} error={error}>
      <select className="w-full" value={value} onChange={(e) => onChange(e.target.value)}>
        {!options.includes(value) && <option value={value}>{value}</option>}
        {options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    </Field>
  );
}

/** A folder name with a default: emptied, its key goes (the default applies), and the text stays as typed while focused. */
function FolderName({
  label,
  help,
  error,
  shown,
  onChange,
}: Readonly<{ label: string; help: string; error?: string; shown: string; onChange(v: string | undefined): void }>): ReactElement {
  const draft = useDraftText(shown);
  return (
    <Field label={label} help={help} error={error}>
      <input
        className="w-full"
        value={draft.value}
        onFocus={draft.onFocus}
        onBlur={draft.onBlur}
        onChange={(e) => {
          draft.onType(e.target.value);
          onChange(e.target.value === '' ? undefined : e.target.value);
        }}
      />
    </Field>
  );
}

/** The root pickers, when the type declares `root`; each with its default from the schema. */
function RootPickers({ value, fields, mirrored, errorAt, set, pathPrefix }: Readonly<PartProps & { pathPrefix: string }>): ReactElement | null {
  // The app says under the root why its default import folder is not in Pictures, when it kept it out of OneDrive (D119).
  const importFolderNote = useDesktop()?.importFolderNote ?? undefined;
  if (!Object.hasOwn(fields, 'root')) return null;
  const props = ({ key, label, schema }: (typeof ROOTS)[number]): WidgetProps => {
    const merged = { ...schema, ...fields[key] };
    return {
      value: Object.hasOwn(value, key) ? value[key] : merged['default'],
      onChange: (next) => set(key, next),
      error: errorAt(key),
      schema: merged,
      path: `${pathPrefix}.${key}`,
      label,
    };
  };
  return (
    <div className="space-y-2">
      {ROOTS.filter((root) => Object.hasOwn(fields, root.key) && !(mirrored && MIRRORED_KEYS.includes(root.key))).map((root) => (
        <RootPicker key={root.key} {...props(root)} note={root.key === 'root' ? importFolderNote : undefined} />
      ))}
    </div>
  );
}

/** The split, date and copy options the type declares; each one's default (and a choice's options) come from its schema. */
function LayoutOptions({ value, fields, mirrored, errorAt, emit, set }: Readonly<PartProps>): ReactElement {
  const has = (key: string): boolean => Object.hasOwn(fields, key);
  const ascMhl = flagSetting(value, 'asc_mhl', fields['asc_mhl']);
  const flag = (key: string, label: string, help: string) =>
    has(key) && (
      <Checkbox label={label} help={help} checked={flagSetting(value, key, fields[key])} error={errorAt(key)} onChange={(on) => set(key, on)} />
    );
  const choice = (key: string, label: string, help: string) =>
    has(key) && (
      <Choice
        label={label}
        help={help}
        error={errorAt(key)}
        value={textSetting(value, key, fields[key])}
        options={choicesOf(fields[key])}
        onChange={(v) => set(key, v)}
      />
    );
  return (
    <div className="grid gap-x-3 gap-y-2 sm:grid-cols-2">
      {!mirrored && flag('split_kind', 'Photos, videos and audio in separate folders', 'Adds Photos/, Videos/ or Audio/ after the folder template.')}
      {has('raw_subfolder') && !mirrored && (
        <Field label="RAW subfolder" help="RAW files go into this subfolder; empty keeps them beside the JPEGs" error={errorAt('raw_subfolder')}>
          <input
            className="w-full"
            placeholder="RAW"
            value={textSetting(value, 'raw_subfolder', fields['raw_subfolder'])}
            onChange={(e) => set('raw_subfolder', e.target.value)}
          />
        </Field>
      )}
      {flag('sidecars', 'Copy sidecar files', 'The files that belong to a clip (its .xmp, a voice memo, a camera’s metadata, thumbnail or proxy) go beside it.')}
      {flag(
        'copy_all_files',
        'Copy every file of the card',
        'Also copies the files that are not photos, videos or audio (an index, a playlist, LASTCLIP.TXT) and every sidecar, each to its folder on the card. The Card mirror preset turns it on.',
      )}
      {flag('lowercase_ext', 'Lowercase extensions', 'Writes .arw instead of .ARW.')}
      {choice(
        'date_source',
        'Date source',
        "capture: the EXIF date, else the file's modified time; mtime: the modified time; import: the import's time.",
      )}
      {has('unknown_date_folder') && (
        <FolderName
          label="Unknown date folder"
          help="Where files with no usable date go."
          error={errorAt('unknown_date_folder')}
          shown={textSetting(value, 'unknown_date_folder', fields['unknown_date_folder'])}
          onChange={(v) => set('unknown_date_folder', v)}
        />
      )}
      {choice('collision', 'Collision', 'A different file has the name: suffix saves as name_1, skip leaves it out, overwrite replaces it.')}
      {has('verify') && (
        <Choice
          label="Verify"
          help={
            ascMhl
              ? 'stream: hash while copying; reread: also re-read the copy and compare. ASC MHL manifests need a verified copy, so off is not offered.'
              : 'off: no check; stream: hash while copying; reread: also re-read the copy and compare.'
          }
          error={errorAt('verify')}
          value={verifySetting(value, fields)}
          options={verifyChoices(value, fields)}
          onChange={(v) => set('verify', v)}
        />
      )}
      {flag('write_manifest', 'Write manifest', 'An .aim-manifest.xxh128 in each folder, to check with xxhsum.')}
      {has('asc_mhl') && (
        <Checkbox
          label="ASC MHL manifests"
          help="After each job, an ascmhl folder with one generation of the verified copies (path, size, time, xxh128; for sidecars copied unverified, the destination’s own hash taken when the generation is written), in the card’s own folder under the Card mirror, else in the root. Turns Verify on."
          checked={ascMhl}
          error={errorAt('asc_mhl')}
          onChange={(on) => emit(withAscMhl(value, on, fields))}
        />
      )}
    </div>
  );
}

type Template = 'folder' | 'filename';

/**
 * A folder-like exporter's layout (spec "Destination layout"): the root pickers, a preset, the
 * folder and filename templates with a token palette, the split, date and copy options, and a
 * live tree preview, each only when the type's schema declares it (`fields`). Everything is
 * derived from `value`, the instance's config; every edit emits the whole config, without the
 * editor's keys the type does not declare. Each key's errors show under its own field at
 * `<pathPrefix>.<key>`.
 */
export function LayoutEditor({ value, onChange, errors, pathPrefix, fields }: Readonly<LayoutEditorProps>): ReactElement {
  const problemsId = useId();
  const folderInput = useRef<HTMLInputElement>(null);
  const filenameInput = useRef<HTMLInputElement>(null);
  const inputOf = (which: Template) => (which === 'folder' ? folderInput : filenameInput);
  /** The template input a token goes into: the last one focused; none yet means the end of the folder template. */
  const target = useRef<Template | null>(null);
  /** Where the caret goes once the input holds the text a token insert made. */
  const caret = useRef<{ input: HTMLInputElement; text: string; at: number } | null>(null);

  useLayoutEffect(() => {
    const pending = caret.current;
    if (pending === null || pending.input.value !== pending.text) return;
    caret.current = null;
    pending.input.focus();
    pending.input.setSelectionRange(pending.at, pending.at);
  });

  const folderTemplate = textSetting(value, 'folder_template', fields['folder_template']);
  const preset = presetOf(value['preset'], folderTemplate, fields['preset']);
  const problems = layoutProblems(value, fields);
  const preview = useLayoutPreview(problems.length === 0 ? JSON.stringify(previewRequest(value, fields)) : undefined);

  const errorAt = (key: string): string | undefined => messagesAt(errors, `${pathPrefix}.${key}`);
  const emit = (next: Record<string, unknown>): void => onChange(withoutUndeclared(next, fields));
  const set = (key: string, next: unknown): void => emit(withValue(value, key, next));
  function setTemplate(which: Template, text: string): void {
    if (which === 'folder') emit(withFolderTemplate(value, text, fields));
    else set('filename_template', text);
  }

  function insert(token: string): void {
    const which = target.current ?? 'folder';
    const input = inputOf(which).current;
    if (input === null) return;
    const end = input.value.length;
    const focused = target.current !== null;
    const start = focused ? (input.selectionStart ?? end) : end;
    const next = insertAt(input.value, start, focused ? (input.selectionEnd ?? end) : end, `{${token}}`);
    caret.current = { input, text: next.text, at: next.caret };
    target.current = which;
    setTemplate(which, next.text);
  }

  const templateInput = (which: Template, key: string) => ({
    ref: inputOf(which),
    className: 'w-full font-mono',
    value: textSetting(value, key, fields[key]),
    'aria-describedby': problems.length > 0 ? problemsId : undefined,
    onFocus: () => {
      target.current = which;
    },
  });
  const parts: PartProps = { value, fields, mirrored: isMirror(preset), errorAt, emit, set };
  const { mirrored } = parts;

  return (
    <div className="space-y-3">
      <RootPickers {...parts} pathPrefix={pathPrefix} />
      {/* min-w-0: a fieldset's UA min-inline-size (min-content) would widen the page at phone width. */}
      <fieldset className="min-w-0 space-y-2 rounded-sm border border-zinc-300 p-2 dark:border-zinc-700">
        <legend className="px-1 font-semibold">Folder layout</legend>
        {Object.hasOwn(fields, 'preset') && (
          <Field label="Preset" error={errorAt('preset')}>
            <select className="w-full" value={preset} onChange={(e) => emit(withPreset(value, e.target.value as PresetId, fields))}>
              {PRESET_IDS.map((id) => (
                <option key={id} value={id}>
                  {LAYOUT_PRESETS[id].name}
                </option>
              ))}
            </select>
          </Field>
        )}
        {mirrored && (
          <p className={HINT}>
            The card’s folders are copied whole under one folder per import, so the roots for videos and audio, “Photos, videos and audio in separate folders” and the RAW subfolder do not apply.
          </p>
        )}
        <Field label="Folder template" error={errorAt('folder_template')}>
          <input {...templateInput('folder', 'folder_template')} onChange={(e) => setTemplate('folder', e.target.value)} />
        </Field>
        {Object.hasOwn(fields, 'filename_template') && (
          <Field label="Filename template" error={errorAt('filename_template')}>
            <input {...templateInput('filename', 'filename_template')} onChange={(e) => setTemplate('filename', e.target.value)} />
          </Field>
        )}
        {problems.length > 0 && (
          <ul id={problemsId} className={FIELD_ERROR}>
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        )}
        <TokenPalette onInsert={insert} />
        <LayoutOptions {...parts} />
        <div className="space-y-1 border-t border-zinc-200 pt-2 dark:border-zinc-800">
          <h4 className="font-semibold">Preview</h4>
          {preview.problem && (
            <p role="alert" className={FIELD_ERROR}>
              {preview.problem}
            </p>
          )}
          <TreePreview tree={preview.tree} paths={preview.paths} />
        </div>
      </fieldset>
    </div>
  );
}
