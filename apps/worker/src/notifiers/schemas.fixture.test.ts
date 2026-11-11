import fixture from '../../../../test/fixtures/notifier-schemas.json' with { type: 'json' };
import { builtinRegistry } from '../plugins/load.ts';

/**
 * `test/fixtures/notifier-schemas.json` holds the Gotify and Apprise plugin descriptions as Settings gets them, and the Cypress spec of
 * the notifier form mounts them. This test keeps the fixture the worker's real output, so a renamed field, title or secret mark fails
 * here and not silently in a form test. After an intended change, rewrite the file with
 * `JSON.stringify(<the two descriptions>, null, 2)` from `builtinRegistry().describe()` (typeIds `gotify`, `apprise`).
 */
describe('the notifier schemas the Settings form tests mount', () => {
  it('are what the registry describes for Gotify and Apprise today', () => {
    const live = builtinRegistry()
      .describe()
      .filter((d) => d.kind === 'notifier' && (d.typeId === 'gotify' || d.typeId === 'apprise'));
    expect(live.map((d) => d.typeId)).toEqual(['gotify', 'apprise']);
    expect(JSON.parse(JSON.stringify(live))).toEqual(fixture);
  });
});
