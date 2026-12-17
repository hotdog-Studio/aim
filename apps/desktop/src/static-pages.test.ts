// The shell's two pages of its own (design 6.2): they show text that the shell hands them in the address, and nothing else. They have no
// bridge, load nothing from anywhere, and never turn what they are given into markup.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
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

describe('the Stopping page: progress and Quit now (D155)', () => {
  const VIEW = (n: number, patch: Record<string, unknown> = {}) => ({
    n,
    progress: `Finishing BIG_0001.MOV (${n} GB of 8 GB)`,
    announce: 'Finishing BIG_0001.MOV.',
    quit: { state: 'offered', label: 'Quit now', cost: 'Stops AIM at once.' },
    ...patch,
  });

  /** The page with a bridge the test drives: the elements it finds by id, every write to them, and the calls it makes. */
  function runStopping(options: { first?: unknown; quitNow?: () => Promise<boolean> } = {}) {
    const elements = new Map<string, Record<string, unknown>>();
    const writes: string[] = [];
    const listeners = new Map<string, () => void>();
    const element = (id: string): Record<string, unknown> => {
      let found = elements.get(id);
      if (found === undefined) {
        found = new Proxy({ hidden: id === 'progress' || id === 'quit', disabled: false, textContent: '' } as Record<string, unknown>, {
          set: (target, property, value) => {
            writes.push(`${id}.${String(property)}=${String(value)}`);
            target[String(property)] = value;
            return true;
          },
        });
        elements.set(id, found);
      }
      return found;
    };
    let push: ((view: unknown) => void) | undefined;
    const quitNow = vi.fn(options.quitNow ?? (() => Promise.resolve(true)));
    const bridge = {
      onView: (listener: (view: unknown) => void) => {
        push = listener;
        return () => undefined;
      },
      getView: () => Promise.resolve(options.first ?? null),
      quitNow,
    };
    const document = {
      title: '',
      getElementById: (id: string) => {
        const base = element(id);
        return new Proxy(base, {
          get: (target, property) => (property === 'addEventListener' ? (event: string, listener: () => void) => listeners.set(`${id}:${event}`, listener) : target[String(property)]),
          set: (target, property, value) => Reflect.set(target, property, value),
        });
      },
    };
    vm.runInNewContext(inlineScript(read('starting.html')), { document, location: { search: new URL(pageUrl(STATIC_DIR, { kind: 'status', heading: 'Stopping AIM…', detail: 'wait' })).search }, URLSearchParams, aimStopping: bridge });
    return { elements, writes, quitNow, push: (view: unknown) => push?.(view), click: () => listeners.get('quit-now:click')?.(), text: (id: string) => elements.get(id)?.textContent, hidden: (id: string) => elements.get(id)?.hidden };
  }

  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  it('starts with the progress line and Quit now hidden, and shows nothing of either until the shell gives a view', async () => {
    const html = read('starting.html');
    expect(html).toMatch(/<p id="progress" hidden>/);
    expect(html).toMatch(/<div id="quit" hidden>/);
    const page = runStopping();
    await settle();
    expect(page.hidden('progress')).toBe(true);
    expect(page.hidden('quit')).toBe(true);
  });

  it('shows the view the shell holds when it loads, and the ones pushed after it, in order: an older one is dropped', async () => {
    const page = runStopping({ first: VIEW(2) });
    await settle();
    expect(page.text('progress')).toBe('Finishing BIG_0001.MOV (2 GB of 8 GB)');
    expect(page.hidden('progress')).toBe(false);
    page.push(VIEW(1));
    expect(page.text('progress')).toBe('Finishing BIG_0001.MOV (2 GB of 8 GB)');
    page.push(VIEW(3));
    expect(page.text('progress')).toBe('Finishing BIG_0001.MOV (3 GB of 8 GB)');
    page.push(VIEW(3, { progress: 'again' }));
    page.push(null);
    page.push('x');
    expect(page.text('progress')).toBe('Finishing BIG_0001.MOV (3 GB of 8 GB)');
  });

  it('offers Quit now with what it costs beside it, and says AIM is stopping once it was asked', async () => {
    const page = runStopping();
    page.push(VIEW(1));
    expect(page.text('quit-now')).toBe('Quit now');
    expect(page.text('quit-cost')).toBe('Stops AIM at once.');
    expect(page.hidden('quit')).toBe(false);
    page.push(VIEW(2, { progress: 'Stopping now.', announce: 'Stopping now.', quit: { state: 'asked' } }));
    expect(page.hidden('quit')).toBe(true);
    expect(page.text('progress')).toBe('Stopping now.');
  });

  it('writes what a screen reader hears only when it changes, however often the progress does', async () => {
    const page = runStopping();
    for (let n = 1; n <= 6; n++) page.push(VIEW(n));
    expect(page.writes.filter((write) => write.startsWith('announce.'))).toEqual(['announce.textContent=Finishing BIG_0001.MOV.']);
    page.push(VIEW(7, { announce: 'Finishing BIG_0002.MOV.' }));
    expect(page.writes.filter((write) => write.startsWith('announce.'))).toHaveLength(2);
    const html = read('starting.html');
    expect(html).toMatch(/<p id="announce"[^>]*role="status"/);
    expect(html).not.toMatch(/<p id="progress"[^>]*aria-live/);
  });

  it('presses Quit now once: the button is disabled at the click and the shell is asked once', async () => {
    const page = runStopping();
    page.push(VIEW(1));
    page.click();
    expect(page.elements.get('quit-now')?.disabled).toBe(true);
    await settle();
    expect(page.quitNow).toHaveBeenCalledTimes(1);
    expect(page.elements.get('quit-now')?.disabled).toBe(true);
  });

  it('gives the button back when the shell did not take Quit now, or could not be asked', async () => {
    const refused = runStopping({ quitNow: () => Promise.resolve(false) });
    refused.push(VIEW(1));
    refused.click();
    await settle();
    expect(refused.elements.get('quit-now')?.disabled).toBe(false);
    const failed = runStopping({ quitNow: () => Promise.reject(new Error('AIM refused this call')) });
    failed.push(VIEW(1));
    failed.click();
    await settle();
    expect(failed.elements.get('quit-now')?.disabled).toBe(false);
  });

  it('shows everything it is given as text: a hostile name is only characters', async () => {
    const hostile = '<img src=x onerror="alert(1)"> `${x}`';
    const page = runStopping();
    page.push(VIEW(1, { progress: hostile, announce: hostile, quit: { state: 'offered', label: hostile, cost: hostile } }));
    expect(page.text('progress')).toBe(hostile);
    expect(page.text('quit-now')).toBe(hostile);
    expect(page.writes.every((write) => /\.(textContent|hidden|disabled)=/.test(write))).toBe(true);
  });

  it('is the same page without the bridge (the starting page, a window of an older shell): it writes only the heading and the detail', () => {
    expect(runPage('starting.html', 'file:///x/starting.html?heading=Stopping&detail=wait').written).toEqual({ heading: { textContent: 'Stopping' }, detail: { textContent: 'wait' } });
  });
});
