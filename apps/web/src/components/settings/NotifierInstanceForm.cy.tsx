import { useState } from 'react';
import { DEFAULT_BODY, DEFAULT_TITLE } from '@aim/core/notifications';
import type { PluginDescription } from '@aim/core/plugins';
import type { NotifierInstance } from '@aim/core/settings';
import type { FieldError } from '../../lib/api.ts';
import { NotifierInstanceForm } from './NotifierInstanceForm.tsx';

const ntfy: PluginDescription = {
  kind: 'notifier',
  typeId: 'ntfy',
  displayName: 'ntfy',
  schema: { type: 'object', properties: { topic: { type: 'string' }, token: { type: 'string', secret: true } } },
  producesLocalCopy: false,
  supportsTest: true,
  builtin: true,
};

const phone: NotifierInstance = {
  id: 'phone',
  type: 'ntfy',
  name: 'Phone',
  enabled: true,
  events: ['job.finished', 'system.error'],
  title: DEFAULT_TITLE,
  body: DEFAULT_BODY,
  config: { topic: 'aim-alerts', token: '••••wxyz' },
};

function Harness({
  initial,
  plugin,
  errors = [],
  onChange,
  onRemove,
}: Readonly<{
  initial: NotifierInstance;
  plugin: PluginDescription | undefined;
  errors?: FieldError[];
  onChange(v: NotifierInstance): void;
  onRemove(): void;
}>) {
  const [instance, setInstance] = useState(initial);
  return (
    <ul>
      <li aria-label={instance.name}>
        <NotifierInstanceForm
          instance={instance}
          index={0}
          plugin={plugin}
          errors={errors}
          onRemove={onRemove}
          onChange={(next) => {
            setInstance(next);
            onChange(next);
          }}
        />
      </li>
    </ul>
  );
}

/** `plugin: null` mounts an instance whose type no plugin describes. */
function mount(initial: NotifierInstance = phone, plugin: PluginDescription | null = ntfy, errors: FieldError[] = []): void {
  cy.mount(
    <Harness
      initial={initial}
      plugin={plugin ?? undefined}
      errors={errors}
      onChange={cy.stub().as('change')}
      onRemove={cy.stub().as('remove')}
    />,
  );
}

const lastChange = () => cy.get('@change').its('lastCall.args.0');

describe('<NotifierInstanceForm>', () => {
  it('ticks the events it sends, and keeps them in their fixed order', () => {
    mount();
    cy.contains('label', 'Job finished').find('input').should('be.checked');
    cy.contains('label', 'Card detected').find('input').should('not.be.checked').check();
    lastChange().its('events').should('deep.equal', ['job.finished', 'card.detected', 'system.error']);
    cy.contains('label', 'Job finished').find('input').uncheck();
    lastChange().its('events').should('deep.equal', ['card.detected', 'system.error']);
  });

  it('edits the title and body, listing the tokens they accept', () => {
    mount(phone, ntfy, [{ path: 'notifiers.0.title', message: 'Too long' }]);
    cy.contains('label', 'Title').find('input').should('have.value', DEFAULT_TITLE).clear().type('Done: {{}card}');
    lastChange().its('title').should('equal', 'Done: {card}');
    cy.contains('label', 'Title').parent().should('contain.text', 'Too long');
    cy.contains('label', 'Body').find('textarea').should('have.value', DEFAULT_BODY);
    cy.contains('p', 'Tokens:')
      .find('span')
      .should('have.class', 'font-mono')
      .and('contain.text', '{files_done}')
      .and('contain.text', '{job_url}');
  });

  it("edits the plugin's config and the name, and toggles enabled", () => {
    mount();
    cy.contains('label', 'Token').find('input').should('have.attr', 'type', 'password').and('have.value', '••••wxyz');
    cy.contains('label', 'Topic').find('input').clear().type('aim');
    lastChange().its('config').should('deep.equal', { topic: 'aim', token: '••••wxyz' });
    cy.contains('label', 'Name').find('input').clear().type('Pager');
    lastChange().its('name').should('equal', 'Pager');
    cy.contains('label', 'Enabled').find('input').uncheck();
    lastChange().its('enabled').should('equal', false);
  });

  it('sends a test with the instance id, type and config as held (R66)', () => {
    cy.intercept('POST', '/api/notifiers/test', { body: { ok: false, message: 'Topic not found' } }).as('pluginTest');
    mount();
    cy.contains('button', 'Send test').click();
    cy.wait('@pluginTest').its('request.body').should('deep.equal', { id: 'phone', type: 'ntfy', config: phone.config });
    cy.contains('[data-tone=fail]', 'failed').parent().should('contain.text', 'Topic not found');
  });

  it('shows an unknown type with an error, no test, and its config read-only', () => {
    mount({ ...phone, type: 'gotify' }, null);
    cy.contains('[data-tone=fail]', 'Unknown notifier type "gotify"').should('be.visible');
    cy.get('pre').should('contain.text', '"token": "••••wxyz"');
    cy.contains('button', 'Send test').should('not.exist');
  });

  it('is removed only after the inline confirm', () => {
    mount();
    cy.contains('button', 'Remove').click();
    cy.contains('Remove "Phone"?').should('be.visible');
    cy.get('@remove').should('not.have.been.called');
    cy.contains('button', 'Yes, remove').click();
    cy.get('@remove').should('have.been.calledOnce');
  });
});
