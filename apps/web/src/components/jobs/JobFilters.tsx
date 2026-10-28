import type { ReactElement } from 'react';
import { JOB_STATUSES } from '@aim/core/events';
import type { JobsQuery } from '@aim/core/events';
import type { ExporterRef } from '../../lib/types.ts';
import type { VolumeListItem } from '../../server/queries.ts';
import { Button } from '../ui/Button.tsx';
import { Field } from '../ui/Field.tsx';
import { Link } from '../ui/Link.ts';

interface Option {
  value: string;
  label: string;
}

/**
 * A select whose first option, "Any", sends ''. A value the options no longer hold (a card or
 * exporter since removed, from an old link) is kept as an extra option, so the select shows
 * the filter that is in force and Apply does not drop it silently.
 */
function Choice({ name, value, options }: Readonly<{ name: string; value: string | undefined; options: Option[] }>): ReactElement {
  const missing = value !== undefined && !options.some((o) => o.value === value);
  return (
    <select name={name} defaultValue={value ?? ''}>
      <option value="">Any</option>
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
      {missing && <option value={value}>{value}</option>}
    </select>
  );
}

/**
 * The catalogue's filters: a plain GET form to /jobs, so it needs no client code. Fields left
 * at "Any" or empty are sent as '' and the page ignores them; Apply starts again at page 1.
 */
export function JobFilters({
  query,
  volumes,
  exporters,
}: Readonly<{
  query: JobsQuery;
  volumes: Array<Pick<VolumeListItem, 'id' | 'nickname' | 'label'>>;
  exporters: ExporterRef[];
}>): ReactElement {
  return (
    <form method="get" action="/jobs" className="mb-3 flex flex-wrap items-end gap-2">
      <Field label="Status">
        <Choice name="status" value={query.status} options={JOB_STATUSES.map((s) => ({ value: s, label: s }))} />
      </Field>
      <Field label="Card">
        <Choice
          name="volume"
          value={query.volume}
          options={volumes.map((v) => ({ value: v.id, label: v.nickname ?? v.label ?? v.id }))}
        />
      </Field>
      <Field label="Exporter">
        <Choice name="exporter" value={query.exporter} options={exporters.map((e) => ({ value: e.id, label: e.name }))} />
      </Field>
      <Field label="From">
        <input type="date" name="from" defaultValue={query.from} />
      </Field>
      <Field label="To">
        <input type="date" name="to" defaultValue={query.to} />
      </Field>
      <Field label="Filename">
        <input type="text" name="q" defaultValue={query.q} placeholder="Filename contains…" />
      </Field>
      <div className="flex items-center gap-2 pb-1">
        <Button type="submit" variant="primary">
          Apply
        </Button>
        <Link href="/jobs">Reset</Link>
      </div>
    </form>
  );
}
