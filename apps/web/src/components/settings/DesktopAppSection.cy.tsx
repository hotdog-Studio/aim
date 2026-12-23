import { useState } from 'react';
import { installBridge, removeBridge } from '../../../cypress/support/desktop-bridge.ts';
import type { DesktopSettings } from '../../lib/desktop.ts';
import { WindowProvider } from '../WindowContext.tsx';
import { DesktopAppSection } from './DesktopAppSection.tsx';

const REFUSED = 'Windows did not let AIM change its start-up entry, so the switch shows what Windows has. Check Settings, Apps, Startup, and try again.';

const mount = (): void => {
  cy.mount(
    <WindowProvider browserUsername="anna">
      <DesktopAppSection />
    </WindowProvider>,
  );
};

const pane = () => cy.get('section#desktop-app');
const toggle = (label: string) => pane().contains('label', label).find('input[role="switch"]');

describe('<DesktopAppSection> in a browser', () => {
  beforeEach(removeBridge);

  it('is not there at all: no bridge, no pane, no heading, nothing to read', () => {
    cy.mount(<DesktopAppSection />);
    cy.get('section#desktop-app').should('not.exist');
    cy.contains('Desktop app').should('not.exist');
    cy.get('[data-cy-root]').should('be.empty');
  });
});

describe('<DesktopAppSection> in the app window', () => {
  beforeEach(removeBridge);
  afterEach(removeBridge);

  it('is a pane with the id the tray opens and the title "Desktop app", holding the tray\'s items in its order, the switch for other devices inside it, and the log folder button last', () => {
    installBridge();
    mount();
    pane().should('be.visible').and('have.attr', 'aria-labelledby');
    cy.contains('h2', 'Desktop app').should('be.visible');
    pane()
      .find('label')
      .then((labels) => [...labels].map((label) => label.textContent))
      .should('deep.equal', ['Start when I sign in', 'Show the window at sign-in', 'Open when a card is plugged in', 'Let other devices open AIM']);
    pane().find('section#other-devices').should('exist');
    pane().find('h2, h3').then((headings) => [...headings].map((heading) => heading.textContent)).should('deep.equal', ['Desktop app', 'Other devices']);
    // The button comes after the switch for other devices, as the tray's "Open the log folder" comes after its "Other devices…".
    pane().find('section#other-devices + div').contains('button', 'Open the log folder').should('be.visible');
  });

  it('on Linux shows the same three switches, then the menu switch, and no line that names Windows, a firewall or OneDrive', () => {
    installBridge({ platform: 'linux', note: null });
    mount();
    toggle('Start when I sign in').should('exist');
    toggle('Show the window at sign-in').should('exist');
    toggle('Open when a card is plugged in').should('exist');
    pane()
      .find('label')
      .then((labels) => [...labels].map((label) => label.textContent))
      .should('deep.equal', ['Start when I sign in', 'Show the window at sign-in', 'Open when a card is plugged in', 'Show AIM in the applications menu', 'Let other devices open AIM']);
    pane().find('section#other-devices').should('exist');
    cy.get('section#desktop-app').invoke('text').should('not.match', /Windows|firewall|OneDrive/i);
  });

  it('on Windows has no menu switch and no sandbox line, even when the shell says the sandbox is off', () => {
    installBridge({ platform: 'win32', sandboxOff: true, menuEntry: 'own' });
    mount();
    toggle('Open when a card is plugged in').should('exist');
    cy.contains('label', 'applications menu').should('not.exist');
    cy.contains('Chromium').should('not.exist');
    cy.contains('a', 'How to turn it on').should('not.exist');
    pane().find('p[role="status"]').should('have.length', 3);
  });

  it('shows each switch as the shell holds it', () => {
    installBridge({ settings: { startAtSignIn: true, showWindowAtSignIn: true, openOnCard: false } });
    mount();
    toggle('Start when I sign in').should('be.checked');
    toggle('Show the window at sign-in').should('be.checked').and('be.enabled');
    toggle('Open when a card is plugged in').should('not.be.checked');
    cy.get('@getSettings').should('have.been.calledOnce');
  });

  it('greys "Show the window at sign-in" while "Start when I sign in" is off, and says why', () => {
    installBridge({ settings: { startAtSignIn: false, showWindowAtSignIn: true } });
    mount();
    toggle('Show the window at sign-in').should('be.disabled').and('be.checked');
    cy.contains('p', 'Available while "Start when I sign in" is on.').should('be.visible');
    toggle('Start when I sign in').should('be.enabled').click();
    toggle('Show the window at sign-in').should('be.enabled');
    cy.contains('Available while').should('not.exist');
  });

  it('stores each switch under its own key when it is clicked, and shows what the shell answers', () => {
    installBridge({ settings: { startAtSignIn: true } });
    mount();
    toggle('Show the window at sign-in').click();
    cy.get('@setSettings').should('have.been.calledOnceWithExactly', { showWindowAtSignIn: true });
    toggle('Show the window at sign-in').should('be.checked');
    toggle('Open when a card is plugged in').click();
    cy.get('@setSettings').should('have.been.calledWithExactly', { openOnCard: false });
    toggle('Open when a card is plugged in').should('not.be.checked');
    toggle('Start when I sign in').click();
    cy.get('@setSettings').should('have.been.calledWithExactly', { startAtSignIn: false });
    toggle('Start when I sign in').should('not.be.checked');
    toggle('Show the window at sign-in').should('be.disabled');
  });

  it('shows a change made in the tray at once, with no read: the shell pushes it', () => {
    const shell = installBridge({ settings: { startAtSignIn: true, openOnCard: true } });
    mount();
    toggle('Open when a card is plugged in').should('be.checked');
    cy.then(() => shell.settings.change({ openOnCard: false }));
    toggle('Open when a card is plugged in').should('not.be.checked');
    cy.then(() => shell.settings.change({ startAtSignIn: false }));
    toggle('Start when I sign in').should('not.be.checked');
    toggle('Show the window at sign-in').should('be.disabled');
    cy.get('@getSettings').should('have.been.calledOnce');
  });

  it('reads again when the window comes back to the front or is shown: a switch turned off in Task Manager shows as off', () => {
    const shell = installBridge({ settings: { startAtSignIn: true } });
    mount();
    toggle('Start when I sign in').should('be.checked');
    cy.then(() => shell.settings.changeSilently({ startAtSignIn: false }));
    cy.window().then((win) => win.dispatchEvent(new Event('focus')));
    toggle('Start when I sign in').should('not.be.checked');
    cy.get('@getSettings').its('callCount').should('equal', 2);
    cy.then(() => shell.settings.changeSilently({ startAtSignIn: true }));
    cy.document().then((doc) => doc.dispatchEvent(new Event('visibilitychange')));
    toggle('Start when I sign in').should('be.checked');
    cy.get('@getSettings').its('callCount').should('equal', 3);
  });

  it('shows the sentence of a refusal under its switch, and the switch as the shell has it', () => {
    const shell = installBridge({ settings: { startAtSignIn: false } });
    mount();
    cy.then(() => shell.settings.refuseWith(REFUSED));
    toggle('Start when I sign in').click();
    cy.contains('li', 'Start when I sign in').find('p[role="alert"]').should('have.text', REFUSED);
    toggle('Start when I sign in').should('not.be.checked').and('be.enabled');
    // The page read again to show the real state.
    cy.get('@getSettings').its('callCount').should('equal', 2);
    // A later try that works clears it.
    cy.then(() => shell.settings.refuseWith(undefined));
    toggle('Start when I sign in').click();
    toggle('Start when I sign in').should('be.checked');
    cy.get('p[role="alert"]').should('not.exist');
  });

  it('shows a sentence that is not the shell\'s as the general one: no wrapper, no path', () => {
    const shell = installBridge();
    mount();
    cy.then(() => shell.settings.refuseWith('x'.repeat(400)));
    toggle('Open when a card is plugged in').click();
    cy.contains('li', 'Open when a card is plugged in').find('p[role="alert"]').should('have.text', 'AIM could not change that just now.');
  });

  it('says that the settings could not be read, and shows no switch as on', () => {
    const shell = installBridge();
    cy.then(() => shell.settings.failReadWith('AIM could not read its settings'));
    mount();
    pane().find('p[role="alert"]').first().should('have.text', 'AIM could not read its settings');
    toggle('Start when I sign in').should('be.disabled').and('not.be.checked');
    cy.get('@getSettings').should('have.been.calledOnce');
  });

  it('opens the log folder through the shell with no argument, and shows its sentence when it could not', () => {
    const shell = installBridge();
    mount();
    pane().contains('button', 'Open the log folder').click();
    cy.get('@openLogFolder').should('have.been.calledOnceWithExactly');
    pane().find('p[role="alert"]').should('not.exist');
    cy.then(() => shell.settings.failLogFolderWith('AIM could not open the log folder.'));
    pane().contains('button', 'Open the log folder').click();
    pane().find('p[role="alert"]').should('have.text', 'AIM could not open the log folder.');
  });

  it('listens to the shell while it is shown and stops when it goes', () => {
    const shell = installBridge();
    const Toggle = () => {
      const [shown, setShown] = useState(true);
      return (
        <WindowProvider browserUsername="anna">
          <button type="button" onClick={() => setShown(false)}>
            leave
          </button>
          {shown && <DesktopAppSection />}
        </WindowProvider>
      );
    };
    cy.mount(<Toggle />);
    cy.wrap(shell.settings).should((settings) => expect(settings.listeners()).to.equal(1));
    cy.contains('button', 'leave').click();
    cy.get('section#desktop-app').should('not.exist');
    cy.wrap(shell.settings).should((settings) => expect(settings.listeners()).to.equal(0));
  });

  it('does not let an older read undo a document the shell pushed while the read was out', () => {
    const shell = installBridge({ settings: { openOnCard: true } });
    /** The reads that are out: each ends when the spec says, with what the shell held when it began. */
    const out: Array<() => void> = [];
    cy.window().then((win) => {
      const bridge = (win as unknown as { aimDesktop: { getSettings: () => Promise<DesktopSettings> } }).aimDesktop;
      bridge.getSettings = () => {
        const before = shell.settings.now();
        return new Promise<DesktopSettings>((resolve) => {
          out.push(() => resolve(before));
        });
      };
    });
    mount();
    // The pane has asked and is listening; nothing has answered yet, so it shows nothing.
    cy.wrap(shell.settings).should((settings) => expect(settings.listeners()).to.equal(1));
    cy.then(() => expect(out.length).to.be.greaterThan(0));
    cy.then(() => shell.settings.change({ openOnCard: false }));
    toggle('Open when a card is plugged in').should('be.enabled').and('not.be.checked');
    // The reads that began before the push end now, with the document as it was before it.
    cy.then(() => out.forEach((end) => end()));
    // A click that is answered is a render that has happened after the answers above: a wrong one would have been drawn by now.
    pane().contains('button', 'Open the log folder').click();
    cy.get('@openLogFolder').should('have.been.calledOnce');
    toggle('Open when a card is plugged in').should('not.be.checked');
    cy.get('section#desktop-app').should('be.visible');
  });

  it('adopts a document only when its sequence number is newer than the one it holds: a push that arrives late is dropped, a newer one is shown', () => {
    const shell = installBridge({ settings: { openOnCard: true } });
    mount();
    toggle('Open when a card is plugged in').should('be.enabled').and('be.checked');
    cy.then(() => shell.settings.change({ openOnCard: false }));
    toggle('Open when a card is plugged in').should('not.be.checked');
    // A document that the shell numbered before the one the pane holds, arriving after it, says the opposite: it is dropped.
    cy.then(() => shell.settings.pushRaw({ ...shell.settings.now(), openOnCard: true, revision: shell.settings.now().revision - 1 }));
    // The same number is the same document, and is not drawn again either.
    cy.then(() => shell.settings.pushRaw({ ...shell.settings.now(), openOnCard: true }));
    // A click that is answered is a render that has happened after the pushes above: a wrong one would have been drawn by now.
    pane().contains('button', 'Open the log folder').click();
    cy.get('@openLogFolder').should('have.been.calledOnce');
    toggle('Open when a card is plugged in').should('not.be.checked');
    cy.then(() => shell.settings.pushRaw({ ...shell.settings.now(), openOnCard: true, revision: shell.settings.now().revision + 1 }));
    toggle('Open when a card is plugged in').should('be.checked');
  });

  it('ignores a document whose sequence number is not a finite number, whether a push or the answer of a call, and still adopts the later ones in order', () => {
    const shell = installBridge({ settings: { openOnCard: true } });
    mount();
    toggle('Open when a card is plugged in').should('be.enabled').and('be.checked');
    // Pushes with no usable number, each saying the opposite of what the pane holds.
    for (const revision of [Number.NaN, Number.POSITIVE_INFINITY, undefined as unknown as number, '9' as unknown as number]) {
      cy.then(() => shell.settings.pushRaw({ ...shell.settings.now(), openOnCard: false, revision }));
    }
    // The answer of a click with no number is not drawn either (the click is answered, so a wrong draw would have happened by now).
    cy.get('@setSettings').then((stub) => {
      (stub as unknown as { callsFake: (fake: () => Promise<unknown>) => void }).callsFake(() => Promise.resolve({ ...shell.settings.now(), openOnCard: false, revision: Number.NaN }));
    });
    toggle('Open when a card is plugged in').click();
    cy.get('@setSettings').should('have.been.calledOnce');
    pane().contains('button', 'Open the log folder').click();
    cy.get('@openLogFolder').should('have.been.calledOnce');
    toggle('Open when a card is plugged in').should('be.checked');
    // Documents with a number are still put in order after those: a newer one is shown, an older one is dropped.
    cy.then(() => shell.settings.change({ openOnCard: false }));
    toggle('Open when a card is plugged in').should('not.be.checked');
    cy.then(() => shell.settings.pushRaw({ ...shell.settings.now(), openOnCard: true, revision: shell.settings.now().revision - 1 }));
    pane().contains('button', 'Open the log folder').click();
    cy.get('@openLogFolder').should('have.been.calledTwice');
    toggle('Open when a card is plugged in').should('not.be.checked');
  });

  it("ties the greyed switch's hint and each refusal sentence to their switch with aria-describedby", () => {
    const shell = installBridge({ settings: { startAtSignIn: false } });
    mount();
    toggle('Show the window at sign-in')
      .should('be.disabled')
      .invoke('attr', 'aria-describedby')
      .then((ids) => cy.get(`#${CSS.escape(String(ids))}`).should('have.text', 'Available while "Start when I sign in" is on.'));
    toggle('Start when I sign in').should('not.have.attr', 'aria-describedby');
    cy.then(() => shell.settings.refuseWith('Windows said no.'));
    toggle('Start when I sign in').click();
    toggle('Start when I sign in')
      .invoke('attr', 'aria-describedby')
      .then((ids) => cy.get(`#${CSS.escape(String(ids))}`).should('have.text', 'Windows said no.').and('have.attr', 'role', 'alert'));
  });

  it('says "Working…" in a polite status region while a change is out, and takes it away when the shell has answered', () => {
    installBridge();
    let finish: () => void = () => undefined;
    cy.window().then((win) => {
      const bridge = (win as unknown as { aimDesktop: { setSettings: (patch: unknown) => Promise<unknown> } }).aimDesktop;
      const real = bridge.setSettings;
      bridge.setSettings = (patch) =>
        new Promise((resolve) => {
          finish = () => resolve(real(patch));
        });
    });
    mount();
    // The region is there before anything is said, empty, so the text put into it is spoken.
    pane().find('p[role="status"]').should('have.length', 3).each(($region) => expect($region).to.have.attr('aria-live', 'polite').and.to.have.text(''));
    toggle('Open when a card is plugged in').click();
    pane().contains('li', 'Open when a card is plugged in').find('p[role="status"]').should('have.text', 'Working…');
    cy.then(() => finish());
    pane().contains('li', 'Open when a card is plugged in').find('p[role="status"]').should('exist').and('have.text', '');
    toggle('Open when a card is plugged in').should('not.be.checked');
    cy.get('section#desktop-app').should('be.visible');
  });

  it('takes away the sentence that the settings could not be read when a document arrives', () => {
    const shell = installBridge();
    cy.then(() => shell.settings.failReadWith('AIM could not read its settings'));
    mount();
    pane().find('p[role="alert"]').should('have.text', 'AIM could not read its settings');
    cy.then(() => {
      shell.settings.failReadWith(undefined);
      shell.settings.change({ openOnCard: false });
    });
    pane().find('p[role="alert"]').should('not.exist');
    toggle('Open when a card is plugged in').should('be.enabled').and('not.be.checked');
    cy.get('@getSettings').should('have.been.calledOnce');
  });

  it("puts the Other devices heading one level under the pane's, as an h3", () => {
    installBridge();
    mount();
    pane().find('section#other-devices h3').should('have.text', 'Other devices');
    pane().find('section#other-devices h2').should('not.exist');
    cy.contains('h2', 'Desktop app').should('be.visible');
  });

  it('reads once when the window is focused and the page becomes visible together', () => {
    installBridge();
    mount();
    cy.get('@getSettings').its('callCount').should('equal', 1);
    cy.window().then((win) => {
      win.dispatchEvent(new Event('focus'));
      win.document.dispatchEvent(new Event('visibilitychange'));
    });
    cy.get('@getSettings').its('callCount').should('equal', 2);
    // A click that is answered is a point after which a second read would have been made.
    pane().contains('button', 'Open the log folder').click();
    cy.get('@openLogFolder').should('have.been.calledOnce');
    cy.get('@getSettings').its('callCount').should('equal', 2);
    // Once the first has ended, the next wake-up reads again.
    cy.window().then((win) => win.dispatchEvent(new Event('focus')));
    cy.get('@getSettings').its('callCount').should('equal', 3);
  });
});

