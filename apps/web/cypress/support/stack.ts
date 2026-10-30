// What the e2e specs and commands.ts share about the stack. Nothing here registers commands or
// holds state, so a spec may import it (a spec importing commands.ts would bundle a second copy).

/** The account `cy.setupAndLogin()` creates and logs in with by default. */
export const USERNAME = 'tom';
export const PASSWORD = 'change-me-1';

export interface ExportRoot {
  /** The exporter's `root` in the container, under the allowed `/import`. */
  stack: string;
  /** The same directory from the repo root, as `cy.task('readTree')` and `cy.task('exists')` take it. */
  repo: string;
}

/**
 * A directory of this spec's own for its exporters' roots (R184). A reset keeps `/import` (nothing
 * deletes under an allowed root), so every run of every spec writes under a fresh one and never
 * reads another's files: `<spec>-<run nonce>`.
 */
export function exportRoot(spec: string): ExportRoot {
  const dir = `${spec}-${Date.now().toString(36)}`;
  return { stack: `/import/${dir}`, repo: `e2e/import/${dir}` };
}
