import { describe, expect, it, vi } from 'vitest';
import type { AimEvent, DeviceState, DeviceView, JobView, StateSnapshot } from '@aim/core/events';
import type { NotificationView } from '@aim/core/notifications';
import type { SourceCapabilities } from '@aim/core/plugins';
import { applyEvent, emptyState } from '../hooks/applyEvent.ts';
import type { StreamSignal } from '../hooks/event-hub.ts';
import { activityOf, appPath, attachable, connectDesktop, noticeOf, startDesktopFeed } from './desktop-feed.ts';
import type { AimDesktop } from './desktop.ts';

const CARD: SourceCapabilities = { mounts: true, camera: false, cameraFolders: true, removable: true };
const NOTHING: SourceCapabilities = { mounts: false, camera: false, cameraFolders: false, removable: false };

const device = (id: string, state: DeviceState = 'detected', capabilities: SourceCapabilities = CARD): DeviceView => ({
  id,
  state,
  sourceKind: 'block',
  sourceName: 'Card reader',
  capabilities,
  hasRules: false,
});

const job = (id: number, over: Partial<JobView> = {}): JobView => ({
  id,
  volume_id: 'SONY-1',
  status: 'running',
  phase: 'copying',
  files_done: 0,
  files_total: 0,
  bytes_done: 0,
  bytes_total: 0,
  rate_bps: 0,
  eta_s: null,
  exporters: [],
  ...over,
});

const entry = (id: number, over: Partial<NotificationView> = {}): NotificationView => ({
  id,
  ts: '2026-11-19T10:00:00.000Z',
  event: 'job.finished',
  level: 'info',
  title: `Card ${id} imported`,
  body: '340 files (6.4 GB) in 4 min 12 s.',
  href: `/jobs/${id}`,
  read: false,
  deliveries: [],
  ...over,
});

const state = (over: Partial<StateSnapshot> = {}): StateSnapshot => ({ ...emptyState, ...over });

/** The tab's hub as the feed reads it: its unread count, its live snapshot (once the worker's state is there) and its signals. */
function fakeHub(initialUnread = 0) {
  const listeners = new Set<(signal: StreamSignal) => void>();
  const hub = { unread: initialUnread, snapshot: undefined as StateSnapshot | undefined };
  const unsubscribed = vi.fn();
  const source = {
    get unread() {
      return hub.unread;
    },
    peek: () => ({ snapshot: hub.snapshot }),
    subscribe: (listener: (signal: StreamSignal) => void) => {
      listeners.add(listener);
      return () => {
        unsubscribed();
        listeners.delete(listener);
      };
    },
  };
  const emit = (signal: StreamSignal): void => {
    for (const listener of listeners) listener(signal);
  };
  return {
    source,
    unsubscribed,
    listening: () => listeners.size,
    /** A frame, folded into the hub's snapshot before it is announced, as the real hub does. */
    frame: (event: AimEvent): void => {
      if (event.type === 'state') hub.snapshot = event.state;
      else if (hub.snapshot) hub.snapshot = applyEvent(hub.snapshot, event);
      if (event.type === 'notification' || event.type === 'notifications_read') hub.unread = event.unread;
      emit({ type: 'frame', event });
    },
    /** The stream dropped and came back. */
    reconnect: (): void => {
      hub.snapshot = undefined;
      emit({ type: 'closed' });
      emit({ type: 'open', reconnect: true });
    },
    /** What an open's `/api/state` answer is: applied, or not. */
    answer: (snapshot: StateSnapshot, applied = true): void => {
      if (applied) hub.snapshot = snapshot;
      emit({ type: 'snapshot', snapshot, applied });
    },
    setUnread: (count: number): void => {
      hub.unread = count;
    },
    seed: (snapshot: StateSnapshot): void => {
      hub.snapshot = snapshot;
    },
  };
}

function fakeBridge() {
  const bridge = { notify: vi.fn(), setUnread: vi.fn(), deviceAttached: vi.fn(), setActivity: vi.fn() };
  return { bridge, asBridge: bridge as unknown as AimDesktop };
}

function started(initialUnread = 0, seed?: StateSnapshot) {
  const hub = fakeHub(initialUnread);
  if (seed) hub.seed(seed);
  const b = fakeBridge();
  const stop = startDesktopFeed(hub.source, b.asBridge);
  return { hub, ...b, stop };
}