describe('<DesktopAppSection> on Linux: the applications menu', () => {
  beforeEach(removeBridge);
  afterEach(removeBridge);

  const MENU = 'Show AIM in the applications menu';

  it('shows the menu switch as the shell holds it, enabled when AIM has the entry itself, with no note', () => {
    installBridge({ platform: 'linux', menuEntry: 'own', settings: { menuEntry: true, menuEntryWritten: true } });
    mount();
    toggle(MENU).should('be.checked').and('be.enabled').and('not.have.attr', 'aria-describedby');
    cy.contains("Another program manages AIM's menu entry.").should('not.exist');
    cy.contains('Only the AppImage adds itself to the menu.').should('not.exist');
  });

  it('shows the switch off when the shell holds it off', () => {
    installBridge({ platform: 'linux', menuEntry: 'own', settings: { menuEntry: false, menuEntryWritten: true } });
    mount();
    toggle(MENU).should('not.be.checked').and('be.enabled');
    cy.get('@getSettings').should('have.been.calledOnce');
  });

  it('stores the switch under menuEntry when it is clicked, and shows what the shell answers', () => {
    installBridge({ platform: 'linux', menuEntry: 'own' });
    mount();
    toggle(MENU).should('be.checked').click();
    cy.get('@setSettings').should('have.been.calledOnceWithExactly', { menuEntry: false });
    toggle(MENU).should('not.be.checked');
    toggle(MENU).click();
    cy.get('@setSettings').should('have.been.calledWithExactly', { menuEntry: true });
    toggle(MENU).should('be.checked');
  });

  it("is greyed and unchecked when another program manages AIM's menu entry, and says so", () => {
    installBridge({ platform: 'linux', menuEntry: 'elsewhere', settings: { menuEntry: true } });
    mount();
    toggle(MENU).should('be.disabled').and('not.be.checked');
    cy.contains('p', "Another program manages AIM's menu entry.").should('be.visible');
    toggle(MENU)
      .invoke('attr', 'aria-describedby')
      .then((ids) => cy.get(`#${CSS.escape(String(ids))}`).should('have.text', "Another program manages AIM's menu entry."));
    cy.contains('Only the AppImage adds itself to the menu.').should('not.exist');
  });

  it('is greyed and unchecked when AIM does not run from an AppImage, and says so', () => {
    installBridge({ platform: 'linux', menuEntry: 'unavailable', settings: { menuEntry: true } });
    mount();
    toggle(MENU).should('be.disabled').and('not.be.checked');
    cy.contains('p', 'Only the AppImage adds itself to the menu.').should('be.visible');
    toggle(MENU)
      .invoke('attr', 'aria-describedby')
      .then((ids) => cy.get(`#${CSS.escape(String(ids))}`).should('have.text', 'Only the AppImage adds itself to the menu.'));
    cy.contains("Another program manages AIM's menu entry.").should('not.exist');
  });

  it('shows the sentence of a refusal under the menu switch, and the switch as the shell has it', () => {
    const shell = installBridge({ platform: 'linux', menuEntry: 'own', settings: { menuEntry: true } });
    mount();
    const refused = 'The system did not let AIM change its menu entry, so the switch shows what the system has. Try again.';
    cy.then(() => shell.settings.refuseWith(refused));
    toggle(MENU).click();
    cy.contains('li', MENU).find('p[role="alert"]').should('have.text', refused);
    toggle(MENU).should('be.checked').and('be.enabled');
    cy.then(() => shell.settings.refuseWith(undefined));
    toggle(MENU).click();
    toggle(MENU).should('not.be.checked');
    cy.get('p[role="alert"]').should('not.exist');
  });

  it('says "Working…" in a status region of its own while the change is out', () => {
    installBridge({ platform: 'linux' });
    mount();
    pane().contains('li', MENU).find('p[role="status"]').should('exist').and('have.attr', 'aria-live', 'polite').and('have.text', '');
    cy.get('@getSettings').should('have.been.calledOnce');
  });

  it('follows a change the shell pushes (the settings document changed behind the page)', () => {
    const shell = installBridge({ platform: 'linux', menuEntry: 'own', settings: { menuEntry: true } });
    mount();
    toggle(MENU).should('be.checked');
    cy.then(() => shell.settings.change({ menuEntry: false }));
    toggle(MENU).should('not.be.checked');
    cy.get('@getSettings').should('have.been.calledOnce');
  });
});

