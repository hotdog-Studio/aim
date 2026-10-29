import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { LAYOUT_PRESETS, PRESET_IDS } from '@aim/core/layout';
import type { PresetId, TreeNode } from '@aim/core/layout';
import { useDraftText } from '../../hooks/useDraftText.ts';
import { api } from '../../lib/api.ts';
import type { FieldError } from '../../lib/api.ts';
import {
  COLLISIONS,
  DATE_SOURCES,
  VERIFY_MODES,
  flagSetting,
  insertAt,
  layoutProblems,
  presetOf,
  previewProblem,
  previewRequest,
  textSetting,
  withFolderTemplate,
  withPreset,
} from '../../lib/layout-editor.ts';
import { messagesAt, withValue } from '../../lib/schema-form.ts';
import { Checkbox } from '../ui/Checkbox.tsx';
import { Field } from '../ui/Field.tsx';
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
  /** Whether to show the `root` and `videos_root` pickers. */
  showRoot: boolean;
}

const PREVIEW_DEBOUNCE_MS = 300;
const ERROR = 'mt-0.5 text-xs text-red-700 dark:text-red-400';

/** The root pickers, with their property schemas (the folder exporter's `root` and `videos_root`). */
const ROOTS: ReadonlyArray<{ key: string; label: string; schema: Record<string, unknown> }> = [
  { key: 'root', label: 'Root', schema: { type: 'string', default: '/import', widget: 'dir' } },
  { key: 'videos_root', label: 'Videos root', schema: { type: 'string', widget: 'dir', description: 'Optional: videos go here instead' } },
];

