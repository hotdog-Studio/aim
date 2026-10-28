import { Badge } from './Badge.tsx';
import type { Tone } from './Badge.tsx';

describe('<Badge>', () => {
  it('renders tone ok as green text', () => {
    cy.mount(<Badge tone="ok">Safe to remove</Badge>);
    cy.contains('Safe to remove').should('have.attr', 'class').and('match', /text-green/);
  });

  it('gives every tone its own hue and a 1px border', () => {
    // data-tone lets later specs assert a badge's tone without matching class names.
    const hues: Record<Tone, RegExp> = {
      ok: /text-green/,
      warn: /text-amber/,
      fail: /text-red/,
      muted: /text-zinc/,
      info: /text-blue/,
    };
    cy.mount(
      <div>
        {Object.keys(hues).map((tone) => (
          <Badge key={tone} tone={tone as Tone}>
            {tone}
          </Badge>
        ))}
      </div>,
    );
    for (const [tone, hue] of Object.entries(hues)) {
      cy.contains(tone)
        .should('have.attr', 'data-tone', tone)
        .and('have.class', 'border')
        .and('have.attr', 'class')
        .and('match', hue);
    }
  });
});
