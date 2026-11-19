import type { ReactElement } from 'react';
import { useDesktop } from '../../hooks/useDesktop.ts';
import { useDraftText } from '../../hooks/useDraftText.ts';
import { fileKindOf } from '../../lib/desktop.ts';
import { Field } from '../ui/Field.tsx';
import { ChooseField } from './ChooseField.tsx';
import type { WidgetProps } from './SchemaForm.tsx';

/** What the system's file dialog says when it cannot be opened. */
export const FILE_DIALOG_FAILED = 'AIM could not open the file dialog. Type the path instead.';

/** The input of a file field that has no dialog: a plain path, typed. Emptied, its key goes and the default applies. */
function TypedFile({ value, onChange, error, schema, label }: Readonly<WidgetProps>): ReactElement {
  const text = typeof value === 'string' ? value : '';
  const draft = useDraftText(text);
  const description = schema['description'];
  return (
    <Field label={label} help={typeof description === 'string' && description !== '' ? description : undefined} error={error}>
      <input
        className="w-full font-mono"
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

/**
 * A file setting (`widget: 'file'`, with the `extension` the file must have, such as `.cube`). In the desktop app (design 6.5) it is the
 * text input and **Choose…**, which opens the system's file dialog filtered to that kind of file, at the field's value. A browser, and an
 * extension the shell has no dialog for, give a plain text input: the value is typed. The page names only a kind from the shell's fixed
 * list, never a filter of its own.
 */
export function FilePicker(props: Readonly<WidgetProps>): ReactElement {
  const desktop = useDesktop();
  const kind = fileKindOf(props.schema['extension']);
  if (desktop === undefined || kind === undefined) return <TypedFile {...props} />;
  const text = typeof props.value === 'string' ? props.value : '';
  const description = props.schema['description'];
  return (
    <ChooseField
      label={props.label}
      value={text}
      onChange={props.onChange}
      error={props.error}
      help={typeof description === 'string' && description !== '' ? description : undefined}
      choose={() => desktop.pickFile(text === '' ? { kind } : { kind, defaultPath: text })}
      failure={FILE_DIALOG_FAILED}
    />
  );
}
