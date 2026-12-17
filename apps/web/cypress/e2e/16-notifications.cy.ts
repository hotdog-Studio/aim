// Flow 16 (spec "E2E", core flows): a finished import raises a toast, counts on the bell and puts the
// red dot on the tab, all live; opening the Notifications page reads the entry (it stays on the page, looking
// unread, until the next visit) and clears the count and the dot, a reload included.
import { exportRoot } from '../support/stack.ts';

const out = exportRoot('16-notifications');

/** The bell in the top bar: its title is its accessible name, "Notifications" or "Notifications, N unread". */
const BELL = 'header a[href="/notifications"]';
/** The tab's icon link: the site icon, or `icon-unread.svg` while anything is unread (R327). */
const TAB_ICON = 'link[rel="icon"]';
const UNREAD_ICON = 'icon-unread.svg';

describe('notifications', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
  });

  it('shows a finished import as a toast, a count on the bell and a dot on the tab, then reads it when the page is opened and keeps it there for that visit', () => {
    // No notifier is configured in the stack, so the entry has no deliveries.
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    cy.visit('/');
    cy.contains('Plug in a camera or card reader, or upload photos.').should('be.visible');
    cy.get(BELL).should('have.attr', 'title', 'Notifications');
    cy.get(TAB_ICON).should('have.attr', 'href').and('not.include', UNREAD_ICON);
    cy.plug('basic');

    // Live, with no reload: the toast (an info one hides itself after 8 s, so it is looked at first),
    // the bell's count and the tab's icon.
    cy.contains('[data-toast]', 'basic imported', { timeout: 30_000 }).as('toast');
    cy.get('@toast').contains('[data-tone]', 'info').should('be.visible');
    cy.get('@toast').contains('p', /^5 files \(/).should('be.visible');
    cy.get(BELL).should('have.attr', 'title', 'Notifications, 1 unread');
    cy.get(TAB_ICON).should('have.attr', 'href').and('include', UNREAD_ICON);

    // Closing the toast only hides it: the entry stays unread.
    cy.get('@toast').contains('button', 'Close').click();
    cy.get('[data-toast]').should('not.exist');
    cy.get(BELL).should('have.attr', 'title', 'Notifications, 1 unread');
    cy.get(TAB_ICON).should('have.attr', 'href').and('include', UNREAD_ICON);

    cy.waitForJob().should('include', { status: 'success', files_done: 5 }).then((job) => {
      // The page lists the entry: its level word, title, body and no deliveries.
      cy.get(BELL).click();
      cy.contains('h1', 'Notifications').should('be.visible');
      cy.location('pathname').should('equal', '/notifications');
      cy.contains('li', 'basic imported').as('entry');
      cy.get('@entry').contains('[data-tone]', 'info').should('be.visible');
      cy.get('@entry').contains('5 files (').should('be.visible');
      cy.get('@entry').contains('Shown here only').should('be.visible');
      // Opening the page read the entry: the count empties and the site icon is back, but the entry
      // still looks as it did when the page opened, and has nothing left to mark.
      cy.get(BELL).should('have.attr', 'title', 'Notifications');
      cy.get(TAB_ICON).should('have.attr', 'href').and('not.include', UNREAD_ICON);
      cy.get('@entry').should('have.attr', 'data-read', 'false');
      cy.contains('button', 'Mark all read').should('not.exist');
      cy.contains('button', 'Mark read').should('not.exist');

      // A reload keeps it: the server renders the count, and nothing is unread any more.
      cy.reload();
      cy.contains('p', 'No unread notifications').should('be.visible');
      cy.get(BELL).should('have.attr', 'title', 'Notifications');
      cy.get(TAB_ICON).should('have.attr', 'href').and('not.include', UNREAD_ICON);

      // A read entry stays under All, with its link to the job.
      cy.contains('nav[aria-label=Show] a', 'All').click();
      cy.contains('nav[aria-label=Show] a', 'All').should('have.attr', 'aria-current', 'page');
      cy.contains('li', 'basic imported').as('read');
      cy.get('@read').should('have.attr', 'data-read', 'true');
      cy.get('@read').contains('a', 'View job').click();
      cy.location('pathname').should('equal', `/jobs/${job.id}`);
      cy.contains('h1', `Job #${job.id}`).should('be.visible');
      // Following the link of a read entry changes nothing.
      cy.get(BELL).should('have.attr', 'title', 'Notifications');
      cy.go('back');
      cy.contains('li', 'basic imported').should('be.visible');
    });
  });
});
