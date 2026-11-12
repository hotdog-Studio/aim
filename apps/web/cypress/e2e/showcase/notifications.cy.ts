// Showcase: the Notifications page (inventory rows 115-122): empty, unread and read entries, the filters, levels, card events,
// deliveries and page 2 (seeded). The clock is frozen near the seed's instant, so "N min ago" reads the same every run (SH-15).
import { addDemo, freezeClock, insert, prepare, seed, shoot } from '../../support/showcase.ts';

const REFUSED = 'http://127.0.0.1:9/hook';

describe('showcase: notifications', () => {
  it('empty: Unread, then All', () => {
    prepare('notifications');
    freezeClock(5);
    cy.visit('/notifications');
    cy.contains('p', 'No unread notifications').should('be.visible');
    shoot('notifications/unread-empty', { base: true });
    cy.contains('nav[aria-label=Show] a', 'All').click();
    cy.contains('No notifications yet').should('be.visible');
    shoot('notifications/all-empty');
  });

  it('an unread info entry, then read under All', () => {
    prepare('notifications');
    seed({ notifications: [{ count: 1, event: 'job.finished', read: false, title: 'basic imported', body: '5 files (13.7 KB) in N s.' }] });
    // No frozen clock here: this state reloads the page, and the first load under a frozen Date is where React reported error 418.
    cy.visit('/notifications');
    cy.contains('li', 'basic imported').contains('[data-tone]', 'info').should('be.visible');
    cy.contains('Shown here only').should('be.visible');
    shoot('notifications/unread-entry', { base: true });
    cy.contains('button', 'Mark all read').click();
    cy.contains('button', 'Mark all read').should('not.exist');
    cy.visit('/notifications');
    cy.contains('nav[aria-label=Show] a', 'All').click();
    cy.contains('li', 'basic imported').should('have.attr', 'data-read', 'true');
    shoot('notifications/read-entry');
  });

  it('warn and error entries', () => {
    prepare('notifications');
    seed({
      notifications: [
        { count: 1, event: 'job.finished', read: false, title: 'basic imported', body: '5 files (13.7 KB) in N s.' },
        { count: 1, event: 'job.problem', read: false, level: 'warn', title: 'basic imported with problems', body: '1 file failed' },
        { count: 1, event: 'system.error', read: false, title: 'Immich is unreachable' },
      ],
    });
    freezeClock(5);
    cy.visit('/notifications');
    cy.contains('li', 'Immich is unreachable').contains('[data-tone]', 'error').should('be.visible');
    shoot('notifications/levels');
  });

  it('card detected and card removable entries linking to Cards', () => {
    prepare('notifications');
    seed({
      notifications: [
        { count: 1, event: 'card.detected', read: false, title: 'basic detected' },
        { count: 1, event: 'card.removable', read: false, title: 'basic can be removed' },
      ],
    });
    freezeClock(5);
    cy.visit('/notifications');
    cy.contains('li', 'basic can be removed').find('a[href="/cards"]').should('exist');
    shoot('notifications/card-events');
  });

  it('a filter with no match', () => {
    prepare('notifications');
    seed({ notifications: [{ count: 2, event: 'job.finished', read: false, title: 'A job finished', body: 'A seeded entry.' }] });
    freezeClock(5);
    cy.visit('/notifications');
    cy.contains('label', 'Event').find('select').select('system.error');
    cy.contains('button', 'Apply').click();
    cy.contains('No matching notifications').should('be.visible');
    shoot('notifications/filter-no-match');
  });

  it('page 2, over 50 entries', () => {
    prepare('notifications');
    seed({ notifications: [{ count: 120, event: 'job.finished', read: false, title: 'A job finished', body: 'A seeded entry.' }] });
    freezeClock(5);
    cy.visit('/notifications?page=2');
    cy.get('nav[aria-label=Pages]').should('be.visible');
    shoot('notifications/page-2');
  });

  it('deliveries open: sent and failed', () => {
    prepare('notifications');
    addDemo('notifiers', 'hook-notify');
    cy.readSettings().then((settings) => {
      const failing = { id: 'refused', type: 'webhook', name: 'Refused hook', enabled: true, events: ['job.finished'], title: 'AIM: {card}', body: '', config: { url: REFUSED } };
      cy.saveSettings({ ...settings, notifiers: [...settings.notifiers, failing] } as typeof settings);
    });
    insert('basic');
    cy.waitForJob().its('status').should('eq', 'success');
    cy.visit('/notifications');
    cy.contains('li', 'basic imported').contains('summary', 'Deliveries').click();
    cy.contains('li', 'basic imported').contains(/sent/).should('be.visible');
    // A refused delivery is tried again after 1, 5 and 20 s before it reads failed.
    cy.contains('li', 'basic imported').contains(/failed/, { timeout: 60_000 }).should('be.visible');
    shoot('notifications/deliveries');
    // The Settings row of the notifier that failed carries the badge.
    cy.visit('/settings');
    cy.get('li[aria-label="Refused hook"]').contains('[data-tone="fail"]', 'last delivery failed').should('be.visible');
    shoot('settings-plugins/notifier-last-delivery-failed');
  });

it('a live entry arriving at the top of the page', () => {
    prepare('notifications');
    cy.visit('/notifications');
    cy.contains('p', 'No unread notifications').should('be.visible');
    insert('basic');
    cy.contains('ul.space-y-1 > li', 'basic imported', { timeout: 60_000 }).should('be.visible');
    shoot('notifications/live-entry');
  });
});
