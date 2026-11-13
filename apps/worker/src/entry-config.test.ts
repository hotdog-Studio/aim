import { describe, expect, it } from 'vitest';
import { stopSignalsOf, workerPortOf } from './entry-config.ts';

describe('workerPortOf', () => {
  it.each([
    ['unset', {}, 8001],
    ['empty', { AIM_WORKER_URL: '' }, 8001],
    ['the image value', { AIM_WORKER_URL: 'http://127.0.0.1:8001' }, 8001],
    ['another port', { AIM_WORKER_URL: 'http://127.0.0.1:9123' }, 9123],
    ['a trailing slash and a path', { AIM_WORKER_URL: 'http://127.0.0.1:9123/aim//' }, 9123],
    ['a name', { AIM_WORKER_URL: 'http://localhost:9124' }, 9124],
    ['no port in the URL', { AIM_WORKER_URL: 'http://127.0.0.1' }, 8001],
    ['not a URL', { AIM_WORKER_URL: 'not a url' }, 8001],
    ['port 0 is not a port to ask for', { AIM_WORKER_URL: 'http://127.0.0.1:0' }, 8001],
  ])('%s', (_name, env, port) => {
    expect(workerPortOf(env)).toBe(port);
  });
});

describe('stopSignalsOf', () => {
  it('adds SIGBREAK (Ctrl+Break) and SIGHUP (the console window closing) on win32 only', () => {
    expect(stopSignalsOf('win32')).toEqual(['SIGTERM', 'SIGINT', 'SIGBREAK', 'SIGHUP']);
    expect(stopSignalsOf('linux')).toEqual(['SIGTERM', 'SIGINT']);
    expect(stopSignalsOf('darwin')).toEqual(['SIGTERM', 'SIGINT']);
  });
});
