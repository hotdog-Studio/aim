'use client';

import { useState } from 'react';
import type { ReactElement } from 'react';
import type { DeviceView, StateSnapshot } from '@aim/core/events';
import type { AppSettings } from '@aim/core/settings';
import { useEvents } from '../../hooks/useEvents.ts';
import { api, errorMessages } from '../../lib/api.ts';
import type { ExporterRef } from '../../lib/types.ts';
import type { JobListItem } from '../../server/queries.ts';
import { WARNING } from '../ui/text.ts';
import { DeviceCard } from './DeviceCard.tsx';
import { PausedBanner } from './PausedBanner.tsx';
import { RecentJobs } from './RecentJobs.tsx';
import { StatusStrip } from './StatusStrip.tsx';

export interface DashboardProps {
  initial: StateSnapshot;
  recent: JobListItem[];
  exporters: ExporterRef[];
  autoImport: boolean;
  /** Whether the worker answered when the page was rendered. */
  serviceOk: boolean;
  /** The container's time zone, for timestamps (R78). */
  tz: string;
}

const devicePath = (d: DeviceView, action: string): string => `/api/devices/${encodeURIComponent(d.id)}/${action}`;

/**
 * Each row with a unique React key: the device id, suffixed for a second card with the same id
 * (the worker lists it too, held with a warning).
 */
function keyed(devices: DeviceView[]): Array<{ key: string; device: DeviceView }> {
  const seen = new Map<string, number>();
  return devices.map((device) => {
    const n = seen.get(device.id) ?? 0;
    seen.set(device.id, n + 1);
    return { key: n === 0 ? device.id : `${device.id}#${n}`, device };
  });
}

/** The device rows' commands. Each resolves once the worker has accepted it; the row then follows the live state. */
function commandsFor(d: DeviceView) {
  return {
    onImport: async (exporters?: string[]) => {
      await api(devicePath(d, 'import'), { method: 'POST', json: exporters ? { exporters } : {} });
    },
    onUnmount: async () => {
      await api(devicePath(d, 'unmount'), { method: 'POST' });
    },
    onIgnore: async () => {
      await api(`/api/volumes/${encodeURIComponent(d.id)}`, { method: 'PATCH', json: { ignored: true } });
    },
    onCancel: async () => {
      if (d.jobId !== undefined) await api(`/api/jobs/${d.jobId}/cancel`, { method: 'POST' });
    },
  };
}

/**
 * The live dashboard: status strip, the paused banner, one row per connected volume (or the
 * empty state) and the recent jobs.
 */
export function Dashboard({ initial, recent, exporters, autoImport, serviceOk, tz }: Readonly<DashboardProps>): ReactElement {
  const live = useEvents(initial);
  const [auto, setAuto] = useState(autoImport);
  const [autoSaving, setAutoSaving] = useState(false);
  const [autoError, setAutoError] = useState<string>();
  const [autoNotReloaded, setAutoNotReloaded] = useState(false);
  // Until the stream first opens, trust the server render; from then on, the stream.
  const [streamSeen, setStreamSeen] = useState(false);
  if (live.connected && !streamSeen) setStreamSeen(true);
  const serviceUp = streamSeen ? live.connected : serviceOk;
  // The worker's own `paused`, or no exporter enabled: then auto-import never starts.
  const paused = live.paused || !exporters.some((e) => e.enabled);

  /** Optimistic; the toggle is disabled until the save ends, so a revert always undoes this one. */
  async function toggleAutoImport(on: boolean): Promise<void> {
    setAuto(on);
    setAutoSaving(true);
    setAutoError(undefined);
    setAutoNotReloaded(false);
    try {
      // PUT takes the whole document (missing fields fall back to defaults); masked secrets come back as stored.
      const { settings } = await api<{ settings: AppSettings }>('/api/settings');
      const answer = await api<{ ok: true; reloaded?: boolean } | undefined>('/api/settings', {
        method: 'PUT',
        json: { ...settings, general: { ...settings.general, auto_import: on } },
      });
      // Written, but the worker was down for the reload (R85).
      setAutoNotReloaded(answer?.reloaded === false);
    } catch (err) {
      setAuto(!on);
      setAutoError([...new Set(errorMessages(err))].join(' '));
    } finally {
      setAutoSaving(false);
    }
  }

  return (
    <div className="space-y-4">
      <div>
        <StatusStrip
          health={live.health}
          autoImport={auto}
          autoImportSaving={autoSaving}
          serviceOk={serviceUp}
          onToggleAutoImport={(on) => void toggleAutoImport(on)}
        />
        {autoError && (
          <p role="alert" className="mt-1 text-red-700 dark:text-red-400">
            {`Auto-import not saved: ${autoError}`}
          </p>
        )}
        {autoNotReloaded && (
          <output className={`mt-1 block ${WARNING}`}>Saved, but the worker did not reload; it picks the change up at its next start.</output>
        )}
      </div>
      {paused && <PausedBanner />}
      {live.devices.length === 0 ? (
        <p className="text-zinc-600 dark:text-zinc-400">Plug in a camera or card reader.</p>
      ) : (
        <ul className="space-y-2">
          {keyed(live.devices).map(({ key, device }) => (
            <DeviceCard
              key={key}
              device={device}
              job={live.jobs.find((j) => j.id === device.jobId)}
              exporters={exporters}
              {...commandsFor(device)}
            />
          ))}
        </ul>
      )}
      <RecentJobs jobs={recent} tz={tz} />
    </div>
  );
}
