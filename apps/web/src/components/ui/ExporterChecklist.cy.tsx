import type { ExporterRef } from '../../lib/types.ts';
import { ExporterChecklist } from './ExporterChecklist.tsx';
import type { ExporterChecklistProps } from './ExporterChecklist.tsx';

const exporters: ExporterRef[] = [
  { id: 'immich', type: 'immich', name: 'Immich', enabled: true, order: 0 },
  { id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 1 },
  { id: 'old', type: 'folder', name: 'Old', enabled: false, order: 2 },
];

function mountList(o: Partial<ExporterChecklistProps> = {}): void {
  cy.mount(<ExporterChecklist exporters={exporters} action="Apply" onConfirm={cy.stub().as('confirm')} {...o} />);
}

describe('<ExporterChecklist>', () => {
  it('checks every enabled exporter when nothing is given, and confirms that as no override', () => {
    mountList();
    cy.get('input[type=checkbox]').should('have.length', 2).and('be.checked');
    cy.contains('label', 'Old').should('not.exist');
    cy.contains('button', 'Apply').click();
    cy.get('@confirm').should('have.been.calledOnceWithExactly', undefined);
  });

  it('checks only the enabled ids it is given: one disabled since is neither checked nor sent', () => {
    mountList({ initial: ['nas', 'old'] });
    cy.contains('label', 'NAS').find('input').should('be.checked');
    cy.contains('label', 'Immich').find('input').should('not.be.checked');
    cy.contains('button', 'Apply').click();
    cy.get('@confirm').should('have.been.calledOnceWithExactly', ['nas']);
  });

  it('cannot be applied while no box it shows is checked, whatever it was given', () => {
    mountList({ initial: ['old'] });
    cy.get('input[type=checkbox]').should('have.length', 2).and('not.be.checked');
    cy.contains('button', 'Apply').should('be.disabled');
    cy.contains('label', 'Immich').find('input').check();
    cy.contains('button', 'Apply').click();
    cy.get('@confirm').should('have.been.calledOnceWithExactly', ['immich']);
  });

  it('cannot be applied once the exporter it had checked is disabled while it is open', () => {
    const list = (all: ExporterRef[]) => <ExporterChecklist exporters={all} initial={['nas']} action="Apply" onConfirm={() => undefined} />;
    cy.mount(list(exporters)).then(({ rerender }) => {
      rerender(list(exporters.map((e) => (e.id === 'nas' ? { ...e, enabled: false } : e))));
    });
    cy.get('input[type=checkbox]').should('have.length', 1).and('not.be.checked');
    cy.contains('button', 'Apply').should('be.disabled');
  });
});
