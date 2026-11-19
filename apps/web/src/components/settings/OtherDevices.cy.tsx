import { OFF, installBridge, removeBridge } from '../../../cypress/support/desktop-bridge.ts';
import type { OtherDevicesState } from '../../lib/desktop.ts';
import { WindowProvider } from '../WindowContext.tsx';
import { OtherDevices } from './OtherDevices.tsx';

const NEEDS_SIGN_IN = 'Other devices sign in with a name and password. Create the browser sign-in first.';
const NOT_ENCRYPTED = 'The connection is not encrypted. Use this only on a network you trust.';
const FIREWALL = 'Windows may ask to allow "Node.js JavaScript Runtime" through its firewall: that is AIM. An administrator has to allow it for private networks.';

const ON: OtherDevicesState = {
  on: true,
  port: 8000,
  addresses: [
    { url: 'http://192.168.0.3:8000', interface: 'Ethernet' },
    { url: 'http://[fd7a:115c:a1e0::1]:8000', interface: 'Tailscale' },
  ],
  nameUrl: 'http://anna-pc:8000',
  warnings: [],
  problem: null,
};

/** Mounts the section in the app window: `browserUsername` is the user a browser signs in as, or `null` while none has been made. */
function mount(browserUsername: string | null = 'anna', authDisabled = false): void {
  cy.mount(
    <WindowProvider browserUsername={browserUsername}>
      <OtherDevices authDisabled={authDisabled} />
    </WindowProvider>,
  );
}

const toggle = () => cy.get('section#other-devices').find('input[role="switch"]');

describe('<OtherDevices> in a browser', () => {
  beforeEach(removeBridge);

  it('is not there at all: no bridge, no section, no heading, nothing to read', () => {
    cy.mount(<OtherDevices />);
    cy.get('section#other-devices').should('not.exist');
    cy.contains('Other devices').should('not.exist');
    cy.get('[data-cy-root]').should('be.empty');
  });
});