describe('<DesktopAppSection> on Linux: the sandbox', () => {
  beforeEach(removeBridge);
  afterEach(removeBridge);

  const LINE = "Chromium's sandbox is off: this system does not let AIM use it.";
  const URL = 'https://github.com/hotdog-studio/aim/blob/main/docs/deploy.md#chromiums-sandbox-on-linux';

  it('says the sandbox is off, with a link that says how to turn it on', () => {
    installBridge({ platform: 'linux', sandboxOff: true });
    mount();
    cy.contains('p', LINE).should('be.visible');
    cy.contains('p', LINE).find('a').should('have.text', 'How to turn it on').and('have.attr', 'href', URL);
  });

  it('opens the link as a page of another site: not in the app\'s window', () => {
    installBridge({ platform: 'linux', sandboxOff: true });
    mount();
    pane().contains('a', 'How to turn it on').should('have.attr', 'target', '_blank').and('have.attr', 'rel').and('match', /noreferrer/);
    cy.get('@getSettings').should('have.been.calledOnce');
  });

  it('says nothing about the sandbox when it is on', () => {
    installBridge({ platform: 'linux', sandboxOff: false });
    mount();
    toggle('Show AIM in the applications menu').should('exist');
    cy.contains('Chromium').should('not.exist');
    cy.contains('a', 'How to turn it on').should('not.exist');
  });

  it('says it beside a menu entry that another program manages, and names no Windows thing', () => {
    installBridge({ platform: 'linux', sandboxOff: true, menuEntry: 'elsewhere' });
    mount();
    cy.contains('p', LINE).should('be.visible');
    cy.contains('p', "Another program manages AIM's menu entry.").should('be.visible');
    cy.get('section#desktop-app').invoke('text').should('not.match', /Windows|firewall|OneDrive/i);
  });
});