interface Preview {
  tree: TreeNode | null;
  paths: string[];
  problem?: string;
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

type Template = 'folder' | 'filename';

/**
 * A folder exporter's layout (spec "Destination layout"): the root pickers when asked, a preset,
 * the folder and filename templates with a token palette, the split, date and copy options, and
 * a live tree preview. Everything is derived from `value`, the instance's config; every edit
 * emits the whole config. Each key's errors show under its own field at `<pathPrefix>.<key>`.
 */
export function LayoutEditor({ value, onChange, errors, pathPrefix, showRoot }: Readonly<LayoutEditorProps>): ReactElement {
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

  const folderTemplate = textSetting(value, 'folder_template');
  const preset = presetOf(value['preset'], folderTemplate);
  const problems = layoutProblems(value);
  const preview = useLayoutPreview(problems.length === 0 ? JSON.stringify(previewRequest(value)) : undefined);

  const errorAt = (key: string): string | undefined => messagesAt(errors, `${pathPrefix}.${key}`);
  const set = (key: string, next: unknown): void => onChange(withValue(value, key, next));
  function setTemplate(which: Template, text: string): void {
    if (which === 'folder') onChange(withFolderTemplate(value, text));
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

  const rootProps = ({ key, label, schema }: (typeof ROOTS)[number]): WidgetProps => ({
    value: Object.hasOwn(value, key) ? value[key] : schema['default'],
    onChange: (next) => set(key, next),
    error: errorAt(key),
    schema,
    path: `${pathPrefix}.${key}`,
    label,
  });

  const templateInput = (which: Template, key: string) => ({
    ref: inputOf(which),
    className: 'w-full font-mono',
    value: textSetting(value, key),
    'aria-describedby': problems.length > 0 ? problemsId : undefined,
    onFocus: () => {
      target.current = which;
    },
  });

  return (
    <div className="space-y-3">
      {showRoot && (
        <div className="space-y-2">
          {ROOTS.map((root) => (
            <RootPicker key={root.key} {...rootProps(root)} />
          ))}
        </div>
      )}
      {/* min-w-0: a fieldset's UA min-inline-size (min-content) would widen the page at phone width. */}
      <fieldset className="min-w-0 space-y-2 rounded-sm border border-zinc-300 p-2 dark:border-zinc-700">
        <legend className="px-1 font-semibold">Folder layout</legend>
        <Field label="Preset" error={errorAt('preset')}>
          <select className="w-full" value={preset} onChange={(e) => onChange(withPreset(value, e.target.value as PresetId))}>
            {PRESET_IDS.map((id) => (
              <option key={id} value={id}>
                {LAYOUT_PRESETS[id].name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Folder template" error={errorAt('folder_template')}>
          <input {...templateInput('folder', 'folder_template')} onChange={(e) => setTemplate('folder', e.target.value)} />
        </Field>
        <Field label="Filename template" error={errorAt('filename_template')}>
          <input {...templateInput('filename', 'filename_template')} onChange={(e) => setTemplate('filename', e.target.value)} />
        </Field>
        {problems.length > 0 && (
          <ul id={problemsId} className={ERROR}>
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        )}
        <TokenPalette onInsert={insert} />
        <div className="grid gap-x-3 gap-y-2 sm:grid-cols-2">
          <Checkbox
            label="Videos in a separate tree"
            help="Adds Photos/ or Videos/ after the folder template."
            checked={flagSetting(value, 'split_kind')}
            error={errorAt('split_kind')}
            onChange={(on) => set('split_kind', on)}
          />
          <Field label="RAW subfolder" help="RAW files go into this subfolder; empty keeps them beside the JPEGs" error={errorAt('raw_subfolder')}>
            <input
              className="w-full"
              placeholder="RAW"
              value={textSetting(value, 'raw_subfolder')}
              onChange={(e) => set('raw_subfolder', e.target.value)}
            />
          </Field>
          <Checkbox
            label="Copy sidecar files (.xmp, .wav)"
            help="Those sharing a stem with an imported file go beside it."
            checked={flagSetting(value, 'sidecars')}
            error={errorAt('sidecars')}
            onChange={(on) => set('sidecars', on)}
          />
          <Checkbox
            label="Lowercase extensions"
            help="Writes .arw instead of .ARW."
            checked={flagSetting(value, 'lowercase_ext')}
            error={errorAt('lowercase_ext')}
            onChange={(on) => set('lowercase_ext', on)}
          />
          <Choice
            label="Date source"
            help="capture: the EXIF date, else the file's modified time; mtime: the modified time; import: the import's time."
            error={errorAt('date_source')}
            value={textSetting(value, 'date_source')}
            options={DATE_SOURCES}
            onChange={(v) => set('date_source', v)}
          />
          <FolderName
            label="Unknown date folder"
            help="Where files with no usable date go."
            error={errorAt('unknown_date_folder')}
            shown={textSetting(value, 'unknown_date_folder')}
            onChange={(v) => set('unknown_date_folder', v)}
          />
          <Choice
            label="Collision"
            help="A different file has the name: suffix saves as name_1, skip leaves it out, overwrite replaces it."
            error={errorAt('collision')}
            value={textSetting(value, 'collision')}
            options={COLLISIONS}
            onChange={(v) => set('collision', v)}
          />
          <Choice
            label="Verify"
            help="off: no check; stream: hash while copying; reread: also re-read the copy and compare."
            error={errorAt('verify')}
            value={textSetting(value, 'verify')}
            options={VERIFY_MODES}
            onChange={(v) => set('verify', v)}
          />
          <Checkbox
            label="Write manifest"
            help="An .aim-manifest.xxh128 in each folder, to check with xxhsum."
            checked={flagSetting(value, 'write_manifest')}
            error={errorAt('write_manifest')}
            onChange={(on) => set('write_manifest', on)}
          />
        </div>
        <div className="space-y-1 border-t border-zinc-200 pt-2 dark:border-zinc-800">
          <h4 className="font-semibold">Preview</h4>
          {preview.problem && (
            <p role="alert" className={ERROR}>
              {preview.problem}
            </p>
          )}
          <TreePreview tree={preview.tree} paths={preview.paths} />
        </div>
      </fieldset>
    </div>
  );
}