describe('the unread count', () => {
  it('is passed once when the feed starts, zero included, and then whenever it changes', () => {
    const { hub, bridge } = started(0);
    expect(bridge.setUnread).toHaveBeenCalledExactlyOnceWith(0);
    hub.frame({ type: 'notification', notification: entry(1), unread: 1, update: false });
    expect(bridge.setUnread).toHaveBeenLastCalledWith(1);
    hub.frame({ type: 'notifications_read', unread: 0 });
    expect(bridge.setUnread.mock.calls).toEqual([[0], [1], [0]]);
  });

  it('starts from the server\'s count (the layout\'s first value)', () => {
    const { bridge } = started(4);
    expect(bridge.setUnread).toHaveBeenCalledExactlyOnceWith(4);
  });

  it('is not passed again while it does not change (any other frame, a ping, an update of an entry)', () => {
    const { hub, bridge } = started(2);
    hub.frame({ type: 'ping' });
    hub.frame({ type: 'device', device: device('a') });
    hub.frame({ type: 'notification', notification: entry(3), unread: 2, update: true });
    expect(bridge.setUnread).toHaveBeenCalledTimes(1);
  });

  it('follows the count of a state frame and of an answer of /api/state', () => {
    const { hub, bridge } = started(0);
    hub.setUnread(5);
    hub.frame({ type: 'state', state: state({ unread_notifications: 5 }) });
    expect(bridge.setUnread).toHaveBeenLastCalledWith(5);
  });
});

describe('a new notification', () => {
  it('is passed once with its id, title, body and link', () => {
    const { hub, bridge } = started();
    hub.frame({ type: 'notification', notification: entry(7), unread: 1, update: false });
    expect(bridge.notify).toHaveBeenCalledExactlyOnceWith({ id: 7, title: 'Card 7 imported', body: '340 files (6.4 GB) in 4 min 12 s.', href: '/jobs/7' });
  });

  it('is passed with the notifications page as its link when the entry has none', () => {
    const { hub, bridge } = started();
    hub.frame({ type: 'notification', notification: entry(8, { href: undefined }), unread: 1, update: false });
    expect(bridge.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 8, href: '/notifications' }));
  });

  it('is not passed when it is only a delivery\'s update of an entry the page had (update: true)', () => {
    const { hub, bridge } = started();
    hub.frame({ type: 'notification', notification: entry(9), unread: 1, update: true });
    expect(bridge.notify).not.toHaveBeenCalled();
  });

  it('is passed once per id, even when the same frame comes twice', () => {
    const { hub, bridge } = started();
    const frame: AimEvent = { type: 'notification', notification: entry(11), unread: 1, update: false };
    hub.frame(frame);
    hub.frame(frame);
    expect(bridge.notify).toHaveBeenCalledTimes(1);
  });

  it('does not depend on the page: any frame is passed, whichever page is open (the shell decides whether to show it)', () => {
    const { hub, bridge } = started();
    for (const id of [1, 2, 3]) hub.frame({ type: 'notification', notification: entry(id), unread: id, update: false });
    expect(bridge.notify).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['another host', '//host/x'],
    ['a backslash host', String.raw`/\host`],
    ['an address', 'https://host/'],
    ['a script', 'javascript:alert(1)'],
    ['a control character', '/jobs/\u0007'],
    ['no leading slash', 'jobs/7'],
    ['an empty path', ''],
    ['more than the shell takes', `/${'a'.repeat(500)}`],
  ])('is passed with the notifications page as its link when its own link is %s', (_name, href) => {
    const { hub, bridge } = started();
    hub.frame({ type: 'notification', notification: entry(12, { href }), unread: 1, update: false });
    expect(bridge.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ href: '/notifications' }));
  });

  it('is cut to what the shell takes, so a long message is shown short instead of lost', () => {
    const { hub, bridge } = started();
    hub.frame({ type: 'notification', notification: entry(13, { title: 'T'.repeat(500), body: '📷'.repeat(3000) }), unread: 1, update: false });
    const passed = bridge.notify.mock.calls[0]?.[0] as { title: string; body: string };
    expect([...passed.title]).toHaveLength(200);
    expect(passed.title.endsWith('…')).toBe(true);
    expect([...passed.body]).toHaveLength(1000);
  });

  it('gets a title when the entry has none, since the system shows none without one', () => {
    const { hub, bridge } = started();
    hub.frame({ type: 'notification', notification: entry(14, { title: '   ' }), unread: 1, update: false });
    expect(bridge.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: 'AIM' }));
  });
});

describe('noticeOf and appPath', () => {
  it('keep a link of the app and the text the entry has', () => {
    expect(noticeOf(entry(1, { href: '/cards' }))).toEqual({ id: 1, title: 'Card 1 imported', body: '340 files (6.4 GB) in 4 min 12 s.', href: '/cards' });
    expect(appPath('/settings#other-devices')).toBe('/settings#other-devices');
    expect(appPath('/jobs?status=failed')).toBe('/jobs?status=failed');
  });
});

