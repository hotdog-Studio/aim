import { useState } from 'react';
import type { ReactElement } from 'react';
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime.js';
import type { AimEvent } from '@aim/core/events';
import {
  FakeEventSource,
  holdStateFetches,
  installFakeEventSource,
  streamsOpened,
} from '../../cypress/support/fake-event-source.ts';
import { emptyState } from '../hooks/applyEvent.ts';
import { EventsProvider } from '../hooks/EventsProvider.tsx';
import { TabIcon } from './TabIcon.tsx';

const SITE_ICON = '/icon.svg?abc';
const UNREAD_ICON = '/icon-unread.svg';

const icons = (doc: Document): HTMLLinkElement[] => [...doc.querySelectorAll<HTMLLinkElement>('link[rel="icon"]')];

/** Moves to another page under the same provider, as a client-side navigation does. */
function Pages({ initialUnread }: Readonly<{ initialUnread: number }>): ReactElement {
  const [path, setPath] = useState('/');
  return (
    <PathnameContext.Provider value={path}>
      <button onClick={() => setPath('/jobs')}>Go to Jobs</button>
      <EventsProvider initialUnread={initialUnread}>
        <TabIcon />
      </EventsProvider>
    </PathnameContext.Provider>
  );
}

const emit = (frame: AimEvent) => cy.then(() => FakeEventSource.latest().emit(frame));

