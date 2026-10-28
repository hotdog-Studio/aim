import type { Tone } from '../ui/Badge.tsx';
import { StatusBadge } from './StatusBadge.tsx';

describe('<StatusBadge>', () => {
  it('gives each job status its tone, and an unknown or missing one muted', () => {
    const tones: Array<[string | null, string, Tone]> = [
      ['success', 'success', 'ok'],
      ['partial', 'partial', 'warn'],
      ['failed', 'failed', 'fail'],
      ['cancelled', 'cancelled', 'muted'],
      ['running', 'running', 'info'],
      ['queued', 'queued', 'info'],
      ['weird', 'weird', 'muted'],
      [null, 'unknown', 'muted'],
    ];
    cy.mount(
      <div>
        {tones.map(([status, text]) => (
          <StatusBadge key={text} status={status} />
        ))}
      </div>,
    );
    for (const [, text, tone] of tones) cy.contains('[data-tone]', text).should('have.attr', 'data-tone', tone);
  });
});