describe('a device being attached', () => {
  const cards = (...ids: string[]): StateSnapshot => state({ devices: ids.map((id) => device(id, 'done')) });

  it('is not one when the device was in the state the page first received (the stream\'s first state frame)', () => {
    const { hub, bridge } = started();
    hub.frame({ type: 'state', state: cards('a', 'b') });
    hub.frame({ type: 'device', device: device('a', 'importing') });
    hub.frame({ type: 'device', device: device('b', 'done') });
    expect(bridge.deviceAttached).not.toHaveBeenCalled();
  });

  it('is not one when the device was in the state the page already had when it started', () => {
    const { hub, bridge } = started(0, cards('a'));
    hub.frame({ type: 'device', device: device('a', 'detected') });
    expect(bridge.deviceAttached).not.toHaveBeenCalled();
  });

  it('is not one when it was in the first answer of /api/state', () => {
    const { hub, bridge } = started();
    hub.answer(cards('a'));
    hub.frame({ type: 'device', device: device('a', 'waiting') });
    expect(bridge.deviceAttached).not.toHaveBeenCalled();
  });

  it('is not counted before the page knows what was there: a device frame ahead of the first state is not an attachment', () => {
    const { hub, bridge } = started();
    hub.frame({ type: 'device', device: device('a') });
    expect(bridge.deviceAttached).not.toHaveBeenCalled();
  });

  it.each([
    ['detected', true],
    ['waiting', true],
    ['importing', true],
    ['done', true],
    ['error', true],
    ['not_camera', false],
    ['ignored', false],
    ['ejected', false],
  ] as const)('a new device that is %s counts: %s', (deviceState, counts) => {
    const { hub, bridge } = started();
    hub.frame({ type: 'state', state: state() });
    hub.frame({ type: 'device', device: device('new', deviceState) });
    expect(bridge.deviceAttached).toHaveBeenCalledTimes(counts ? 1 : 0);
  });

  it('is told once for a device, however its state changes after (waiting, importing, done)', () => {
    const { hub, bridge } = started();
    hub.frame({ type: 'state', state: state() });
    for (const s of ['detected', 'waiting', 'importing', 'done'] as const) hub.frame({ type: 'device', device: device('a', s) });
    expect(bridge.deviceAttached).toHaveBeenCalledTimes(1);
  });

  it('is not told for a device that was first seen as not a camera card, and then goes on being so', () => {
    const { hub, bridge } = started();
    hub.frame({ type: 'state', state: state() });
    hub.frame({ type: 'device', device: device('stick', 'not_camera') });
    hub.frame({ type: 'device', device: device('stick', 'not_camera') });
    expect(bridge.deviceAttached).not.toHaveBeenCalled();
  });

  it('is not told for a source that has nothing to plug in: a drop folder, an upload, a network source', () => {
    const { hub, bridge } = started();
    hub.frame({ type: 'state', state: state() });
    for (const [id, kind] of [['drop', 'drop'], ['up', 'upload'], ['nas', 'rclone']] as const) {
      hub.frame({ type: 'device', device: { ...device(id, 'detected', NOTHING), sourceKind: kind } });
    }
    expect(bridge.deviceAttached).not.toHaveBeenCalled();
  });

  it('is told for what the source\'s capabilities declare, never by its kind: a card reader, a camera and a Windows volume', () => {
    const { hub, bridge } = started();
    hub.frame({ type: 'state', state: state() });
    hub.frame({ type: 'device', device: { ...device('reader'), sourceKind: 'block' } });
    hub.frame({ type: 'device', device: { ...device('camera', 'detected', { mounts: false, camera: true, cameraFolders: true, removable: true }), sourceKind: 'ptp' } });
    hub.frame({ type: 'device', device: { ...device('volume', 'detected', { mounts: false, camera: false, cameraFolders: true, removable: true }), sourceKind: 'volumes' } });
    expect(bridge.deviceAttached).toHaveBeenCalledTimes(3);
    // The same kind with other capabilities is another thing.
    hub.frame({ type: 'device', device: { ...device('imposter', 'detected', NOTHING), sourceKind: 'block' } });
    expect(bridge.deviceAttached).toHaveBeenCalledTimes(3);
  });

  it('is not one after the stream reconnects: a device that is there again, or one that came while it was down', () => {
    const { hub, bridge } = started();
    hub.frame({ type: 'state', state: cards('a') });
    hub.reconnect();
    hub.frame({ type: 'state', state: cards('a', 'plugged-while-down') });
    hub.frame({ type: 'device', device: device('a', 'importing') });
    hub.frame({ type: 'device', device: device('plugged-while-down', 'importing') });
    expect(bridge.deviceAttached).not.toHaveBeenCalled();
  });

  it('is not one after a reconnect that was answered by /api/state (no state frame came first)', () => {
    const { hub, bridge } = started();
    hub.frame({ type: 'state', state: cards('a') });
    hub.reconnect();
    hub.answer(cards('a', 'b'));
    hub.frame({ type: 'device', device: device('b', 'detected') });
    expect(bridge.deviceAttached).not.toHaveBeenCalled();
  });

  it('is not changed by an answer of /api/state that was not used', () => {
    const { hub, bridge } = started();
    hub.frame({ type: 'state', state: cards('a') });
    hub.answer(cards('a', 'b'), false);
    hub.frame({ type: 'device', device: device('b', 'detected') });
    expect(bridge.deviceAttached).toHaveBeenCalledTimes(1);
  });

  it('is one when a device that was removed comes back', () => {
    const { hub, bridge } = started();
    hub.frame({ type: 'state', state: cards('a') });
    hub.frame({ type: 'device_removed', id: 'a' });
    expect(bridge.deviceAttached).not.toHaveBeenCalled();
    hub.frame({ type: 'device', device: device('a', 'detected') });
    expect(bridge.deviceAttached).toHaveBeenCalledTimes(1);
    hub.frame({ type: 'device_removed', id: 'a' });
    hub.frame({ type: 'device', device: device('a', 'detected') });
    expect(bridge.deviceAttached).toHaveBeenCalledTimes(2);
  });

  it('is one when a card whose row stayed as ejected is plugged in again (its row is listed again)', () => {
    const { hub, bridge } = started();
    hub.frame({ type: 'state', state: state({ devices: [device('a', 'ejected')] }) });
    hub.frame({ type: 'device', device: device('a', 'detected') });
    expect(bridge.deviceAttached).toHaveBeenCalledTimes(1);
    hub.frame({ type: 'device', device: device('a', 'waiting') });
    expect(bridge.deviceAttached).toHaveBeenCalledTimes(1);
  });

  it('is not one when a card is ejected after its import (importing, done, ejected)', () => {
    const { hub, bridge } = started();
    hub.frame({ type: 'state', state: cards('a') });
    hub.frame({ type: 'device', device: device('a', 'ejected') });
    expect(bridge.deviceAttached).not.toHaveBeenCalled();
  });

  it('names the states that count, and the ones that never do', () => {
    expect(attachable(device('x', 'detected'))).toBe(true);
    expect(attachable(device('x', 'not_camera'))).toBe(false);
    expect(attachable(device('x', 'ejected'))).toBe(false);
    expect(attachable(device('x', 'ignored'))).toBe(false);
    expect(attachable(device('x', 'detected', NOTHING))).toBe(false);
  });
});

