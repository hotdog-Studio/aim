import type { DirectoryHandle } from './entries.ts';
import { idbKeptFolders } from './kept-folders.ts';
import type { KeptFolder, KeptFolders } from './kept-folders.ts';

// The IndexedDB implementation, run in the browser the component specs run in. A real handle cannot be
// made without a user's click, so a plain structured-clonable object stands in for one: IndexedDB stores
// it the same way, and what comes back is a copy, as a real handle's would be.
const handleOf = (name: string): DirectoryHandle => ({ kind: 'directory', name }) as unknown as DirectoryHandle;

/** Every record forgotten, so each case starts from an empty store (the database itself stays open in the page). */
function empty(folders: KeptFolders): Cypress.Chainable {
  return cy.then(async () => {
    for (const folder of await folders.list()) await folders.forget(folder.id);
  });
}

describe('idbKeptFolders', () => {
  let folders: KeptFolders;

  beforeEach(() => {
    folders = idbKeptFolders();
    empty(folders);
  });

  it('keeps a folder in the aim-upload database, store folders, keyed by id', () => {
    cy.then(() => folders.keep(handleOf('Trip'))).then((kept: KeptFolder) => {
      expect(kept).to.deep.include({ name: 'Trip', lastSent: null });
      expect(kept.id).to.match(/^[0-9a-f-]{36}$/);
    });
    cy.then(
      () =>
        new Promise<{ keyPath: string | string[] | null; stores: string[]; name: string }>((resolve, reject) => {
          const open = indexedDB.open('aim-upload');
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const db = open.result;
            const store = db.transaction('folders').objectStore('folders');
            const answer = { keyPath: store.keyPath, stores: [...db.objectStoreNames], name: db.name };
            db.close();
            resolve(answer);
          };
        }),
    ).then((raw) => {
      expect(raw).to.deep.equal({ keyPath: 'id', stores: ['folders'], name: 'aim-upload' });
    });
  });

  it('lists what was kept, in the order it was kept, from a second instance (it is the browser that keeps it)', () => {
    cy.then(async () => {
      await folders.keep(handleOf('A'));
      await new Promise((resolve) => setTimeout(resolve, 5)); // keptAt is the order: ISO times a millisecond or more apart
      await folders.keep(handleOf('B'));
    });
    cy.then(() => idbKeptFolders().list()).then((listed: KeptFolder[]) => {
      expect(listed.map((f) => f.name)).to.deep.equal(['A', 'B']);
      expect(listed[0]!.handle).to.deep.equal({ kind: 'directory', name: 'A' });
    });
  });

  it('touch stamps lastSent on that folder only', () => {
    let aId = '';
    cy.then(async () => {
      aId = (await folders.keep(handleOf('A'))).id;
      await folders.keep(handleOf('B'));
      await folders.touch(aId);
    });
    cy.then(() => folders.list()).then((listed: KeptFolder[]) => {
      const sent = Object.fromEntries(listed.map((f) => [f.name, f.lastSent]));
      // eslint-disable-next-line sonarjs/prefer-specific-assertions -- chai's null matcher is an expression statement the lint rule refuses
      expect(sent.B).to.equal(null); // NOSONAR S5906: chai's null matcher is an expression statement the lint rule refuses
      expect(Date.parse(sent.A!)).to.be.greaterThan(Date.parse(listed.find((f) => f.name === 'A')!.keptAt) - 1);
    });
  });

  it('touch of an id that is not kept adds nothing', () => {
    cy.then(() => folders.touch('nope'));
    cy.then(() => folders.list()).then((listed: KeptFolder[]) => {
      expect(listed).to.have.length(0);
    });
  });

  it('forget removes the record and leaves the others', () => {
    let aId = '';
    cy.then(async () => {
      aId = (await folders.keep(handleOf('A'))).id;
      await folders.keep(handleOf('B'));
      await folders.forget(aId);
    });
    cy.then(() => folders.list()).then((listed: KeptFolder[]) => {
      expect(listed.map((f) => f.name)).to.deep.equal(['B']);
    });
  });
});