describe('<TabIcon>', () => {
  installFakeEventSource();
  holdStateFetches();

  beforeEach(() => {
    cy.intercept('GET', '/api/state', { body: emptyState });
    cy.document().then((doc) => {
      const link = doc.createElement('link');
      link.rel = 'icon';
      link.setAttribute('href', SITE_ICON);
      link.type = 'image/svg+xml';
      doc.head.append(link);
    });
  });

  afterEach(() => {
    cy.document().then((doc) => icons(doc).forEach((link) => link.remove()));
  });

  it('leaves the site icon while nothing is unread', () => {
    cy.mount(<Pages initialUnread={0} />);
    streamsOpened(1);
    cy.get('link[rel="icon"]').should('have.length', 1).and('have.attr', 'href', SITE_ICON);
  });

  it('points the one icon link at the unread icon while anything is unread, and back at the site icon (with its hash) at zero', () => {
    cy.mount(<Pages initialUnread={1} />);
    cy.get('link[rel="icon"]').should('have.length', 1).and('have.attr', 'href', UNREAD_ICON);
    streamsOpened(1).then(() => FakeEventSource.latest().open());
    emit({ type: 'notifications_read', unread: 0 });
    cy.get('link[rel="icon"]').should('have.attr', 'href', SITE_ICON);
    emit({
      type: 'notification',
      notification: {
        id: 1,
        ts: '2026-11-06T10:00:00.000Z',
        event: 'job.finished',
        level: 'info',
        title: 'Card imported',
        body: '',
        read: false,
        deliveries: [],
      },
      unread: 1,
      update: false,
    });
    cy.get('link[rel="icon"]').should('have.length', 1).and('have.attr', 'href', UNREAD_ICON);
  });

  it('puts the unread icon back when the page changes and the metadata was written again', () => {
    cy.mount(<Pages initialUnread={2} />);
    cy.get('link[rel="icon"]').should('have.attr', 'href', UNREAD_ICON);
    // Next wrote the link again for the new page.
    cy.document().then((doc) => icons(doc).forEach((link) => link.setAttribute('href', SITE_ICON)));
    cy.contains('button', 'Go to Jobs').click();
    cy.get('link[rel="icon"]').should('have.attr', 'href', UNREAD_ICON);
  });

  it('restores the site icon when it unmounts', () => {
    cy.mount(<Pages initialUnread={1} />);
    cy.get('link[rel="icon"]').should('have.attr', 'href', UNREAD_ICON);
    cy.mount(<p>gone</p>);
    cy.get('link[rel="icon"]').should('have.attr', 'href', SITE_ICON);
  });

  it('does nothing on a page without an icon link', () => {
    cy.document().then((doc) => icons(doc).forEach((link) => link.remove()));
    cy.mount(<Pages initialUnread={3} />);
    cy.contains('button', 'Go to Jobs').click();
    cy.get('link[rel="icon"]').should('not.exist');
  });

  describe('when Next writes the icon link again under it (a router.refresh() after a job ends)', () => {
    const readAll = () => cy.then(() => FakeEventSource.latest().emit({ type: 'notifications_read', unread: 0 }));

    it('puts the unread icon back when the link’s href is set to the original from outside', () => {
      cy.mount(<Pages initialUnread={2} />);
      cy.get('link[rel="icon"]').should('have.attr', 'href', UNREAD_ICON);
      cy.document().then((doc) => icons(doc).forEach((link) => link.setAttribute('href', SITE_ICON)));
      cy.get('link[rel="icon"]').should('have.attr', 'href', UNREAD_ICON);
      // And again: the watch is not spent after the first time.
      cy.document().then((doc) => icons(doc).forEach((link) => link.setAttribute('href', SITE_ICON)));
      cy.get('link[rel="icon"]').should('have.attr', 'href', UNREAD_ICON);
    });

    it('swaps a fresh link element that replaced the old one, and remembers its original', () => {
      cy.mount(<Pages initialUnread={2} />);
      cy.get('link[rel="icon"]').should('have.attr', 'href', UNREAD_ICON);
      cy.document().then((doc) => {
        icons(doc).forEach((link) => link.remove());
        const fresh = doc.createElement('link');
        fresh.rel = 'icon';
        fresh.setAttribute('href', '/icon.svg?def');
        doc.head.append(fresh);
      });
      cy.get('link[rel="icon"]').should('have.length', 1).and('have.attr', 'href', UNREAD_ICON);
      streamsOpened(1).then(() => FakeEventSource.latest().open());
      readAll();
      cy.get('link[rel="icon"]').should('have.attr', 'href', '/icon.svg?def');
    });

    it('restores the latest original at zero, not the one it first saw', () => {
      cy.mount(<Pages initialUnread={2} />);
      cy.get('link[rel="icon"]').should('have.attr', 'href', UNREAD_ICON);
      // A new build's hash.
      cy.document().then((doc) => icons(doc).forEach((link) => link.setAttribute('href', '/icon.svg?new')));
      cy.get('link[rel="icon"]').should('have.attr', 'href', UNREAD_ICON);
      streamsOpened(1).then(() => FakeEventSource.latest().open());
      readAll();
      cy.get('link[rel="icon"]').should('have.attr', 'href', '/icon.svg?new');
    });

    it('stops watching at zero: a link written then is left alone', () => {
      cy.mount(<Pages initialUnread={1} />);
      cy.get('link[rel="icon"]').should('have.attr', 'href', UNREAD_ICON);
      streamsOpened(1).then(() => FakeEventSource.latest().open());
      readAll();
      cy.get('link[rel="icon"]').should('have.attr', 'href', SITE_ICON);
      cy.document().then((doc) => icons(doc).forEach((link) => link.setAttribute('href', '/icon.svg?later')));
      // Past a microtask and a frame, still what was written.
      cy.document().then((doc) => new Promise((resolve) => requestAnimationFrame(resolve)).then(() => doc));
      cy.get('link[rel="icon"]').should('have.attr', 'href', '/icon.svg?later');
    });

    it('stops watching when it unmounts', () => {
      cy.mount(<Pages initialUnread={1} />);
      cy.get('link[rel="icon"]').should('have.attr', 'href', UNREAD_ICON);
      cy.mount(<p>gone</p>);
      cy.get('link[rel="icon"]').should('have.attr', 'href', SITE_ICON);
      cy.document().then((doc) => icons(doc).forEach((link) => link.setAttribute('href', '/icon.svg?after')));
      cy.document().then((doc) => new Promise((resolve) => requestAnimationFrame(resolve)).then(() => doc));
      cy.get('link[rel="icon"]').should('have.attr', 'href', '/icon.svg?after');
    });
  });
});
