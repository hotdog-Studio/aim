import { useState } from 'react';
import { DEFAULT_BODY, DEFAULT_TITLE } from '@aim/core/notifications';
import type { PluginDescription } from '@aim/core/plugins';
import type { NotifierInstance } from '@aim/core/settings';
import type { FieldError } from '../../lib/api.ts';
import { NotifierInstanceForm } from './NotifierInstanceForm.tsx';
import type { NotifierDelivery } from './NotifierInstanceForm.tsx';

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
  lastDelivery,
  onChange,
  onRemove,
}: Readonly<{
  initial: NotifierInstance;
  plugin: PluginDescription | undefined;
  errors?: FieldError[];
  lastDelivery?: NotifierDelivery;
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
          lastDelivery={lastDelivery}
          tz="Europe/Berlin"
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
function mount(
  initial: NotifierInstance = phone,
  plugin: PluginDescription | null = ntfy,
  errors: FieldError[] = [],
  lastDelivery?: NotifierDelivery,
): void {
  cy.mount(
    <Harness
      initial={initial}
      plugin={plugin ?? undefined}
      errors={errors}
      lastDelivery={lastDelivery}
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

  it('flags a notifier whose last delivery failed, with the error and when, in the container’s zone (R117)', () => {
    mount(phone, ntfy, [], { ok: false, error: 'ntfy: HTTP 401 Unauthorized', at: '2026-10-28T09:15:02.000Z' });
    cy.contains('[data-tone=fail]', 'last delivery failed').should('be.visible');
    cy.contains('p', 'ntfy: HTTP 401 Unauthorized')
      .should('be.visible')
      .and('have.class', 'text-zinc-600')
      .find('.font-mono')
      .should('have.text', '2026-10-28 10:15');
  });

  it('has no delivery badge when the last delivery went through, or none is known', () => {
    mount(phone, ntfy, [], { ok: true, at: '2026-10-28T09:15:02.000Z' });
    cy.contains('label', 'Name').find('input').should('have.value', 'Phone');
    cy.contains('last delivery failed').should('not.exist');
    cy.contains('2026-10-28').should('not.exist');
    mount();
    cy.contains('label', 'Name').find('input').should('have.value', 'Phone');
    cy.contains('last delivery failed').should('not.exist');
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
