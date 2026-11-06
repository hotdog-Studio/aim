// Accessibility of the Notifications page (plan Task 122): empty, with an unread entry, and with the
// entry read; axe in every look, then every control by Tab. With no notifier configured an entry
// says "Shown here only"; the Deliveries <details> is covered by the component spec.
import { checkEveryLook, tabThroughBothSizes } from '../../support/looks.ts';
import { exportRoot } from '../../support/stack.ts';

/** The first stops of every signed-in page: the skip link, the top bar's links and Log out, the theme toggle. */
const TOP_BAR = [
  'Skip to content',
  'Dashboard',
  'Jobs',
  'Cards',
  'Settings',
  'Log out',
  'System',
  'Light',
  'Dark',
];
/** The list switch and the event filter form. */
const FILTERS = ['Unread', 'All', 'Event', 'Apply'];

/** `basic` imported to a folder exporter: its job.finished entry is the one the page keeps. */
function importBasic(spec: string): void {
  const out = exportRoot(spec);
  cy.addFolderExporter('nas', `${out.stack}/nas`);
  cy.plug('basic');
  cy.waitForJob().should('include', { status: 'success', files_done: 5 });
}

describe('accessibility: notifications', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
  });

  it('/notifications, empty', () => {
    cy.visit('/notifications');
    cy.contains('h1', 'Notifications').should('be.visible');
    cy.contains('p', 'No unread notifications').should('be.visible');
    cy.title().should('equal', 'Notifications · AIM');
    cy.get('h1').should('have.length', 1);
    cy.contains('nav[aria-label=Show] a', 'Unread').should('have.attr', 'aria-current', 'page');
    checkEveryLook();
    tabThroughBothSizes({ atLeast: 13 }).should('deep.equal', [...TOP_BAR, ...FILTERS]);
  });

  it('/notifications with an unread entry, then with it read', () => {
    importBasic('a11y-notifications');
    cy.visit('/notifications');
    cy.get('ul.space-y-1 > li').should('have.length', 1);
    cy.get('ul.space-y-1 > li [data-tone]').should('have.text', 'info');
    cy.contains('Shown here only').should('be.visible');
    cy.get('ul.space-y-1 > li time').first().should('have.attr', 'datetime');
    checkEveryLook();
    cy.get('ul.space-y-1 > li span.font-semibold')
      .invoke('text')
      .then((title) => {
        tabThroughBothSizes({ atLeast: 16 }).should('deep.equal', [
          ...TOP_BAR,
          ...FILTERS,
          'Mark all read',
          `View job for ${title}`,
          `Mark read ${title}`,
        ]);
      });

    // Read: the entry stays, greyed, with nothing left to mark.
    cy.contains('button', 'Mark all read').click();
    cy.contains('button', 'Mark all read').should('not.exist');
    cy.contains('button', 'Mark read').should('not.exist');
    cy.get('ul.space-y-1 > li span.font-semibold').should('have.class', 'text-zinc-600');
    checkEveryLook();
    cy.get('ul.space-y-1 > li span.font-semibold')
      .invoke('text')
      .then((title) => {
        tabThroughBothSizes({ atLeast: 14 }).should('deep.equal', [
          ...TOP_BAR,
          ...FILTERS,
          `View job for ${title}`,
        ]);
      });

    // Reloaded, Unread has nothing and All keeps the entry; both look right.
    cy.visit('/notifications');
    cy.contains('p', 'No unread notifications').should('be.visible');
    cy.contains('a', 'All').click();
    cy.contains('a', 'All').should('have.attr', 'aria-current', 'page');
    cy.get('ul.space-y-1 > li').should('have.length', 1);
    checkEveryLook();
  });
});
