import { Field } from './Field.tsx';

/** The text of each element the control's aria-describedby names, in order. */
function describedBy(selector: string): Cypress.Chainable<string[]> {
  return cy.get(selector).then(($el) => {
    const ids = ($el.attr('aria-describedby') ?? '').split(' ').filter(Boolean);
    return cy.document().then((doc) => ids.map((id) => doc.getElementById(id)?.textContent ?? `(no #${id})`));
  });
}

describe('<Field> (R84)', () => {
  it('describes its control by the help and the error, and marks it invalid', () => {
    cy.mount(
      <Field label="Root" help="Where the files go" error="Does not exist">
        <input />
      </Field>,
    );
    cy.contains('label', 'Root').find('input').should('have.attr', 'aria-invalid', 'true');
    describedBy('input').should('deep.equal', ['Where the files go', 'Does not exist']);
  });

  it('describes it by the help alone while there is no error', () => {
    cy.mount(
      <Field label="Root" help="Where the files go">
        <input />
      </Field>,
    );
    cy.get('input').should('not.have.attr', 'aria-invalid');
    describedBy('input').should('deep.equal', ['Where the files go']);
  });

  it('adds nothing to a control without help or error', () => {
    cy.mount(
      <Field label="Root">
        <select>
          <option>a</option>
        </select>
      </Field>,
    );
    // A negated attr assertion yields no element, so each gets its own `should`.
    cy.get('select').should('not.have.attr', 'aria-describedby');
    cy.get('select').should('not.have.attr', 'aria-invalid');
  });

  it("keeps the control's own description first, and gives each field its own ids", () => {
    cy.mount(
      <div>
        <p id="extra">Shown before saving</p>
        <Field label="One" error="Bad one">
          <input data-testid="one" aria-describedby="extra" />
        </Field>
        <Field label="Two" error="Bad two">
          <input data-testid="two" />
        </Field>
      </div>,
    );
    describedBy('[data-testid=one]').should('deep.equal', ['Shown before saving', 'Bad one']);
    describedBy('[data-testid=two]').should('deep.equal', ['Bad two']);
    cy.get('[data-testid=two]').should('have.attr', 'aria-invalid', 'true');
  });

  it('leaves several children as they are', () => {
    cy.mount(
      <Field label="Range" error="From is after To">
        <input data-testid="from" />
        <input data-testid="to" />
      </Field>,
    );
    cy.contains('From is after To').should('be.visible');
    cy.get('[data-testid=from]').should('not.have.attr', 'aria-describedby');
    cy.get('[data-testid=to]').should('not.have.attr', 'aria-invalid');
  });
});