describe('the activity text', () => {
  it('is one running job\'s progress, "Importing <done> of <total>"', () => {
    expect(activityOf([job(1, { files_done: 41, files_total: 120 })])).toBe('Importing 41 of 120');
  });

  it('is "Importing…" for one running job whose total is not known yet', () => {
    expect(activityOf([job(1, { files_total: 0 })])).toBe('Importing…');
  });

  it('is "<n> imports running" for several', () => {
    expect(activityOf([job(1, { files_total: 5 }), job(2, { files_total: 9 })])).toBe('2 imports running');
    expect(activityOf([job(1), job(2), job(3)])).toBe('3 imports running');
  });

  it('is the empty text, which means no job is running, for none, for queued jobs only and for a paused queue', () => {
    expect(activityOf([])).toBe('');
    expect(activityOf([job(1, { status: 'queued' }), job(2, { status: 'queued' })])).toBe('');
    expect(activityOf([job(1, { status: 'success' })])).toBe('');
  });

  it('counts only the running jobs: a queued one beside one that runs is not an import running', () => {
    expect(activityOf([job(1, { files_done: 2, files_total: 4 }), job(2, { status: 'queued' })])).toBe('Importing 2 of 4');
  });
});

describe('what the feed passes as activity', () => {
  it('passes the text each time it changes and never the same text twice in a row', () => {
    const { hub, bridge } = started();
    hub.frame({ type: 'state', state: state() });
    hub.frame({ type: 'job', job: job(1, { files_done: 1, files_total: 10 }) });
    hub.frame({ type: 'job', job: job(1, { files_done: 1, files_total: 10, bytes_done: 5 }) });
    hub.frame({ type: 'job', job: job(1, { files_done: 2, files_total: 10 }) });
    hub.frame({ type: 'job', job: job(2, { files_total: 0 }) });
    hub.frame({ type: 'job', job: job(1, { status: 'success' }) });
    hub.frame({ type: 'job', job: job(2, { status: 'success' }) });
    expect(bridge.setActivity.mock.calls.map(([text]) => text)).toEqual(['', 'Importing 1 of 10', 'Importing 2 of 10', '2 imports running', 'Importing…', '']);
  });

  it('passes the empty text first when the worker\'s state says nothing runs, so a text the shell kept from an earlier page is cleared', () => {
    const { hub, bridge } = started();
    hub.frame({ type: 'state', state: state({ jobs: [], queue: [4] }) });
    expect(bridge.setActivity).toHaveBeenCalledExactlyOnceWith('');
  });

  it('passes the text of a state the hub already had when the feed started', () => {
    const { bridge } = started(0, state({ jobs: [job(1, { files_done: 3, files_total: 9 })] }));
    expect(bridge.setActivity).toHaveBeenCalledExactlyOnceWith('Importing 3 of 9');
  });

  it('passes nothing before the worker\'s state is known, and nothing while the stream is down: it does not say "nothing runs" when it does not know', () => {
    const { hub, bridge } = started();
    expect(bridge.setActivity).not.toHaveBeenCalled();
    hub.frame({ type: 'state', state: state({ jobs: [job(1, { files_done: 3, files_total: 9 })] }) });
    hub.reconnect();
    expect(bridge.setActivity.mock.calls.map(([text]) => text)).toEqual(['Importing 3 of 9']);
  });

  it('follows an answer of /api/state that was used', () => {
    const { hub, bridge } = started();
    hub.answer(state({ jobs: [job(1, { files_done: 1, files_total: 2 })] }));
    expect(bridge.setActivity).toHaveBeenCalledExactlyOnceWith('Importing 1 of 2');
  });
});

