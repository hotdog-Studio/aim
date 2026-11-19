// A stand-in for the desktop app's bridge, `window.aimDesktop` (design 6.5), for the component specs: the page is mounted in an ordinary
// browser, so the shell's preload is not there and a spec sets the object itself. Each picker is a stub that answers with what the spec
// says the "user" chose in the system's dialog, so what the page asks of the dialog can be read back. The four calls that tell the shell what is
// going on (design 6.6) are stubs too: `@notify`, `@setUnread`, `@deviceAttached` and `@setActivity` record what the page passed.

import type { AimDesktop } from '../../src/lib/desktop.ts';

const holder = (win: Window): { aimDesktop?: unknown } => win as unknown as { aimDesktop?: unknown };

export interface StandInOptions {
  /** What the folder dialog answers: the folder chosen, or `null` for a cancel. */
  folder?: string | null;
  /** What the file dialog answers: the file chosen, or `null` for a cancel. */
  file?: string | null;
  /** The sentence the shell gave for under the import folder (D119), or `null`. */
  note?: string | null;
  /** The pickers fail instead (the dialog could not be opened). */
  fail?: boolean;
}

/** Puts a bridge on the page's window; its pickers are the stubs `@pickFolder` and `@pickFile`. */
export function installBridge(options: StandInOptions = {}): void {
  const { folder = null, file = null, note = null, fail = false } = options;
  const pickFolder = cy.stub().as('pickFolder');
  const pickFile = cy.stub().as('pickFile');
  if (fail) {
    pickFolder.rejects(new Error('AIM could not open the dialog'));
    pickFile.rejects(new Error('AIM could not open the dialog'));
  } else {
    pickFolder.resolves(folder);
    pickFile.resolves(file);
  }
  const bridge: AimDesktop = {
    version: '1.19.0',
    platform: 'win32',
    importFolderNote: note,
    getSettings: cy.stub().resolves({ webPort: 8000, workerPort: 8001, startAtSignIn: false, openOnCard: true, network: false, trayHintShown: false }) as AimDesktop['getSettings'],
    setSettings: cy.stub().rejects(new Error('not used here')) as AimDesktop['setSettings'],
    pickFolder: pickFolder as unknown as AimDesktop['pickFolder'],
    pickFile: pickFile as unknown as AimDesktop['pickFile'],
    ...tellStubs(),
  };
  cy.window().then((win) => {
    holder(win).aimDesktop = bridge;
  });
}

/** The four calls that tell the shell what is going on, as stubs the spec reads back by their aliases. */
function tellStubs(): Pick<AimDesktop, 'notify' | 'setUnread' | 'deviceAttached' | 'setActivity'> {
  return {
    notify: cy.stub().as('notify') as unknown as AimDesktop['notify'],
    setUnread: cy.stub().as('setUnread') as unknown as AimDesktop['setUnread'],
    deviceAttached: cy.stub().as('deviceAttached') as unknown as AimDesktop['deviceAttached'],
    setActivity: cy.stub().as('setActivity') as unknown as AimDesktop['setActivity'],
  };
}

/** A bridge whose folder dialog stays open until the spec calls the returned `close` with the answer. */
export function installHeldBridge(): { close(answer: string | null): void } {
  let close: (answer: string | null) => void = () => undefined;
  const pickFolder = cy.stub().as('pickFolder').callsFake(
    () =>
      new Promise<string | null>((resolve) => {
        close = resolve;
      }),
  );
  const bridge = {
    version: '1.19.0',
    platform: 'win32',
    importFolderNote: null,
    getSettings: cy.stub().rejects(new Error('not used here')),
    setSettings: cy.stub().rejects(new Error('not used here')),
    pickFolder,
    pickFile: cy.stub().as('pickFile').resolves(null),
    ...tellStubs(),
  };
  cy.window().then((win) => {
    holder(win).aimDesktop = bridge;
  });
  return { close: (answer) => close(answer) };
}

/** Takes the bridge off the page's window: the next mount is a browser's. */
export function removeBridge(): void {
  cy.window().then((win) => {
    delete holder(win).aimDesktop;
  });
}
