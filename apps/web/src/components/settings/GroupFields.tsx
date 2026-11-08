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

/** The gap, in seconds, for shots the camera marks as one bracket but does not number (`BRACKET_GAP_S` in the worker's `groups.ts`). */
const BRACKET_GAP_S = 5;

/**
 * What an empty "Largest gap" means, which depends on how the groups form (R578): consecutive shots take the automatic gap
 * unless the type declares one, a bracket takes a short fixed gap, and a folder has no gap at all.
 */
function gapHints(by: (typeof GROUP_BY)[number], declared: number | undefined): { help: string; placeholder: string } {
  if (declared !== undefined) return { help: `Empty is ${declared} seconds.`, placeholder: String(declared) };
  if (by === 'bracket') {
    return { help: `Empty is ${BRACKET_GAP_S} seconds between marked shots the camera does not number.`, placeholder: String(BRACKET_GAP_S) };
  }
  return {
    help:
      'Empty is automatic: 1.5× the run’s median interval, after a 60 s split. Shots more than 60 seconds apart are never one run, ' +
      'so set the gap by hand for a slower pace; a steady burst of ordinary shots still forms a run, so enable the transform only where it is wanted.',
    placeholder: 'auto',
  };
}

/**
 * The group settings of a transform type that takes groups (R538): how its groups form. Every field is optional; an unset
 * one takes the type's default (`defaults`), shown as the placeholder. An empty gap means what `gapHints` says for the way the
 * groups form: for consecutive shots automatic (each run of shots under a minute apart gets 1.5 times its own median interval,
 * which suits a timelapse whose pace the card shows), for a bracket 5 seconds, for a folder no gap is asked.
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
  const hints = gapHints(by, defaults.max_gap_s);
  // A folder group asks for no gap, so the field is hidden; a gap the settings still hold and the server refuses is shown under "Group by".
  const hiddenGapError = by === 'folder' ? messagesAt(errors, `${prefix}.group.max_gap_s`) : undefined;
  const byError = [messagesAt(errors, `${prefix}.group.by`), hiddenGapError].filter((m) => m !== undefined).join(' ') || undefined;
  return (
    <fieldset className="space-y-2 rounded-sm border border-zinc-300 p-2 dark:border-zinc-700">
      <legend className="px-1 font-semibold">Groups</legend>
      <Field label="Group by" error={byError}>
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
          help={hints.help}
          error={messagesAt(errors, `${prefix}.group.max_gap_s`)}
        >
          <input
            type="number"
            min={0.1}
            step="any"
            className="w-full"
            placeholder={hints.placeholder}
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
