'use client';

import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import type { DeviceView, StateSnapshot } from '@aim/core/events';
import type { AppSettings } from '@aim/core/settings';
import { useEvents } from '../../hooks/useEvents.ts';
import { ApiError, api, errorMessages } from '../../lib/api.ts';
import type { ExporterRef } from '../../lib/types.ts';
import { awaitsRepick } from '../../lib/upload/state.ts';
import type { JobListItem, VolumeListItem } from '../../server/queries.ts';
import { Button } from '../ui/Button.tsx';
import { LINK_BUTTON, WARNING } from '../ui/text.ts';
import { UploadPanel } from '../upload/UploadPanel.tsx';
import type { UploadPanelProps } from '../upload/UploadPanel.tsx';
import { useUpload } from '../upload/UploadProvider.tsx';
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

/** A waiting upload's "Go on without the rest" (R248b): the job goes on with the files that arrived. */
const finishUpload = (jobId: number) => async (): Promise<void> => {
  await api(`/api/uploads/${jobId}/finish`, { method: 'POST' });
};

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
    // Only an upload's job has a browser to stop waiting for.
    onFinishUpload: d.sourceKind === 'upload' && d.jobId !== undefined ? finishUpload(d.jobId) : undefined,
  };
}

/**
 * "Upload as": the upload cards (GET /api/volumes, fstype 'upload'), each by its nickname, else its
 * label. An ignored card takes no upload (R270), so it is not offered.
 */
async function readUploadCards(): Promise<UploadPanelProps['cards']> {
  const volumes = await api<VolumeListItem[]>('/api/volumes');
  return volumes
    .filter((v) => v.fstype === 'upload' && !v.ignored)
    .map((v) => ({ id: v.id, label: v.nickname ?? v.label ?? v.id }));
}

/**
 * The upload panel, reading the upload cards each time it opens, so a card renamed on Cards meanwhile
 * shows its new name. A read that fails says so in the panel until an opening whose read succeeds.
 */
function OpenUploadPanel({ exporters }: Readonly<{ exporters: ExporterRef[] }>): ReactElement {
  const [cards, setCards] = useState<UploadPanelProps['cards']>([]);
  const [unread, setUnread] = useState(false);
  useEffect(() => {
    let live = true;
    readUploadCards().then(
      (read) => {
        if (live) setCards(read);
      },
      // Unread, "Upload as" lists no cards; the engine still uploads as this browser's own card.
      () => {
        if (live) setUnread(true);
      },
    );
    return () => {
      live = false;
    };
  }, []);
  return <UploadPanel cards={cards} exporters={exporters} cardsUnread={unread} />;
}

/**
 * Writes `on` as the one key of the stored document it changes: reads the document with its
 * revision, sends the whole of it back with that revision (masked secrets come back as stored; a
 * missing revision, as an older answer has, saves without one). A 409 means the document moved on
 * between the read and the write (Task 134b): read it again and apply the key once more, once
 * (R737); a second 409 throws "settings changed elsewhere; try again." (R741), any other failure as it is.
 */
async function saveAutoImport(on: boolean, retry = true): Promise<{ ok: true; reloaded?: boolean } | undefined> {
  const { settings, revision } = await api<{ settings: AppSettings; revision?: number }>('/api/settings');
  const doc = { ...settings, general: { ...settings.general, auto_import: on } };
  try {
    return await api<{ ok: true; reloaded?: boolean } | undefined>('/api/settings', {
      method: 'PUT',
      json: typeof revision === 'number' ? { ...doc, revision } : doc,
    });
  } catch (err) {
    if (!(err instanceof ApiError) || err.status !== 409) throw err;
    if (retry) return saveAutoImport(on, false);
    throw new ApiError(409, 'settings changed elsewhere; try again.');
  }
}

/**
 * "Upload photos…" at the head of the device list and, under it when open, the inline upload panel
 * (R243, never a modal). The open flag lives in the app shell's provider (R237), so leaving the page
 * and coming back keeps the panel as it was. A reloaded page that finds its upload waiting opens it,
 * so the resume prompt shows, unless the panel was closed this browser session (D14): then a Close
 * sticks, and one line, "An upload is waiting — Open", reopens it.
 */
function UploadArea({ exporters }: Readonly<{ exporters: ExporterRef[] }>): ReactElement {
  const { state, open, closed, setOpen } = useUpload();
  const waiting = awaitsRepick(state);
  useEffect(() => {
    if (waiting && !closed) setOpen(true);
  }, [waiting, closed, setOpen]);
  return (
    <div className="space-y-2">
      <Button variant="primary" onClick={() => setOpen(true)}>
        Upload photos…
      </Button>
      {waiting && closed && !open && (
        <p className={WARNING}>
          {'An upload is waiting — '}
          <button type="button" className={`underline ${LINK_BUTTON}`} aria-label="Open the waiting upload" onClick={() => setOpen(true)}>
            Open
          </button>
        </p>
      )}
      {open && <OpenUploadPanel exporters={exporters} />}
    </div>
  );
}

/**
 * The live dashboard: status strip, the paused banner, "Upload photos…" with its inline panel, one
 * row per connected volume (or the empty state) and the recent jobs. It needs the app shell's
 * UploadProvider above it.
 */
export function Dashboard({ initial, recent, exporters, autoImport, serviceOk, tz }: Readonly<DashboardProps>): ReactElement {
  const live = useEvents(initial);
  const [auto, setAuto] = useState(autoImport);
  const [autoSaving, setAutoSaving] = useState(false);
  const [autoError, setAutoError] = useState<string>();
  const [autoNotReloaded, setAutoNotReloaded] = useState(false);
  // Until the stream has opened or failed once, trust the server render; from then on, the stream (a stream that fails before it
  // ever opened, or opens and fails in one render, is a service that is down).
  const serviceUp = live.reached ? live.connected : serviceOk;
  // The worker's own `paused`, or no exporter enabled: then auto-import never starts.
  const paused = live.paused || !exporters.some((e) => e.enabled);

  /** Optimistic; the toggle is disabled until the save ends, so a revert always undoes this one. */
  async function toggleAutoImport(on: boolean): Promise<void> {
    setAuto(on);
    setAutoSaving(true);
    setAutoError(undefined);
    setAutoNotReloaded(false);
    try {
      const answer = await saveAutoImport(on);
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
      <UploadArea exporters={exporters} />
      {live.devices.length === 0 ? (
        <p className="text-zinc-600 dark:text-zinc-400">Plug in a camera or card reader, or upload photos.</p>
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