describe('the feed as a whole', () => {
  it('listens to the hub once, and stops listening when it is stopped', () => {
    const { hub, stop, bridge } = started();
    expect(hub.listening()).toBe(1);
    stop();
    expect(hub.unsubscribed).toHaveBeenCalledTimes(1);
    expect(hub.listening()).toBe(0);
    const before = bridge.setUnread.mock.calls.length;
    hub.frame({ type: 'notifications_read', unread: 9 });
    expect(bridge.setUnread).toHaveBeenCalledTimes(before);
  });

  it('never throws into the page when the bridge does, and goes on with the next call', () => {
    const hub = fakeHub();
    const { bridge, asBridge } = fakeBridge();
    for (const call of Object.values(bridge)) {
      call.mockImplementation(() => {
        throw new Error('the bridge is gone');
      });
    }
    expect(() => startDesktopFeed(hub.source, asBridge)).not.toThrow();
    expect(() => {
      hub.frame({ type: 'state', state: state() });
      hub.frame({ type: 'notification', notification: entry(1), unread: 1, update: false });
      hub.frame({ type: 'device', device: device('a') });
      hub.frame({ type: 'job', job: job(1, { files_done: 1, files_total: 2 }) });
    }).not.toThrow();
    expect(bridge.notify).toHaveBeenCalledTimes(1);
    expect(bridge.deviceAttached).toHaveBeenCalledTimes(1);
    expect(bridge.setActivity.mock.calls.length).toBeGreaterThan(1);
  });
});

describe('connectDesktop (what the page does about the app)', () => {
  it('does nothing at all without a bridge: it does not subscribe, read the hub or call anything (a browser)', () => {
    const subscribe = vi.fn();
    const peek = vi.fn();
    const read = vi.fn(() => 0);
    const source = {
      get unread() {
        return read();
      },
      peek,
      subscribe,
    };
    expect(connectDesktop(source, undefined)).toBeUndefined();
    expect(subscribe).not.toHaveBeenCalled();
    expect(peek).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it('does nothing without the hub (a page outside the layout\'s provider), and does not call the bridge', () => {
    const { bridge, asBridge } = fakeBridge();
    expect(connectDesktop(undefined, asBridge)).toBeUndefined();
    for (const call of Object.values(bridge)) expect(call).not.toHaveBeenCalled();
  });

  it('starts the feed with both, and what it returns stops it', () => {
    const hub = fakeHub(1);
    const { bridge, asBridge } = fakeBridge();
    const stop = connectDesktop(hub.source, asBridge);
    expect(bridge.setUnread).toHaveBeenCalledExactlyOnceWith(1);
    expect(hub.listening()).toBe(1);
    stop?.();
    expect(hub.listening()).toBe(0);
  });
});
