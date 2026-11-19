// The shell's two pages of its own (design 6.2): they show text that the shell hands them in the address, and nothing else. They have no
// bridge, load nothing from anywhere, and never turn what they are given into markup.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { pageUrl } from './window.ts';

const STATIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'static');
const PAGES = ['starting.html', 'failed.html'] as const;

const read = (name: string): string => readFileSync(path.join(STATIC_DIR, name), 'utf8');

/** The text of the page's one inline script, exactly as the browser hashes it. */
function inlineScript(html: string): string {
  const start = html.indexOf('<script>') + '<script>'.length;
  return html.slice(start, html.indexOf('</script>'));
}

describe.each(PAGES)('%s', (name) => {
  const html = read(name);

  it('carries a policy that allows nothing from anywhere and one inline script, by its hash', () => {
    const hash = createHash('sha256').update(inlineScript(html)).digest('base64');
    expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${hash}'">`);
    expect(html.match(/<script/g)).toHaveLength(1);
  });

  it('loads nothing, links nothing and has no way to turn text into markup or code', () => {
    for (const forbidden of ['src=', 'href=', 'innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'Function(', 'fetch(', 'XMLHttpRequest', 'import(', 'aimDesktop', 'localStorage', 'window.open', 'location.href', 'location.assign', 'onclick', 'onerror']) {
      expect(html, forbidden).not.toContain(forbidden);
    }
  });

  it('shows everything it is given through textContent', () => {
    const script = inlineScript(html);
    expect(script.match(/\.textContent =/g)?.length).toBeGreaterThanOrEqual(2);
  });
});

/** Runs a page's script with `address` as its location and reports what it wrote where. */
function runPage(name: string, address: string) {
  const written: Record<string, Record<string, unknown>> = {};
  const document = {
    title: '',
    getElementById: (id: string) =>
      new Proxy({} as Record<string, unknown>, {
        set: (_target, property, value) => {
          (written[id] ??= {})[String(property)] = value;
          return true;
        },
      }),
  };
  vm.runInNewContext(inlineScript(read(name)), { document, location: { search: new URL(address).search }, URLSearchParams });
  return { written, title: document.title };
}

describe('what the pages do with what they are given', () => {
  const HOSTILE = '<img src=x onerror="alert(1)"> & <script>1</script> `${x}` \' "';

  it('the starting page sets the heading and the detail as text, whatever they hold', () => {
    const { written, title } = runPage('starting.html', pageUrl(STATIC_DIR, { kind: 'status', heading: HOSTILE, detail: `${HOSTILE}\nline two` }));
    expect(written).toEqual({ heading: { textContent: HOSTILE }, detail: { textContent: `${HOSTILE}\nline two` } });
    expect(title).toBe(HOSTILE);
  });

  it('the failed page sets the heading, the reason and the log as text, whatever they hold, and writes nothing else', () => {
    const log = ['<b>bold</b>', HOSTILE, 'ümlaut\ttab'];
    const { written } = runPage('failed.html', pageUrl(STATIC_DIR, { kind: 'failed', heading: 'AIM could not start', reason: HOSTILE, log }));
    expect(written).toEqual({ heading: { textContent: 'AIM could not start' }, reason: { textContent: HOSTILE }, log: { textContent: log.join('\n') } });
  });

  it('the failed page says so when there is no log, and both pages cope with an address that has nothing in it', () => {
    expect(runPage('failed.html', pageUrl(STATIC_DIR, { kind: 'failed', heading: 'h', reason: 'r', log: [] })).written.log).toEqual({ textContent: 'There is nothing in the log yet.' });
    expect(runPage('starting.html', 'file:///x/starting.html').written).toEqual({ heading: { textContent: 'AIM' }, detail: { textContent: '' } });
    expect(runPage('failed.html', 'file:///x/failed.html').written).toEqual({ heading: { textContent: 'AIM' }, reason: { textContent: '' }, log: { textContent: 'There is nothing in the log yet.' } });
  });
});
