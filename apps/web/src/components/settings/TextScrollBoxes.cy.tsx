import type { TreeNode } from '@aim/core/layout';
import { SchemaForm } from './SchemaForm.tsx';
import { TreePreview } from './TreePreview.tsx';
import { UnknownConfig } from './UnknownConfig.tsx';

// The settings page's boxes that scroll sideways and hold nothing but text: a read-only value, an unknown instance's config and the
// layout preview. A long line scrolls inside the box, and with nothing in it a keyboard can focus, a keyboard cannot scroll it (axe's
// scrollable-region-focusable, WCAG 2.1.1). Each is a named region and a Tab stop, so it can be scrolled with the arrow keys.

/** A line far wider than the 360 px phone these cases mount in, so each box really scrolls. */
const LONG = 'x'.repeat(400);

const tree: TreeNode = { name: '', children: [{ name: LONG, count: 2, children: [{ name: 'DSC00001.JPG' }, { name: 'DSC00002.ARW' }] }] };

interface Case {
  name: string;
  /** The box's accessible name. */
  label: string;
  /** The box, found by what it is rather than by its name. */
  box: string;
  node: () => React.ReactElement;
}

const CASES: readonly Case[] = [
  {
    name: 'a read-only value in a settings form',
    label: 'Headers',
    box: 'pre',
    node: () => (
      <SchemaForm
        schema={{ type: 'object', properties: { headers: { type: 'object', title: 'Headers' } } }}
        value={{ headers: { 'X-Token': LONG } }}
        errors={[]}
        pathPrefix="exporters.0.config"
        onChange={() => undefined}
      />
    ),
  },
  { name: 'the config of an instance of an unknown type', label: 'Config of Old', box: 'pre', node: () => <UnknownConfig name="Old" config={{ token: LONG }} /> },
  { name: 'the layout preview', label: 'Folder preview', box: '.overflow-x-auto', node: () => <TreePreview tree={tree} paths={['/import/a.jpg', '/import/b.arw']} /> },
];

describe('the settings boxes that scroll sideways', () => {
  beforeEach(() => {
    cy.viewport(360, 740);
  });

  for (const c of CASES) {
    for (const scheme of ['light', 'dark'] as const) {
      it(`passes axe with ${c.name}, ${scheme}`, () => {
        cy.emulateColorScheme(scheme);
        cy.mount(c.node());
        cy.get(c.box).should(($box) => expect($box[0]!.scrollWidth).to.be.greaterThan($box[0]!.clientWidth));
        cy.checkA11y();
      });
    }

    it(`makes ${c.name} a named region the keyboard reaches, with a focus ring`, () => {
      cy.mount(c.node());
      cy.get(c.box).should('have.attr', 'role', 'region').and('have.attr', 'tabindex', '0');
      cy.tabThrough({ atLeast: 1 }).should('deep.equal', [c.label]);
    });
  }

  // The read-only value is named by the label shown above it, not by a second copy of its text.
  it('names a read-only value by its visible label', () => {
    cy.mount(CASES[0]!.node());
    cy.get('pre').should('not.have.attr', 'aria-label');
    cy.get('pre')
      .invoke('attr', 'aria-labelledby')
      .then((id) => cy.get(`[id="${String(id)}"]`).should('have.text', 'Headers'));
  });

  // Two unknown instances on one page are two regions in a screen reader's list: each is named after its instance.
  it('names each unknown instance’s config after the instance', () => {
    cy.mount(
      <>
        <UnknownConfig name="Old" config={{ a: 1 }} />
        <UnknownConfig name="Gone" config={{ b: 2 }} />
      </>,
    );
    cy.tabThrough({ atLeast: 2 }).should('deep.equal', ['Config of Old', 'Config of Gone']);
  });
});
