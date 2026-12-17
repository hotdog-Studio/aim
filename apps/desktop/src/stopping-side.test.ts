import { describe, expect, it, vi } from 'vitest';
import type { FinishingLine, StoppingView } from './finishing.ts';
import type { ShellWindow } from './shell-types.ts';
import { createStoppingSide } from './stopping-side.ts';
import type { StoppingSideDeps } from './stopping-side.ts';

const line = (patch: Partial<FinishingLine> = {}): FinishingLine => ({ type: 'finishing', file: 'BIG_0001.MOV', bytesDone: 3_200_000_000, bytesTotal: 8_000_000_000, files: 1, ...patch });

function made(options: { stopping?: boolean; alive?: boolean; window?: boolean; quitNowThrows?: boolean } = {}) {
  const shown: StoppingView[] = [];
  const events: string[] = [];
  const state = { stopping: options.stopping ?? true, alive: options.alive ?? true };
  const window = { showStopping: vi.fn((view: StoppingView) => shown.push(view)) } as unknown as ShellWindow;
  const deps: StoppingSideDeps = {
    window: () => (options.window === false ? undefined : window),
    stopping: () => state.stopping,
    alive: () => state.alive,
    quitNow: () => {
      events.push('quit now');
      if (options.quitNowThrows === true) throw new Error('the supervisor is gone');
    },
    reveal: () => events.push('reveal'),
    refreshTray: () => events.push('tray'),
    sign: () => events.push('sign'),
    log: (error) => events.push(`log:${String(error)}`),
  };
  return { side: createStoppingSide(deps), shown, events, state };
}

describe('the view of a stop that is finishing a file (D155)', () => {
  it('has none until a file is being finished', () => {
    const m = made();
    expect(m.side.view()).toBeUndefined();
    expect(m.side.trayText()).toBeUndefined();
  });

  it('is the progress line, what a screen reader is told, and Quit now offered; each line gives the window a newer view, in order', () => {
    const m = made();
    m.side.onFinishing(line());
    m.side.onFinishing(line({ bytesDone: 4_000_000_000 }));
    expect(m.shown.map((view) => view.n)).toEqual([1, 2]);
    expect(m.shown[1]).toEqual({ n: 2, progress: 'Finishing BIG_0001.MOV (4 GB of 8 GB)', announce: 'Finishing BIG_0001.MOV.', quit: { state: 'offered', label: 'Quit now', cost: expect.stringContaining('Stops AIM at once') as string } });
    expect(m.side.view()).toEqual(m.shown[1]);
  });

  it('tells the supervisor\'s sign of life to the marker on every line, even when no window shows it (the installer reads it)', () => {
    const m = made({ stopping: false, window: false });
    m.side.onFinishing(line());
    m.side.onFinishing(line());
    expect(m.events.filter((event) => event === 'sign')).toHaveLength(2);
    expect(m.shown).toEqual([]);
    expect(m.side.view()).toBeUndefined();
  });

  it('says in the tray that a file is finished, and refreshes the menu only when what it says changes', () => {
    const m = made();
    m.side.onFinishing(line());
    m.side.onFinishing(line({ bytesDone: 4_000_000_000 }));
    expect(m.side.trayText()).toBe('Finishing a file…');
    expect(m.events.filter((event) => event === 'tray')).toHaveLength(1);
    m.side.onFinishing(line({ files: 3 }));
    expect(m.side.trayText()).toBe('Finishing 3 files…');
    expect(m.events.filter((event) => event === 'tray')).toHaveLength(2);
  });

  it('is not made without a window, and a window that cannot be told is no failure of the shell', () => {
    const none = made({ window: false });
    expect(() => none.side.onFinishing(line())).not.toThrow();
    expect(none.side.view()).toBeDefined();
  });
});

describe('Quit now from the window (D155)', () => {
  it('is taken once, while a file is being finished and AIM is stopping: the supervisor is told, and the window says AIM is stopping now', () => {
    const m = made();
    m.side.onFinishing(line());
    expect(m.side.quitNow()).toBe(true);
    expect(m.events.filter((event) => event === 'quit now')).toHaveLength(1);
    expect(m.shown.at(-1)).toMatchObject({ n: 2, quit: { state: 'asked' } });
    expect(m.shown.at(-1)?.progress).toContain('Stopping now');
    // Pressing it again does nothing more, and a report that comes after it changes nothing the window shows.
    expect(m.side.quitNow()).toBe(false);
    m.side.onFinishing(line({ bytesDone: 5_000_000_000 }));
    expect(m.shown).toHaveLength(2);
    expect(m.events.filter((event) => event === 'quit now')).toHaveLength(1);
    expect(m.side.view()?.quit.state).toBe('asked');
  });

  it.each([
    ['no file has been reported as being finished', { stopping: true, alive: true, reported: false }],
    ['AIM is not stopping (the web page is the app\'s, not the Stopping page)', { stopping: false, alive: true, reported: true }],
    ['the supervisor has ended', { stopping: true, alive: false, reported: true }],
  ])('is refused when %s, and nothing is written', (_name, given) => {
    const m = made({ stopping: given.stopping, alive: given.alive });
    if (given.reported) m.side.onFinishing(line());
    expect(m.side.quitNow()).toBe(false);
    expect(m.events).not.toContain('quit now');
  });

  it('is not taken when the supervisor cannot be told, and the button stays', () => {
    const m = made({ quitNowThrows: true });
    m.side.onFinishing(line());
    expect(m.side.quitNow()).toBe(false);
    expect(m.side.view()?.quit.state).toBe('offered');
    expect(m.events.some((event) => event.startsWith('log:'))).toBe(true);
  });
});

describe('a launch that asked for the stop (`AIM.exe --quit`)', () => {
  it('brings the window to the front once, when the first file is reported as being finished, and not before', () => {
    const m = made();
    m.side.frontWhenFinishing();
    expect(m.events).not.toContain('reveal');
    m.side.onFinishing(line());
    m.side.onFinishing(line());
    expect(m.events.filter((event) => event === 'reveal')).toHaveLength(1);
  });

  it('is brought to the front once for the whole stop, however often the launch asks again (it asks twice a second) and however many lines come', () => {
    const m = made();
    for (let round = 0; round < 4; round++) {
      m.side.frontWhenFinishing();
      m.side.onFinishing(line());
      m.side.frontWhenFinishing();
      m.side.onFinishing(line());
    }
    expect(m.events.filter((event) => event === 'reveal')).toHaveLength(1);
  });

  it('is not brought to the front for a stop nobody asked it to', () => {
    const m = made();
    m.side.onFinishing(line());
    expect(m.events).not.toContain('reveal');
  });
});
