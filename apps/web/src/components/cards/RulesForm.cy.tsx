import type { CardRules } from '@aim/core/rules';
import type { RulesContext } from '../../lib/types.ts';
import { RulesForm } from './RulesForm.tsx';

const context: RulesContext = {
  exporters: [
    { id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 0, folder_template: '{YYYY}/{YYYY}-{MM}-{DD}' },
    { id: 'photos', type: 'immich', name: 'Immich', enabled: true, order: 1 },
    { id: 'b2', type: 'rclone', name: 'B2', enabled: true, order: 2, path: 'b2:photos' },
    { id: 'bucket', type: 's3', name: 'S3', enabled: true, order: 3 },
    { id: 'cold', type: 'rclone', name: 'Cold', enabled: false, order: 4, path: 'b2:cold' },
  ],
  transforms: [
    { id: 'heic', type: 'heic-to-jpeg', name: 'HEIC to JPEG', enabled: true, order: 0 },
    { id: 'dng', type: 'dng', name: 'DNG', enabled: false, order: 1 },
  ],
  general: { auto_import: true, require_dcim: false, extensions: 'jpg,arw,mp4' },
};

const exportersBox = () => cy.contains('legend', 'Exporters').parent();
const transformsBox = () => cy.contains('legend', 'Transforms').parent();

const GLOBAL = 'Use the global list';
const globalToggle = (box: () => Cypress.Chainable<JQuery<HTMLElement>>) => box().contains('label', GLOBAL).find('input[type=checkbox]');
const NO_EXPORTERS = 'None: this card is not imported (it waits with "No exporters enabled").';
const NO_TRANSFORMS = 'None: no transforms run for this card.';

const PATCH = { method: 'PATCH', pathname: '/api/volumes/v1' };

/** Takes a card's exporters off the global list and leaves only NAS ticked. */
function ownExportersNasOnly(): void {
  globalToggle(exportersBox).uncheck();
  for (const name of ['Immich', 'B2', 'S3']) cy.contains('label', new RegExp(`^${name}$`)).find('input[type=checkbox]').uncheck();
}

function mountForm(rules: CardRules | null = null, ctx: RulesContext = context): void {
  cy.mount(<RulesForm volumeId="v1" rules={rules} context={ctx} onSaved={cy.stub().as('saved')} />);
}

/** Spies on the page's own fetch: a request the form never makes is then provably absent (no race, no wait). */
function spyFetch(): void {
  cy.window().then((win) => {
    cy.spy(win, 'fetch').as('fetch');
  });
}