describe('<OtherDevices> in the app window (design 6.7)', () => {
  beforeEach(removeBridge);
  afterEach(removeBridge);

  it('is a section with the id the tray opens, a heading and a switch that is off, with the two standing sentences (Windows says what its firewall asks)', () => {
    installBridge({ platform: 'win32' });
    mount();
    cy.get('section#other-devices').should('be.visible').and('have.attr', 'aria-labelledby');
    cy.contains('h2', 'Other devices').should('be.visible');
    toggle().should('not.be.checked').and('be.enabled');
    cy.contains('label', 'Let other devices open AIM').should('be.visible');
    cy.contains('p', NOT_ENCRYPTED).should('be.visible');
    cy.contains('p', FIREWALL).should('be.visible');
    cy.get('@getOtherDevices').should('have.been.calledOnce');
    cy.contains(NEEDS_SIGN_IN).should('not.exist');
  });

  it('on Linux says nothing about a firewall prompt', () => {
    installBridge({ platform: 'linux' });
    mount();
    cy.contains('p', NOT_ENCRYPTED).should('be.visible');
    cy.contains('Windows may ask').should('not.exist');
    cy.contains('firewall').should('not.exist');
  });

  it('cannot be turned on while no browser sign-in exists: the switch is off and disabled, the sentence says why and links to the Account section', () => {
    installBridge();
    mount(null);
    toggle().should('be.disabled').and('not.be.checked');
    cy.contains('p', NEEDS_SIGN_IN).should('be.visible');
    cy.contains('a', 'Go to Account and storage').should('have.attr', 'href', '#account');
    cy.get('@setOtherDevices').should('not.have.been.called');
  });

  it('cannot be turned on while the login is off, and says that', () => {
    installBridge();
    mount('anna', true);
    toggle().should('be.disabled');
    cy.contains('p', 'Other devices need the sign-in to be on.').should('be.visible');
    cy.contains(NEEDS_SIGN_IN).should('not.exist');
  });

  it('can still be turned off when it is on and no user is known', () => {
    installBridge({ otherDevices: { state: ON } });
    mount(null);
    toggle().should('be.checked').and('be.enabled').click();
    cy.get('@setOtherDevices').should('have.been.calledOnceWithExactly', false);
    toggle().should('not.be.checked');
  });

  it('turns on: asks the shell with true, shows what the shell answers (the addresses with their interface, the computer\'s name), and asks the state again after the change', () => {
    installBridge({ otherDevices: { turnedOn: ON } });
    mount();
    toggle().should('not.be.checked').click();
    cy.get('@setOtherDevices').should('have.been.calledOnceWithExactly', true);
    toggle().should('be.checked');
    cy.get('ul[aria-label="Addresses"] li').should('have.length', 2);
    cy.get('ul[aria-label="Addresses"] li').eq(0).should('contain.text', 'http://192.168.0.3:8000').and('contain.text', 'Ethernet');
    cy.get('ul[aria-label="Addresses"] li').eq(1).should('contain.text', 'http://[fd7a:115c:a1e0::1]:8000').and('contain.text', 'Tailscale');
    cy.get('ul[aria-label="Addresses"] li span.font-mono').first().should('have.text', 'http://192.168.0.3:8000');
    cy.contains('p', 'This computer\'s name works as well:').find('span.font-mono').should('have.text', 'http://anna-pc:8000');
    // Once when the section appeared, once after the change.
    cy.get('@getOtherDevices').its('callCount').should('equal', 2);
  });

  it('shows each warning, and the problem, as the shell\'s sentences and as text', () => {
    const state: OtherDevicesState = {
      ...ON,
      nameUrl: null,
      warnings: ['Another program is answering at http://10.0.0.9:8000. Do not sign in there.'],
      problem: 'The part of AIM that other devices connect through stopped, and AIM is starting it again.',
    };
    installBridge({ otherDevices: { state } });
    mount();
    cy.contains('p', 'Another program is answering at http://10.0.0.9:8000. Do not sign in there.').should('have.class', 'text-amber-700');
    cy.contains('p', 'The part of AIM that other devices connect through stopped, and AIM is starting it again.').should('have.class', 'text-red-700');
    cy.contains('This computer\'s name works').should('not.exist');
  });

  it('shows the sentence of an off that could not be saved, under a switch that reads off', () => {
    const sentence = 'Other devices are off now, but AIM could not save that: it will open to them again at its next start. Turn it off again then.';
    installBridge({ otherDevices: { state: { ...OFF, problem: sentence } } });
    mount();
    toggle().should('not.be.checked').and('be.enabled');
    cy.contains('p', sentence).should('have.class', 'text-red-700');
    cy.get('ul[aria-label="Addresses"]').should('not.exist');
  });

  it('asks again every 3 seconds while a problem is shown under an off switch, so a sentence that has become wrong goes', () => {
    cy.clock();
    const sentence = 'Other devices are off now, but AIM could not save that: it will open to them again at its next start. Turn it off again then.';
    const shell = installBridge({ otherDevices: { state: { ...OFF, problem: sentence } } });
    mount();
    cy.contains('p', sentence).should('be.visible');
    cy.get('@getOtherDevices').its('callCount').should('equal', 1);
    cy.tick(3000);
    cy.get('@getOtherDevices').its('callCount').should('equal', 2);
    // The shell saved the off meanwhile.
    cy.then(() => shell.say(OFF));
    cy.tick(3000);
    cy.contains(sentence).should('not.exist');
    // Nothing more to say: the asking stops.
    cy.get('@getOtherDevices').its('callCount').should('equal', 3);
    cy.tick(9000);
    cy.get('@getOtherDevices').its('callCount').should('equal', 3);
  });

  it('shows no problem line under a switch that is off and has nothing to say', () => {
    installBridge();
    mount();
    toggle().should('not.be.checked');
    cy.get('section#other-devices p.text-red-700').should('not.exist');
  });

  it('shows what is given as text, never as markup', () => {
    const state: OtherDevicesState = { ...ON, addresses: [{ url: 'http://10.0.0.2:8000', interface: '<img src=x onerror=alert(1)>' }], nameUrl: null, warnings: ['<b>bold</b>'], problem: '<script>alert(1)</script>' };
    installBridge({ otherDevices: { state } });
    mount();
    cy.contains('<img src=x onerror=alert(1)>').should('be.visible');
    cy.contains('<b>bold</b>').should('be.visible');
    cy.contains('<script>alert(1)</script>').should('be.visible');
    cy.get('section#other-devices img, section#other-devices b, section#other-devices script').should('not.exist');
  });

  it('shows the sentence of a refusal and leaves the switch as the shell last said it', () => {
    const shell = installBridge({ otherDevices: { turnedOn: ON, refuse: 'You chose to keep other devices off a moment ago. Try again in a minute.' } });
    mount();
    toggle().click();
    cy.get('[role="alert"]').should('have.text', 'You chose to keep other devices off a moment ago. Try again in a minute.');
    toggle().should('not.be.checked').and('be.enabled');
    cy.get('@getOtherDevices').its('callCount').should('equal', 2);
    // The next change starts clean.
    cy.then(() => shell.refuseWith(undefined));
    toggle().click();
    cy.get('[role="alert"]').should('not.exist');
    toggle().should('be.checked');
  });

  it('shows the sentence of a call that fails when the section asks for the state, and takes it away when the next ask works', () => {
    cy.clock();
    const shell = installBridge({ otherDevices: { state: ON } });
    mount();
    toggle().should('be.checked');
    cy.get('[role="alert"]').should('not.exist');
    cy.then(() => shell.failAskWith('AIM is not running.'));
    cy.tick(3000);
    cy.get('[role="alert"]').should('have.text', 'AIM is not running.');
    // The switch stays as the shell last said it.
    toggle().should('be.checked');
    cy.then(() => shell.failAskWith(undefined));
    cy.tick(3000);
    cy.get('[role="alert"]').should('not.exist');
  });

  it('asks the shell for the state every 3 seconds while the switch is on, and not while it is off', () => {
    cy.clock();
    installBridge({ otherDevices: { state: ON } });
    mount();
    cy.get('@getOtherDevices').its('callCount').should('equal', 1);
    cy.tick(2999);
    cy.get('@getOtherDevices').its('callCount').should('equal', 1);
    cy.tick(1);
    cy.get('@getOtherDevices').its('callCount').should('equal', 2);
    cy.tick(3000);
    cy.get('@getOtherDevices').its('callCount').should('equal', 3);
  });

  it('follows a change the shell reports on its own: an address that came, a warning that went', () => {
    cy.clock();
    const shell = installBridge({ otherDevices: { state: ON } });
    mount();
    cy.get('ul[aria-label="Addresses"] li').should('have.length', 2);
    cy.then(() => shell.say({ ...ON, addresses: [ON.addresses[0] as OtherDevicesState['addresses'][number]], nameUrl: null }));
    cy.tick(3000);
    cy.get('ul[aria-label="Addresses"] li').should('have.length', 1);
    cy.contains('This computer\'s name works').should('not.exist');
  });

  it('does not ask again while the switch is off', () => {
    cy.clock();
    installBridge();
    mount();
    cy.get('@getOtherDevices').its('callCount').should('equal', 1);
    cy.tick(9000);
    cy.get('@getOtherDevices').its('callCount').should('equal', 1);
  });

  it('stops asking once the section is gone', () => {
    cy.clock();
    installBridge({ otherDevices: { state: ON } });
    mount();
    cy.get('@getOtherDevices').its('callCount').should('equal', 1);
    cy.mount(<div>gone</div>);
    cy.tick(9000);
    cy.get('@getOtherDevices').its('callCount').should('equal', 1);
  });
});
