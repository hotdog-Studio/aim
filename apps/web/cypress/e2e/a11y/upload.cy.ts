// Accessibility of the Dashboard's upload panel (plan Task 81): the panel open with nothing picked;
// with the `basic` card's files checked, and its exporters menu open; an upload receiving, with its
// device row and the status line under the top bar. axe in every look, then the keyboard: the panel
// opened by Enter on "Upload photos…", every control by Tab, the exporters menu by Space.
import { checkEveryLook, tabThroughBothSizes } from '../../support/looks.ts';
import { BASIC_PICK, exportRoot } from '../../support/stack.ts';

/** The top bar's stops, the skip link first; the bell is named "Notifications" with nothing unread, as here. */
const TOP_BAR = [
  'Skip to content',
  'Dashboard',
  'Jobs',
  'Cards',
  'Settings',
  'Notifications',
  'Log out',
  'System',
  'Light',
  'Dark',
];

/**
 * "Keep a folder…" shows only where the browser offers the folder picker (`canKeepFolders`): a secure context such as the local
 * stack on 127.0.0.1 — not Jenkins's stack, which the runner reaches by an http alias on its network (R726).
 */
const keepFolder = (win: Window): string[] => ('showDirectoryPicker' in win ? ['Keep a folder…'] : []);

/** A folder exporter, so the panel's exporters line names one and no paused banner shows. */
function openPanel(spec: string): void {
  const out = exportRoot(spec);
  cy.addFolderExporter('nas', `${out.stack}/nas`);
  cy.visit('/');
  cy.contains('button', 'Upload photos…').focus();
  cy.pressKey('Enter');
  cy.contains('h2', 'Upload photos').closest('section').as('panel');
}

describe('accessibility: upload panel', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
  });

  it('the panel open with nothing picked, by keyboard; every control by Tab', () => {
    openPanel('a11y-upload-empty');
    cy.get('@panel').contains('Nothing picked yet.').should('be.visible');
    cy.get('@panel').contains('Keep this page open and your device awake until the upload finishes.').should('be.visible');
    cy.get('@panel').contains('button', 'Start upload').should('be.disabled');
    // Inline under the button, never a dialog.
    cy.get('[role=dialog], dialog, [aria-modal]').should('not.exist');
    // Where the button is missing on desktop Chromium over plain http (Jenkins's stack), one line says why (D18); the window decides.
    cy.window().then((win) => {
      const missingForHttp = !win.isSecureContext && !('showDirectoryPicker' in win) && /Chrome\//.test(win.navigator.userAgent);
      if (missingForHttp) cy.get('@panel').contains('Keep a folder… needs AIM over HTTPS').should('be.visible');
      else cy.get('@panel').contains('needs AIM over HTTPS').should('not.exist');
    });
    checkEveryLook();

    cy.window().then((win) => {
      const keep = keepFolder(win);
      tabThroughBothSizes({ atLeast: 17 + keep.length }).should('deep.equal', [
        ...TOP_BAR,
        'Auto-import',
        'Upload photos…',
        'Close',
        'Upload as',
        'Choose photos…',
        'Choose a folder…',
        ...keep,
        'All jobs',
      ]);
    });
  });

  it('the files checked; the exporters menu opened by keyboard', () => {
    openPanel('a11y-upload-checked');
    cy.uploadFiles(BASIC_PICK);
    cy.get('@panel').contains('p', /^5 new · 0 already imported · /).should('be.visible');
    cy.get('@panel').contains('2 ignored: hidden files, or types the import list leaves out').should('be.visible');
    checkEveryLook();
    cy.window().then((win) => {
      const keep = keepFolder(win);
      tabThroughBothSizes({ atLeast: 20 + keep.length }).should('deep.equal', [
        ...TOP_BAR,
        'Auto-import',
        'Upload photos…',
        'Close',
        'Upload as',
        'Choose photos…',
        'Choose a folder…',
        ...keep,
        'Change exporters',
        'Start upload',
        'Cancel',
        'All jobs',
      ]);
    });

    cy.get('@panel').contains('button', 'change').as('change').focus();
    cy.pressKey('Space');
    cy.get('@change').should('have.attr', 'aria-expanded', 'true');
    cy.get('@panel').contains('label', 'nas').find('input[type=checkbox]').should('be.checked');
    checkEveryLook();
  });

  it('an upload receiving: its row on the Dashboard, the panel and the status line', () => {
    // Held before the first chunk, so the row stays receiving through the checks (well inside the
    // 60 s after which a quiet browser's row turns amber); let go at the end, so the job ends.
    cy.holdUpload();
    openPanel('a11y-upload-receiving');
    cy.uploadFiles(BASIC_PICK);
    cy.get('@panel').contains('button', 'Start upload').click();
    cy.contains('li span', /^Upload$/).closest('li').as('row');
    cy.get('@row').contains('p', /^receiving · 0\/5 · /).should('be.visible');
    cy.get('@row').find('progress').should('be.visible');
    cy.contains('a', /^Uploading · 0\/5 · /).should('be.visible');
    // The panel itself is receiving too, not still queued (the status line reads the same for both): its own progress line shows.
    cy.get('@panel').contains('p', /^Uploading · 0\/5 · /).should('be.visible');
    cy.get('@panel').contains('Queued behind other imports').should('not.exist');
    checkEveryLook();
    tabThroughBothSizes({ atLeast: 16 }).should((stops) => {
      expect(stops.filter((name) => name === 'Cancel'), 'the panel\'s Cancel and the row\'s').to.have.length(2);
      expect(stops).to.include.members(['Upload photos…', 'Close', 'Import what arrived', 'All jobs']);
    });

    cy.releaseUpload();
    cy.waitForJob().its('status').should('eq', 'success');
  });
});
