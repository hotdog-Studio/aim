import type { CardRules } from '@aim/core/rules';
import type { RulesContext } from '../../lib/types.ts';
import { RulesForm } from './RulesForm.tsx';

const context: RulesContext = {
  exporters: [
    { id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 0, folder_template: '{YYYY}/{YYYY}-{MM}-{DD}' },
    { id: 'photos', type: 'immich', name: 'Immich', enabled: true, order: 1 },
    { id: 'b2', type: 'rclone', name: 'B2', enabled: true, order: 2, path: 'b2:photos' },
    { id: 'bucket', type: 's3', name: 'S3', enabled: true, order: 3 },
  ],
  transforms: [{ id: 'heic', type: 'heic-to-jpeg', name: 'HEIC to JPEG', enabled: true, order: 0 }],
  general: { auto_import: true, require_dcim: false, extensions: 'jpg,arw,mp4' },
};

const PATCH = { method: 'PATCH', pathname: '/api/volumes/v1' };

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
    cy.contains('legend', 'Exporters').parent().should('contain.text', 'inherits: all enabled');
    cy.contains('legend', 'Transforms').parent().should('contain.text', 'inherits: all enabled');
    cy.contains('label', 'NAS').find('input[type=checkbox]').should('not.be.checked');
    cy.contains('label', 'HEIC to JPEG').find('input[type=checkbox]').should('not.be.checked');
    cy.get('input[placeholder="inherits: {YYYY}/{YYYY}-{MM}-{DD}"]').should('have.value', '').and('have.class', 'font-mono');
    cy.contains('label', 'NAS · Folder template').find('input').should('have.attr', 'placeholder', 'inherits: {YYYY}/{YYYY}-{MM}-{DD}');
    cy.contains('label', 'Immich · Album template').find('input').should('have.attr', 'placeholder', 'inherits: (default)');
    cy.contains('label', 'B2 · Path').find('input').should('have.attr', 'placeholder', 'inherits: b2:photos');
    cy.contains('S3 ·').should('not.exist'); // a type with no override offers no field
    cy.contains('label', 'Auto-import').find('select').should('have.value', 'inherit').find('option:selected').should('have.text', 'inherits: on');
    cy.contains('label', 'Require DCIM').find('select').should('have.value', 'inherit').find('option:selected').should('have.text', 'inherits: off');
    cy.contains('label', 'Extensions').find('input').should('have.attr', 'placeholder', 'inherits: jpg,arw,mp4');
    cy.contains('label', 'Clock offset').find('input').should('have.attr', 'placeholder', '+1h');
    cy.contains('e.g. +1h, -30m, +90s').should('be.visible');
  });

  it('leaves out the transforms when none is enabled', () => {
    mountForm(null, { ...context, transforms: [] });
    cy.contains('Exporters').should('be.visible');
    cy.contains('Transforms').should('not.exist');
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
    cy.contains('label', 'NAS').find('input[type=checkbox]').check();
    cy.contains('legend', 'Exporters').parent().should('not.contain.text', 'inherits: all enabled');
    cy.contains('legend', 'Transforms').parent().should('contain.text', 'inherits: all enabled');
    cy.contains('label', 'Auto-import').find('select').select('off');
    cy.contains('button', 'Save').click();
    cy.wait('@patch').its('request.body').should('deep.equal', { rules: { exporters: ['nas'], auto_import: false } });
    cy.get('@saved').should('have.been.calledOnceWithExactly', { exporters: ['nas'], auto_import: false });
  });

  it('sends overrides, transforms, extensions and offset trimmed, in pipeline order, and nothing left blank', () => {
    cy.intercept(PATCH, { body: { id: 'v1' } }).as('patch');
    mountForm();
    cy.contains('label', 'B2').find('input[type=checkbox]').check();
    cy.contains('label', 'NAS').find('input[type=checkbox]').check();
    cy.contains('label', 'HEIC to JPEG').find('input[type=checkbox]').check();
    cy.contains('label', 'NAS · Folder template').find('input').type('  Drone/{{}YYYY}  ');
    cy.contains('label', 'Immich · Album template').find('input').type('   ');
    cy.contains('label', 'B2 · Path').find('input').type('b2:drone');
    cy.contains('label', 'Require DCIM').find('select').select('on');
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
    cy.contains('label', 'Require DCIM').find('select').should('have.value', 'on');
    cy.contains('label', 'Extensions').find('input').should('have.value', 'wav');
    cy.contains('label', 'Clock offset').find('input').should('have.value', '+1h');
    cy.contains('button', 'Save').click();
    cy.wait('@patch').its('request.body').should('deep.equal', { rules });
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
    cy.contains('label', 'NAS').find('input[type=checkbox]').check();
    cy.contains('button', 'Save').click();
    cy.wait('@patch');
    cy.get('[role=alert] li').then((items) => {
      expect([...items].map((li) => li.textContent)).to.deep.equal(['Exporter "nas" no longer exists', 'extensions: Too long']);
    });
    cy.get('@saved').should('not.have.been.called');
    cy.contains('Saved').should('not.exist');
  });

  it('shows a refusal without field errors as its message', () => {
    cy.intercept(PATCH, { statusCode: 404, body: { error: 'Unknown card v1' } }).as('patch');
    mountForm();
    cy.contains('button', 'Save').click();
    cy.wait('@patch');
    cy.get('[role=alert]').should('have.text', 'Unknown card v1');
  });

  it('puts the volume id through encodeURIComponent', () => {
    cy.intercept({ method: 'PATCH', url: /\/api\/volumes\// }, { body: {} }).as('patch');
    cy.mount(<RulesForm volumeId="SD 1/2" rules={null} context={context} onSaved={cy.stub()} />);
    cy.contains('button', 'Save').click();
    cy.wait('@patch').its('request.url').should('match', /\/api\/volumes\/SD%201%2F2$/);
  });
});
