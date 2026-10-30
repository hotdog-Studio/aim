import { ProgressBar } from './ProgressBar.tsx';

describe('<ProgressBar>', () => {
  it('shows value out of max, named by its label', () => {
    cy.mount(<ProgressBar value={118} max={340} label="Import of SONY_A7" />);
    cy.get('progress').should('have.prop', 'value', 118).and('have.prop', 'max', 340);
    cy.get('progress[aria-label="Import of SONY_A7"]').should('be.visible');
  });

  it('stays determinate and in range for odd input', () => {
    cy.mount(
      <div>
        <ProgressBar value={500} max={340} label="Odd" />
        <ProgressBar value={-3} max={340} label="Odd" />
        <ProgressBar value={0} max={0} label="Odd" />
        <ProgressBar value={Number.NaN} max={10} label="Odd" />
      </div>,
    );
    cy.get('progress').then((bars) => {
      const read = [...bars].map((b) => {
        const bar = b as HTMLProgressElement;
        return [bar.value, bar.max, bar.position]; // position is -1 only when indeterminate
      });
      expect(read).to.deep.equal([
        [340, 340, 1],
        [0, 340, 0],
        [0, 1, 0],
        [0, 10, 0],
      ]);
    });
  });
});
