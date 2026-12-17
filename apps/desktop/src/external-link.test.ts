import { describe, expect, it, vi } from 'vitest';
import { EXTERNAL_OPEN_LIMIT, EXTERNAL_OPEN_WINDOW_MS, classifyLink, createOpenBudget, originOf } from './external-link.ts';

const ORIGIN = 'http://127.0.0.1:8000';

describe('classifyLink (the one http/https check of the window)', () => {
  it.each([
    ['an address of the origin', `${ORIGIN}/jobs/4`, { kind: 'inside' }],
    ['an https address elsewhere', 'https://example.com/a?b=1', { kind: 'external', href: 'https://example.com/a?b=1' }],
    ['an http address elsewhere', 'http://example.com/', { kind: 'external', href: 'http://example.com/' }],
    ['the machine\'s own name on another port', 'http://localhost:8000/', { kind: 'external', href: 'http://localhost:8000/' }],
    ['a file', 'file:///C:/x', { kind: 'refused' }],
    ['javascript', 'javascript:alert(1)', { kind: 'refused' }],
    ['data', 'data:text/html,hi', { kind: 'refused' }],
    ['an address with a password', 'https://user:pass@example.com/', { kind: 'refused' }],
    ['an address that is not one', 'not a url', { kind: 'refused' }],
    ['nothing', '', { kind: 'refused' }],
  ])('%s', (_name, url, expected) => {
    expect(classifyLink(url, ORIGIN)).toEqual(expected);
  });
});

describe('originOf', () => {
  it('is the origin of an address and undefined for what is not one', () => {
    expect(originOf(`${ORIGIN}/x?y`)).toBe(ORIGIN);
    expect(originOf('file:///C:/x')).toBe('null');
    expect(originOf('nonsense')).toBeUndefined();
  });
});

describe('createOpenBudget (links that open in the system\'s browser)', () => {
  it('opens at most EXTERNAL_OPEN_LIMIT in a window of EXTERNAL_OPEN_WINDOW_MS, and again once the window has passed', () => {
    let clock = 1_000_000;
    const real = vi.fn();
    const open = createOpenBudget(real, () => clock);
    for (let n = 0; n < EXTERNAL_OPEN_LIMIT + 2; n++) open(`https://example.com/${n}`);
    expect(real).toHaveBeenCalledTimes(EXTERNAL_OPEN_LIMIT);
    clock += EXTERNAL_OPEN_WINDOW_MS;
    open('https://example.com/later');
    expect(real).toHaveBeenCalledTimes(EXTERNAL_OPEN_LIMIT + 1);
    expect(real).toHaveBeenLastCalledWith('https://example.com/later');
  });
});
