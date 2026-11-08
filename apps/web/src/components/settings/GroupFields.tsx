import type { ReactElement } from 'react';
import { GROUP_BY } from '@aim/core/settings';
import type { GroupSettings } from '@aim/core/settings';
import type { ResolvedGroup } from '@aim/core/plugins';
import { useDraftText } from '../../hooks/useDraftText.ts';
import type { FieldError } from '../../lib/api.ts';
import { messagesAt } from '../../lib/schema-form.ts';
import { Checkbox } from '../ui/Checkbox.tsx';
import { Field } from '../ui/Field.tsx';

/** What each way of grouping means, as the select shows it. */
const BY_LABELS: Record<(typeof GROUP_BY)[number], string> = {
  sequence: 'Consecutive shots (a gap of a few seconds at most)',
  bracket: 'Bracketed shots (the camera’s bracketing data)',
  folder: 'One card folder',
};

/** The text of an optional number field: nothing when unset, so the placeholder shows what applies. */
const numberText = (n: number | undefined): string => (n === undefined ? '' : String(n));

/** A positive number from typed text, or undefined for an empty or unreadable one (the field is then unset). */
const numberFrom = (text: string): number | undefined => {
  const n = Number(text);
  return text.trim() === '' || !Number.isFinite(n) ? undefined : n;
};

/**
 * The group settings of a transform type that takes groups (R538): how its groups form. Every field is optional; an unset
 * one takes the type's default (`defaults`), shown as the placeholder, and an empty gap means automatic: each run of shots
 * under a minute apart gets 1.5 times its own median interval, which suits a timelapse whose pace the card shows.
 */
export function GroupFields({
  group,
  defaults,
  prefix,
  errors,
  onPatch,
}: Readonly<{
  group: GroupSettings | undefined;
  defaults: ResolvedGroup;
  prefix: string;
  errors: readonly FieldError[];
  onPatch(patch: GroupSettings): void;
}>): ReactElement {
  const gap = useDraftText(numberText(group?.max_gap_s));
  const files = useDraftText(numberText(group?.min_files));
  const by = group?.by ?? defaults.by;
  return (
    <fieldset className="space-y-2 rounded-sm border border-zinc-300 p-2 dark:border-zinc-700">
      <legend className="px-1 font-semibold">Groups</legend>
      <Field label="Group by" error={messagesAt(errors, `${prefix}.group.by`)}>
        <select className="w-full" value={by} onChange={(e) => onPatch({ by: e.target.value as (typeof GROUP_BY)[number] })}>
          {GROUP_BY.map((kind) => (
            <option key={kind} value={kind}>
              {BY_LABELS[kind]}
            </option>
          ))}
        </select>
      </Field>
      {by !== 'folder' && (
        <Field
          label="Largest gap (seconds)"
          help={
            defaults.max_gap_s === undefined
              ? 'Empty is automatic: each run of shots under a minute apart gets 1.5 times its own median interval. Set the gap for a slower pace.'
              : `Empty is ${defaults.max_gap_s} seconds.`
          }
          error={messagesAt(errors, `${prefix}.group.max_gap_s`)}
        >
          <input
            type="number"
            min={0}
            step="any"
            className="w-full"
            placeholder={defaults.max_gap_s === undefined ? 'auto' : String(defaults.max_gap_s)}
            value={gap.value}
            onFocus={gap.onFocus}
            onBlur={gap.onBlur}
            onChange={(e) => {
              gap.onType(e.target.value);
              onPatch({ max_gap_s: numberFrom(e.target.value) });
            }}
          />
        </Field>
      )}
      <Field label="Fewest files" help="A smaller group is not a group; its files go on as they are." error={messagesAt(errors, `${prefix}.group.min_files`)}>
        <input
          type="number"
          min={2}
          step={1}
          className="w-full"
          placeholder={String(defaults.min_files)}
          value={files.value}
          onFocus={files.onFocus}
          onBlur={files.onBlur}
          onChange={(e) => {
            files.onType(e.target.value);
            onPatch({ min_files: numberFrom(e.target.value) });
          }}
        />
      </Field>
      <Checkbox
        label="Same camera only"
        help="Shots of different cameras never share a group."
        checked={group?.same_camera ?? defaults.same_camera}
        error={messagesAt(errors, `${prefix}.group.same_camera`, false)}
        onChange={(on) => onPatch({ same_camera: on })}
      />
    </fieldset>
  );
}