describe('<RulesForm>', () => {
  it('shows what every field inherits', () => {
    mountForm();
    globalToggle(exportersBox).should('be.checked');
    globalToggle(transformsBox).should('be.checked');
    exportersBox().should('not.contain.text', 'inherits: all enabled').and('not.contain.text', 'None:');
    transformsBox().should('not.contain.text', 'inherits: all enabled').and('not.contain.text', 'None:');
    // Using the global list the boxes show it: every enabled instance ticked, greyed; a disabled one unticked, still marked.
    cy.contains('label', 'NAS').find('input[type=checkbox]').should('be.checked').and('be.disabled');
    cy.contains('label', 'HEIC to JPEG').find('input[type=checkbox]').should('be.checked').and('be.disabled');
    cy.contains('label', 'Cold (disabled)').find('input[type=checkbox]').should('not.be.checked').and('be.disabled');
    cy.contains('label', 'DNG (disabled)').find('input[type=checkbox]').should('not.be.checked').and('be.disabled');
    // Disabled instances still offer their override fields (R82).
    cy.contains('label', 'Cold (disabled) · Path').find('input').should('have.attr', 'placeholder', 'inherits: b2:cold');
    cy.contains('removed on save').should('not.exist');
    cy.get('input[placeholder="inherits: {YYYY}/{YYYY}-{MM}-{DD}"]').should('have.value', '').and('have.class', 'font-mono');
    cy.contains('label', 'NAS · Folder template').find('input').should('have.attr', 'placeholder', 'inherits: {YYYY}/{YYYY}-{MM}-{DD}');
    cy.contains('label', 'Immich · Album template').find('input').should('have.attr', 'placeholder', 'inherits: (default)');
    cy.contains('label', 'B2 · Path').find('input').should('have.attr', 'placeholder', 'inherits: b2:photos');
    cy.contains('S3 ·').should('not.exist'); // a type with no override offers no field
    cy.contains('label', 'Auto-import').find('select').should('have.value', 'inherit').find('option:selected').should('have.text', 'inherits: on');
    cy.contains('label', 'Only camera folders').find('select').should('have.value', 'inherit').find('option:selected').should('have.text', 'inherits: off');
    cy.contains('label', 'Extensions').find('input').should('have.attr', 'placeholder', 'inherits: jpg,arw,mp4');
    cy.contains('label', 'Clock offset').find('input').should('have.attr', 'placeholder', '+1h');
    cy.contains('e.g. +1h, -30m, +90s').should('be.visible');
  });

  it('leaves out the transforms when there are none, unless the rules name one', () => {
    mountForm(null, { ...context, transforms: [] });
    cy.contains('Exporters').should('be.visible');
    cy.contains('Transforms').should('not.exist');
    mountForm({ transforms: ['old'] }, { ...context, transforms: [] });
    transformsBox().should('contain.text', 'removed on save: old');
  });

  it('keeps rules that name disabled instances through a save of another field (R82)', () => {
    const rules: CardRules = {
      exporters: ['nas', 'cold'],
      transforms: ['dng'],
      exporter_overrides: { cold: { path: 'b2:cold/drone' } },
    };
    cy.intercept(PATCH, { body: { id: 'v1' } }).as('patch');
    mountForm(rules);
    globalToggle(exportersBox).should('not.be.checked');
    globalToggle(transformsBox).should('not.be.checked');
    cy.contains('label', 'Cold (disabled)').find('input[type=checkbox]').should('be.checked').and('be.enabled');
    cy.contains('label', 'DNG (disabled)').find('input[type=checkbox]').should('be.checked').and('be.enabled');
    cy.contains('label', 'Cold (disabled) · Path').find('input').should('have.value', 'b2:cold/drone');
    cy.contains('label', 'Clock offset').find('input').type('+1h');
    cy.contains('button', 'Save').click();
    cy.wait('@patch').its('request.body').should('deep.equal', { rules: { ...rules, clock_offset: '+1h' } });
  });

  it('treats a disabled instance checked alone as a choice, not as inherit', () => {
    cy.intercept(PATCH, { body: { id: 'v1' } }).as('patch');
    mountForm();
    globalToggle(exportersBox).uncheck();
    for (const name of ['NAS', 'Immich', 'B2', 'S3']) cy.contains('label', new RegExp(`^${name}$`)).find('input[type=checkbox]').uncheck();
    cy.contains('label', 'Cold (disabled)').find('input[type=checkbox]').should('be.enabled').check();
    exportersBox().should('not.contain.text', 'None:');
    cy.contains('button', 'Save').click();
    cy.wait('@patch').its('request.body').should('deep.equal', { rules: { exporters: ['cold'] } });
  });

  it('lists stored ids the settings no longer hold as removed on save, and drops them', () => {
    cy.intercept(PATCH, { body: { id: 'v1' } }).as('patch');
    mountForm({
      exporters: ['gone', 'nas'],
      transforms: ['old'],
      exporter_overrides: { gone: { path: 'b2:x' }, lost: { folder_template: 'y' }, nas: { folder_template: 'Drone' } },
    });
    exportersBox().should('contain.text', 'removed on save: gone, lost');
    transformsBox().should('contain.text', 'removed on save: old').and('contain.text', NO_TRANSFORMS);
    cy.contains('button', 'Save').click();
    cy.wait('@patch')
      .its('request.body')
      .should('deep.equal', { rules: { exporters: ['nas'], transforms: [], exporter_overrides: { nas: { folder_template: 'Drone' } } } });
    cy.contains('removed on save').should('not.exist');
  });

  it('opens a stored empty list with the global list off and nothing ticked, and saves it as empty', () => {
    cy.intercept(PATCH, { body: { id: 'v1' } }).as('patch');
    mountForm({ exporters: [], transforms: [], auto_import: false });
    globalToggle(exportersBox).should('not.be.checked');
    globalToggle(transformsBox).should('not.be.checked');
    exportersBox().find('input[type=checkbox]').not(':first').each(($box) => {
      cy.wrap($box).should('not.be.checked').and('be.enabled');
    });
    exportersBox().should('contain.text', NO_EXPORTERS);
    transformsBox().should('contain.text', NO_TRANSFORMS);
    cy.contains('label', 'NAS').find('input[type=checkbox]').check();
    exportersBox().should('not.contain.text', 'None:');
    cy.contains('label', 'NAS').find('input[type=checkbox]').uncheck();
    exportersBox().should('contain.text', NO_EXPORTERS);
    cy.contains('button', 'Save').click();
    cy.wait('@patch').its('request.body').should('deep.equal', { rules: { exporters: [], transforms: [], auto_import: false } });
    exportersBox().should('contain.text', NO_EXPORTERS);
    globalToggle(exportersBox).should('not.be.checked');
  });

  it('starts the card’s own list from what the global list runs when the toggle goes off', () => {
    cy.intercept(PATCH, { body: { id: 'v1' } }).as('patch');
    mountForm();
    globalToggle(exportersBox).uncheck();
    for (const name of ['NAS', 'Immich', 'B2', 'S3']) cy.contains('label', new RegExp(`^${name}$`)).find('input[type=checkbox]').should('be.checked').and('be.enabled');
    cy.contains('label', 'Cold (disabled)').find('input[type=checkbox]').should('not.be.checked').and('be.enabled');
    globalToggle(transformsBox).uncheck();
    cy.contains('label', 'HEIC to JPEG').find('input[type=checkbox]').should('be.checked').and('be.enabled');
    cy.contains('label', 'DNG (disabled)').find('input[type=checkbox]').should('not.be.checked').and('be.enabled');
    exportersBox().should('not.contain.text', 'None:');
    cy.contains('button', 'Save').click();
    cy.wait('@patch')
      .its('request.body')
      .should('deep.equal', { rules: { exporters: ['nas', 'photos', 'b2', 'bucket'], transforms: ['heic'] } });
  });

  it('saves an empty list when every exporter is unticked, and says what that means', () => {
    cy.intercept(PATCH, { body: { id: 'v1' } }).as('patch');
    mountForm();
    globalToggle(exportersBox).uncheck();
    for (const name of ['NAS', 'Immich', 'B2', 'S3']) cy.contains('label', new RegExp(`^${name}$`)).find('input[type=checkbox]').uncheck();
    exportersBox().should('contain.text', NO_EXPORTERS);
    transformsBox().should('not.contain.text', 'None:');
    cy.contains('button', 'Save').click();
    cy.wait('@patch').its('request.body').should('deep.equal', { rules: { exporters: [] } });
    cy.get('@saved').should('have.been.calledOnceWithExactly', { exporters: [] });
    exportersBox().should('contain.text', NO_EXPORTERS);
    globalToggle(exportersBox).should('not.be.checked');
  });

  it('saves an empty list when every transform is unticked, and says what that means', () => {
    cy.intercept(PATCH, { body: { id: 'v1' } }).as('patch');
    mountForm();
    globalToggle(transformsBox).uncheck();
    cy.contains('label', 'HEIC to JPEG').find('input[type=checkbox]').uncheck();
    transformsBox().should('contain.text', NO_TRANSFORMS);
    exportersBox().should('not.contain.text', 'None:');
    cy.contains('button', 'Save').click();
    cy.wait('@patch').its('request.body').should('deep.equal', { rules: { transforms: [] } });
    cy.get('@saved').should('have.been.calledOnceWithExactly', { transforms: [] });
  });

  it('drops the card’s own list when the global list goes back on, and saves rules: null', () => {
    cy.intercept(PATCH, { body: { id: 'v1', rules: null } }).as('patch');
    mountForm({ exporters: ['nas'], transforms: [] });
    globalToggle(exportersBox).should('not.be.checked');
    globalToggle(exportersBox).check();
    globalToggle(transformsBox).check();
    cy.contains('label', 'NAS').find('input[type=checkbox]').should('be.checked').and('be.disabled');
    cy.contains('label', 'Immich').find('input[type=checkbox]').should('be.checked').and('be.disabled');
    cy.contains('label', 'HEIC to JPEG').find('input[type=checkbox]').should('be.checked').and('be.disabled');
    exportersBox().should('not.contain.text', 'None:');
    transformsBox().should('not.contain.text', 'None:');
    cy.contains('button', 'Save').click();
    cy.wait('@patch').its('request.body').should('deep.equal', { rules: null });
    globalToggle(exportersBox).should('be.checked');
    // Off again starts from the global list, not from the list that was dropped.
    globalToggle(exportersBox).uncheck();
    cy.contains('label', 'Immich').find('input[type=checkbox]').should('be.checked');
  });

  it('keeps the transforms section on screen for a card whose own list is empty, though no transform exists', () => {
    mountForm({ transforms: [] }, { ...context, transforms: [] });
    globalToggle(transformsBox).should('not.be.checked');
    cy.contains(NO_TRANSFORMS).should('be.visible');
  });

  it('saves rules: null when everything inherits', () => {
    cy.intercept(PATCH, { body: { id: 'v1', rules: null } }).as('patch');
    mountForm();
    cy.contains('button', 'Save').click();
    cy.wait('@patch').its('request.body').should('deep.equal', { rules: null });
    cy.get('@saved').should('have.been.calledOnceWithExactly', null);
    cy.contains('Saved').should('be.visible');
  });

  it('saves only what was chosen: exporter nas and auto-import off', () => {
    cy.intercept(PATCH, { body: { id: 'v1' } }).as('patch');
    mountForm();
    ownExportersNasOnly();
    globalToggle(transformsBox).should('be.checked');
    cy.contains('label', 'Auto-import').find('select').select('off');
    cy.contains('button', 'Save').click();
    cy.wait('@patch').its('request.body').should('deep.equal', { rules: { exporters: ['nas'], auto_import: false } });
    cy.get('@saved').should('have.been.calledOnceWithExactly', { exporters: ['nas'], auto_import: false });
  });

  it('sends overrides, transforms, extensions and offset trimmed, in pipeline order, and nothing left blank', () => {
    cy.intercept(PATCH, { body: { id: 'v1' } }).as('patch');
    mountForm();
    globalToggle(exportersBox).uncheck();
    cy.contains('label', /^Immich$/).find('input[type=checkbox]').uncheck();
    cy.contains('label', /^S3$/).find('input[type=checkbox]').uncheck();
    globalToggle(transformsBox).uncheck();
    cy.contains('label', 'NAS · Folder template').find('input').type('  Drone/{{}YYYY}  ');
    cy.contains('label', 'Immich · Album template').find('input').type('   ');
    cy.contains('label', 'B2 · Path').find('input').type('b2:drone');
    cy.contains('label', 'Only camera folders').find('select').select('on');
    cy.contains('label', 'Extensions').find('input').type(' jpg,wav ');
    cy.contains('label', 'Clock offset').find('input').type(' -30m ');
    cy.contains('button', 'Save').click();
    cy.wait('@patch')
      .its('request.body')
      .should('deep.equal', {
        rules: {
          exporters: ['nas', 'b2'],
          transforms: ['heic'],
          exporter_overrides: { nas: { folder_template: 'Drone/{YYYY}' }, b2: { path: 'b2:drone' } },
          require_dcim: true,
          extensions: 'jpg,wav',
          clock_offset: '-30m',
        },
      });
  });

  it('starts from the card’s rules, and saves them unchanged', () => {
    const rules: CardRules = {
      exporters: ['photos'],
      exporter_overrides: { photos: { album_template: '{date} DJI' } },
      auto_import: false,
      require_dcim: true,
      extensions: 'wav',
      clock_offset: '+1h',
    };
    cy.intercept(PATCH, { body: { id: 'v1' } }).as('patch');
    mountForm(rules);
    cy.contains('label', 'Immich').find('input[type=checkbox]').should('be.checked');
    cy.contains('label', 'NAS').find('input[type=checkbox]').should('not.be.checked');
    cy.contains('label', 'Immich · Album template').find('input').should('have.value', '{date} DJI');
    cy.contains('label', 'Auto-import').find('select').should('have.value', 'off');
    cy.contains('label', 'Only camera folders').find('select').should('have.value', 'on');
    cy.contains('label', 'Extensions').find('input').should('have.value', 'wav');
    cy.contains('label', 'Clock offset').find('input').should('have.value', '+1h');
    cy.contains('button', 'Save').click();
    cy.wait('@patch').its('request.body').should('deep.equal', { rules });
  });

  it('offers a Media server instance the folder template override, and saves it (D20)', () => {
    const media: RulesContext = {
      ...context,
      exporters: [{ id: 'jelly', type: 'media_server', name: 'Jellyfin', enabled: true, order: 0, folder_template: 'Videos/{YYYY}' }],
    };
    cy.intercept(PATCH, { body: { id: 'v1' } }).as('patch');
    mountForm(null, media);
    cy.contains('label', 'Jellyfin · Folder template').find('input').should('have.value', '').and('have.attr', 'placeholder', 'inherits: Videos/{YYYY}');
    cy.contains('label', 'Jellyfin · Folder template').find('input').type('Drone/{{}YYYY}');
    cy.contains('button', 'Save').click();
    cy.wait('@patch')
      .its('request.body')
      .should('deep.equal', { rules: { exporter_overrides: { jelly: { folder_template: 'Drone/{YYYY}' } } } });
  });

  it('refuses a malformed clock offset under the field and sends nothing', () => {
    mountForm();
    spyFetch();
    cy.contains('label', 'Clock offset').find('input').type('abc');
    cy.contains('button', 'Save').click();
    cy.contains('Use a value like +1h, -30m or +90s').should('be.visible');
    cy.get('@fetch').should('not.have.been.called');
    cy.get('@saved').should('not.have.been.called');
  });

  it('lists the reasons the server refused the rules under the form', () => {
    cy.intercept(PATCH, {
      statusCode: 400,
      body: {
        errors: [
          { path: 'rules', message: 'Exporter "nas" no longer exists' },
          { path: 'rules.extensions', message: 'Too long' },
        ],
      },
    }).as('patch');
    mountForm();
    ownExportersNasOnly();
    cy.contains('button', 'Save').click();
    cy.wait('@patch');
    cy.get('[role=alert] li').then((items) => {
      expect([...items].map((li) => li.textContent)).to.deep.equal(['Exporter "nas" no longer exists', 'extensions: Too long']);
    });
    cy.get('@saved').should('not.have.been.called');
    cy.contains('Saved').should('not.exist');
  });

  // axe's `listitem` rule: a `role` on the `<ul>` replaced its list role, so its `<li>`s sat in no list (the showcase's cards/rules-error).
  for (const scheme of ['light', 'dark'] as const) {
    it(`passes axe with the reasons the server refused the rules, ${scheme}`, () => {
      cy.intercept(PATCH, {
        statusCode: 400,
        body: { errors: [{ path: 'rules', message: 'Exporter "nas" no longer exists' }, { path: 'rules.extensions', message: 'Too long' }] },
      }).as('patch');
      cy.emulateColorScheme(scheme);
      mountForm();
      ownExportersNasOnly();
      cy.contains('button', 'Save').click();
      cy.wait('@patch');
      cy.get('[role=alert]').should('contain.text', 'Too long');
      cy.get('[role=alert] li').should('have.length', 2);
      cy.checkA11y();
    });
  }

  for (const scheme of ['light', 'dark'] as const) {
    it(`passes axe with the global list in use and with the card’s own list empty, ${scheme}`, () => {
      cy.emulateColorScheme(scheme);
      mountForm();
      cy.contains('label', 'NAS').find('input[type=checkbox]').should('be.disabled');
      cy.checkA11y();
      mountForm({ exporters: [], transforms: [] });
      exportersBox().should('contain.text', NO_EXPORTERS);
      cy.checkA11y();
    });
  }

  it('shows a refusal without field errors as its message', () => {
    cy.intercept(PATCH, { statusCode: 404, body: { error: 'Unknown card v1' } }).as('patch');
    mountForm();
    cy.contains('button', 'Save').click();
    cy.wait('@patch');
    cy.get('[role=alert]').should('have.text', 'Unknown card v1');
  });

  it('takes "Saved" away at the next edit', () => {
    cy.intercept(PATCH, { body: { id: 'v1' } }).as('patch');
    cy.clock(Date.now(), ['setTimeout', 'clearTimeout']); // "Saved" stays until the edit, not 3 s
    mountForm();
    ownExportersNasOnly();
    cy.contains('button', 'Save').click();
    cy.wait('@patch');
    cy.contains('output', 'Saved').should('be.visible');
    cy.contains('label', 'Extensions').find('input').type('jpg');
    cy.contains('output', 'Saved').should('not.exist');
  });

  it('keeps an edit made while the save is in flight, with no "Saved" beside it', () => {
    cy.intercept(PATCH, { delay: 500, body: { id: 'v1' } }).as('patch');
    mountForm();
    ownExportersNasOnly();
    cy.contains('button', 'Save').click();
    cy.contains('button', 'Save').should('have.attr', 'aria-busy', 'true');
    cy.contains('label', 'Clock offset').find('input').type('+1h');
    cy.wait('@patch').its('request.body').should('deep.equal', { rules: { exporters: ['nas'] } });
    cy.contains('button', 'Save').should('not.have.attr', 'aria-busy');
    cy.contains('label', 'Clock offset').find('input').should('have.value', '+1h');
    cy.contains('label', 'NAS').find('input[type=checkbox]').should('be.checked');
    cy.contains('output', 'Saved').should('not.exist');
    cy.get('@saved').should('have.been.calledOnceWithExactly', { exporters: ['nas'] });
  });

  it('puts the volume id through encodeURIComponent', () => {
    cy.intercept({ method: 'PATCH', url: /\/api\/volumes\// }, { body: {} }).as('patch');
    cy.mount(<RulesForm volumeId="SD 1/2" rules={null} context={context} onSaved={cy.stub()} />);
    cy.contains('button', 'Save').click();
    cy.wait('@patch').its('request.url').should('match', /\/api\/volumes\/SD%201%2F2$/);
  });
});

describe('<RulesForm> after import (a drop folder card, Task 137)', () => {
  const DROP = { method: 'PATCH', pathname: '/api/volumes/drop-phone' };
  const mountDrop = (rules: CardRules | null = null): void => {
    cy.mount(<RulesForm volumeId="drop-phone" rules={rules} context={context} onSaved={cy.stub().as('saved')} />);
  };

  it('offers After import on a drop card only: inherit, keep, move, delete', () => {
    mountDrop();
    cy.contains('label', 'After import').find('select').should('have.value', 'inherit');
    cy.contains('label', 'After import')
      .find('option')
      .then((options) => [...options].map((o) => [o.getAttribute('value'), o.textContent]))
      .should('deep.equal', [
        ['inherit', "inherits: the folder's setting"],
        ['keep', 'keep'],
        ['move', 'move'],
        ['delete', 'delete'],
      ]);
    cy.contains('mounted read-write').should('be.visible');
    cy.contains('every enabled destination that keeps a copy').should('be.visible');
  });

  it('has no After import on any other card', () => {
    mountForm();
    cy.contains('After import').should('not.exist');
  });

  it('saves the choice as the rule, and nothing for inherit', () => {
    cy.intercept(DROP, { body: { id: 'drop-phone' } }).as('patch');
    mountDrop();
    cy.contains('label', 'After import').find('select').select('move');
    cy.contains('button', 'Save').click();
    cy.wait('@patch').its('request.body').should('deep.equal', { rules: { after_import: 'move' } });
    cy.contains('label', 'After import').find('select').select('inherit');
    cy.contains('button', 'Save').click();
    cy.wait('@patch').its('request.body').should('deep.equal', { rules: null });
  });

  it('starts from the card’s rule', () => {
    mountDrop({ after_import: 'delete' });
    cy.contains('label', 'After import').find('select').should('have.value', 'delete');
  });

  it('shows the worker’s refusal of a read-only folder under the form', () => {
    const message = 'The drop folder is read-only; mount it read-write, or keep "after import" at keep';
    cy.intercept(DROP, { statusCode: 400, body: { errors: [{ path: 'rules', message }] } }).as('patch');
    mountDrop();
    cy.contains('label', 'After import').find('select').select('delete');
    cy.contains('button', 'Save').click();
    cy.wait('@patch');
    cy.get('[role=alert]').should('contain.text', message);
    cy.get('@saved').should('not.have.been.called');
  });
});
