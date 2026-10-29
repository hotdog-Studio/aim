import type { HealthView } from '@aim/core/events';
import { emptyState } from '../../hooks/applyEvent.ts';
import { StatusStrip } from './StatusStrip.tsx';

const health = (o: Partial<HealthView> = {}): HealthView => ({ ...emptyState.health, ...o });
const checked_at = '2026-10-28T10:00:00Z';

describe('<StatusStrip>', () => {
  it('shows the service as ok', () => {
    cy.mount(<StatusStrip health={health()} serviceOk autoImport onToggleAutoImport={cy.stub()} />);
    cy.contains('Service').find('[data-tone]').should('have.text', 'ok').and('have.attr', 'data-tone', 'ok');
  });

  it('shows the service as down', () => {
    cy.mount(<StatusStrip health={health()} serviceOk={false} autoImport onToggleAutoImport={cy.stub()} />);
    cy.contains('Service').find('[data-tone]').should('have.text', 'down').and('have.attr', 'data-tone', 'fail');
  });

  it('shows one Immich entry, its message as the title', () => {
    const immich = { photos: { ok: true, message: 'Immich v1.120', checked_at } };
    cy.mount(<StatusStrip health={health({ immich })} serviceOk autoImport onToggleAutoImport={cy.stub()} />);
    cy.contains('[title]', 'Immich')
      .should('have.attr', 'title', 'Immich v1.120')
      .find('[data-tone]')
      .should('have.text', 'reachable')
      .and('have.attr', 'data-tone', 'ok');
  });

  it('names each Immich instance when there are several', () => {
    const immich = {
      photos: { ok: true, message: 'Immich v1.120', checked_at },
      family: { ok: false, message: 'connect ECONNREFUSED', checked_at },
    };
    cy.mount(<StatusStrip health={health({ immich })} serviceOk autoImport onToggleAutoImport={cy.stub()} />);
    cy.contains('Immich (photos)').find('[data-tone]').should('have.attr', 'data-tone', 'ok');
    cy.contains('Immich (family)')
      .should('have.attr', 'title', 'connect ECONNREFUSED')
      .find('[data-tone]')
      .should('have.text', 'unreachable')
      .and('have.attr', 'data-tone', 'fail');
  });

  it('shows the free space of each root, amber when it is not mounted', () => {
    const roots = {
      nas: { path: '/mnt/nas', free_bytes: 412e9, mounted: true },
      usb: { path: '/mnt/usb', free_bytes: 1e9, mounted: false },
    };
    cy.mount(<StatusStrip health={health({ roots })} serviceOk autoImport onToggleAutoImport={cy.stub()} />);
    cy.contains('.font-mono', '/mnt/nas').parent().find('[data-tone]').should('have.text', '412 GB free').and('have.attr', 'data-tone', 'muted');
    cy.contains('.font-mono', '/mnt/usb')
      .parent()
      .find('[data-tone]')
      .should('have.text', '1 GB free · not mounted')
      .and('have.attr', 'data-tone', 'warn');
  });

  it('reports the auto-import toggle', () => {
    cy.mount(<StatusStrip health={health()} serviceOk autoImport onToggleAutoImport={cy.stub().as('toggle')} />);
    cy.contains('label', 'Auto-import').find('input').should('be.checked').and('be.enabled').uncheck();
    cy.get('@toggle').should('have.been.calledOnceWithExactly', false);
  });

  it('disables the auto-import toggle while its change is being saved', () => {
    cy.mount(<StatusStrip health={health()} serviceOk autoImport autoImportSaving onToggleAutoImport={cy.stub()} />);
    cy.contains('label', 'Auto-import').find('input').should('be.disabled').and('be.checked');
  });
});
