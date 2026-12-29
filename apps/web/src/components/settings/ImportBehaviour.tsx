import { useRef } from 'react';
import type { ReactElement } from 'react';
import { missingDefaultExtensions } from '@aim/core/settings';
import type { FieldError } from '@aim/core/util';
import { messagesAt } from '../../lib/schema-form.ts';
import type { GeneralFlag, GeneralForm, GeneralNumber } from '../../lib/settings-form.ts';
import { Button } from '../ui/Button.tsx';
import { Checkbox } from '../ui/Checkbox.tsx';
import { Field } from '../ui/Field.tsx';
import { HINT } from '../ui/text.ts';

const FLAGS: ReadonlyArray<{ key: GeneralFlag; label: string; help: string }> = [
  {
    key: 'auto_import',
    label: 'Auto-import',
    help: 'Start a job as soon as a card is detected. No job starts while no exporter is enabled.',
  },
  {
    key: 'require_dcim',
    label: 'Only camera folders',
    help: 'Only treat volumes with a known camera folder as camera cards (DCIM, PRIVATE/M4ROOT, PRIVATE/AVCHD, XDROOT, CONTENTS, a RED .RDM folder or a Blackmagic .braw file), and import only the files in them. Does not apply to drop folders and uploads.',
  },
  { key: 'unmount_when_done', label: 'Unmount when done', help: 'Unmount or eject the card after every exporter finishes.' },
  {
    key: 'ask_on_new_card',
    label: 'Ask on new card',
    help: 'Hold a card AIM has never seen until you import it or set its rules.',
  },
  { key: 'thumbnails', label: 'Thumbnails', help: 'Keep a small preview of every file a job reads, for the job page.' },
];

// The ranges of GeneralSettingsSchema; the schema checks them again on save.
const NUMBERS: ReadonlyArray<{ key: GeneralNumber; label: string; min: number; max: number }> = [
  { key: 'poll_interval_s', label: 'Poll interval (seconds)', min: 1, max: 30 },
  { key: 'max_concurrent_jobs', label: 'Concurrent jobs', min: 1, max: 4 },
  { key: 'thumb_size', label: 'Thumbnail size (px)', min: 64, max: 512 },
  { key: 'drop_settle_s', label: 'Drop folder settle (seconds)', min: 5, max: 3600 },
  { key: 'drop_rescan_s', label: 'Drop folder rescan (seconds)', min: 30, max: 86400 },
  { key: 'upload_resume_window_s', label: 'Upload patience (seconds)', min: 60, max: 86400 },
];

/**
 * Import behaviour (spec "Settings", group 1): the general settings as hand-written fields, each
 * showing the errors at `general.<key>`. Controlled; the Settings page saves it.
 */
export function ImportBehaviour({
  form,
  errors,
  onChange,
}: Readonly<{ form: GeneralForm; errors: readonly FieldError[]; onChange(next: GeneralForm): void }>): ReactElement {
  const set = <K extends keyof GeneralForm>(key: K, value: GeneralForm[K]): void => onChange({ ...form, [key]: value });
  const error = (key: keyof GeneralForm): string | undefined => messagesAt(errors, `general.${key}`, false);
  const extensionsRef = useRef<HTMLInputElement>(null);
  const missing = missingDefaultExtensions(form.extensions);
  // Appended to the field, unsaved until Save; the hint goes with the button, so the focus moves to the field.
  const addMissing = (): void => {
    const kept = form.extensions.split(/[\s,]+/).filter(Boolean);
    set('extensions', [...kept, ...missing].join(','));
    extensionsRef.current?.focus();
  };
  return (
    <div className="space-y-3">
      <div className="grid gap-2 sm:grid-cols-2">
        {FLAGS.map(({ key, label, help }) => (
          <Checkbox key={key} label={label} help={help} error={error(key)} checked={form[key]} onChange={(on) => set(key, on)} />
        ))}
      </div>
      <Field label="Extensions" help="Comma-separated, case-insensitive." error={error('extensions')}>
        <input ref={extensionsRef} className="w-full" value={form.extensions} onChange={(e) => set('extensions', e.target.value)} />
      </Field>
      {missing.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <p className={HINT}>Your list leaves out types AIM now imports by default: {missing.join(', ')}</p>
          <Button size="sm" onClick={addMissing}>
            Add them
          </Button>
        </div>
      )}
      <div className="grid gap-2 sm:grid-cols-3">
        {NUMBERS.map(({ key, label, min, max }) => (
          <Field key={key} label={label} help={`${min}–${max}`} error={error(key)}>
            <input
              type="number"
              className="w-full"
              min={min}
              max={max}
              step={1}
              value={form[key]}
              onChange={(e) => set(key, e.target.value)}
            />
          </Field>
        ))}
      </div>
    </div>
  );
}

/** The settings the page names that this form does not show, by the words a line about them uses. */
const OTHER_LABELS: Readonly<Record<string, string>> = { extensions: 'Extensions', inbox_events: 'Notification events' };

/** What the Settings page calls a general setting, for a line that names the ones a load would change; the key itself when it has no name. */
export function generalLabel(key: string): string {
  return [...FLAGS, ...NUMBERS].find((field) => field.key === key)?.label ?? OTHER_LABELS[key] ?? key;
}
