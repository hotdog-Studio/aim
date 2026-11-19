import type { ReactElement } from 'react';
import type { AimEvent, DeviceView, JobView, StateSnapshot } from '@aim/core/events';
import type { NotificationView } from '@aim/core/notifications';
import { installBridge, removeBridge } from '../../cypress/support/desktop-bridge.ts';
import { FakeEventSource, holdStateFetches, installFakeEventSource, streamsOpened } from '../../cypress/support/fake-event-source.ts';
import { emptyState } from '../hooks/applyEvent.ts';
import { EventsProvider } from '../hooks/EventsProvider.tsx';
import { DesktopBridge } from './DesktopBridge.tsx';

const card = (id: string, state: DeviceView['state'] = 'detected'): DeviceView => ({
  id,
  state,
  sourceKind: 'block',
  sourceName: 'Card reader',
  capabilities: { mounts: true, camera: false, cameraFolders: true, removable: true },
  hasRules: false,
});

const job = (id: number, files_done: number, files_total: number): JobView => ({
  id,
  volume_id: 'SONY-1',
  status: 'running',
  phase: 'copying',
  files_done,
  files_total,
  bytes_done: 0,
  bytes_total: 0,
  rate_bps: 0,
  eta_s: null,
  exporters: [],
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

const emit = (frame: AimEvent) => cy.then(() => FakeEventSource.latest().emit(frame));

/** The layout's provider with the bridge component in it, as `app/(app)/layout.tsx` has them. */
function Page({ initialUnread = 0 }: Readonly<{ initialUnread?: number }>): ReactElement {
  return (
    <EventsProvider initialUnread={initialUnread}>
      <p>a page</p>
      <DesktopBridge />
    </EventsProvider>
  );
}

/** Mounts the page and waits until its one stream is open, with the worker's state on it. */
function mountOpen(initialUnread = 0): void {
  cy.mount(<Page initialUnread={initialUnread} />);
  streamsOpened(1).then(() => FakeEventSource.latest().open());
  emit({ type: 'state', state: state({ unread_notifications: initialUnread }) });
}

describe('<DesktopBridge> in the desktop app', () => {
  installFakeEventSource();
  holdStateFetches();

  beforeEach(() => {
    cy.intercept('GET', '/api/state', { body: emptyState });
    installBridge();
  });

  it('renders nothing', () => {
    cy.mount(<Page />);
    cy.contains('p', 'a page').should('be.visible');
    cy.get('[data-cy-root]').children().should('have.length', 1);
  });

  it('passes the unread count once when it mounts, and again whenever it changes', () => {
    mountOpen(2);
    cy.get('@setUnread').should('have.been.calledOnceWith', 2);
    emit({ type: 'notification', notification: entry(1), unread: 3, update: false });
    cy.get('@setUnread').should('have.been.calledWith', 3);
    emit({ type: 'notifications_read', unread: 0 });
    cy.get('@setUnread').should('have.been.calledWith', 0);
    cy.get('@setUnread').its('callCount').should('equal', 3);
  });

  it('passes each new notification once, with its link or the notifications page, and not a delivery\'s update', () => {
    mountOpen();
    emit({ type: 'notification', notification: entry(4), unread: 1, update: false });
    emit({ type: 'notification', notification: entry(5, { href: undefined }), unread: 2, update: false });
    emit({ type: 'notification', notification: entry(4), unread: 2, update: true });
    cy.get('@notify').its('callCount').should('equal', 2);
    cy.get('@notify').should('have.been.calledWith', { id: 4, title: 'Card 4 imported', body: '340 files (6.4 GB) in 4 min 12 s.', href: '/jobs/4' });
    cy.get('@notify').should('have.been.calledWith', Cypress.sinon.match({ id: 5, href: '/notifications' }));
  });

  it('passes a device plugged in, and not the ones that were there when the page opened', () => {
    cy.mount(<Page />);
    streamsOpened(1).then(() => FakeEventSource.latest().open());
    emit({ type: 'state', state: state({ devices: [card('already-there', 'done')] }) });
    emit({ type: 'device', device: card('already-there', 'detected') });
    cy.get('@deviceAttached').should('not.have.been.called');
    // The worker's frames for a card: detected first, and only then what AIM decides.
    emit({ type: 'device', device: card('new-card') });
    cy.get('@deviceAttached').should('not.have.been.called');
    emit({ type: 'device', device: card('new-card', 'waiting') });
    cy.get('@deviceAttached').should('have.been.calledOnce');
    emit({ type: 'device', device: card('new-card', 'importing') });
    cy.get('@deviceAttached').should('have.been.calledOnce');
  });

  it('does not pass a stick that is not a camera card: detected, then not_camera', () => {
    mountOpen();
    emit({ type: 'device', device: card('stick') });
    emit({ type: 'device', device: card('stick', 'not_camera') });
    emit({ type: 'device', device: card('other-stick') });
    emit({ type: 'device', device: card('other-stick', 'error') });
    // A card that is let in after them proves the spec would have seen a call.
    emit({ type: 'device', device: card('real-card', 'waiting') });
    cy.get('@deviceAttached').should('have.been.calledOnce');
  });

  it('passes what AIM is doing, and the empty text when nothing runs, never the same text twice', () => {
    mountOpen();
    cy.get('@setActivity').should('have.been.calledOnceWith', '');
    emit({ type: 'job', job: job(1, 41, 120) });
    cy.get('@setActivity').should('have.been.calledWith', 'Importing 41 of 120');
    emit({ type: 'job', job: { ...job(1, 41, 120), rate_bps: 99 } });
    emit({ type: 'job', job: { ...job(1, 120, 120), status: 'success' } });
    cy.get('@setActivity').its('callCount').should('equal', 3);
    cy.get('@setActivity').should('have.been.calledWith', '');
  });
});

describe('<DesktopBridge> in a browser', () => {
  installFakeEventSource();
  holdStateFetches();

  beforeEach(() => {
    cy.intercept('GET', '/api/state', { body: emptyState });
    removeBridge();
  });

  it('does nothing at all: no bridge is there to call, the stream is the provider\'s alone and no error is raised', () => {
    cy.window().its('aimDesktop').should('not.exist');
    cy.mount(<Page initialUnread={3} />);
    streamsOpened(1).then(() => FakeEventSource.latest().open());
    emit({ type: 'state', state: state({ devices: [card('a')], jobs: [job(1, 1, 2)] }) });
    emit({ type: 'notification', notification: entry(1), unread: 4, update: false });
    emit({ type: 'device', device: card('b') });
    cy.contains('p', 'a page').should('be.visible');
    cy.window().its('aimDesktop').should('not.exist');
    // One stream, the provider's: the component opened none of its own.
    cy.wrap(FakeEventSource).its('instances').should('have.length', 1);
  });
});
