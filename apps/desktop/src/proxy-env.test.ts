// The shell exempts its own loopback requests from the proxy variables, only when the proxy switch is on.
import { describe, expect, it } from 'vitest';
import { exemptLoopback } from './proxy-env.ts';

describe('exemptLoopback', () => {
  it('adds 127.0.0.1 when the switch is on and NO_PROXY names nothing', () => {
    const env: NodeJS.ProcessEnv = { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy:3128' };
    exemptLoopback(env);
    expect(env.NO_PROXY).toBe('127.0.0.1');
    expect(env.no_proxy).toBe('127.0.0.1');
  });

  it('keeps what is there and adds to it, whichever case the variable has', () => {
    const upper: NodeJS.ProcessEnv = { NODE_USE_ENV_PROXY: '1', NO_PROXY: 'corp.example, .internal' };
    exemptLoopback(upper);
    expect(upper.NO_PROXY).toBe('corp.example,.internal,127.0.0.1');
    const lower: NodeJS.ProcessEnv = { NODE_USE_ENV_PROXY: '1', no_proxy: 'corp.example' };
    exemptLoopback(lower);
    expect(lower.NO_PROXY).toBe('corp.example,127.0.0.1');
  });

  it('changes nothing when 127.0.0.1 or * is exempt already', () => {
    for (const value of ['127.0.0.1', 'a, 127.0.0.1 ,b', '*']) {
      const env: NodeJS.ProcessEnv = { NODE_USE_ENV_PROXY: '1', NO_PROXY: value };
      exemptLoopback(env);
      expect(env.NO_PROXY).toBe(value);
      expect(env.no_proxy).toBeUndefined();
    }
  });

  it('changes nothing when the proxy switch is not on: the shell\'s fetch ignores the proxy variables then', () => {
    for (const switchValue of [undefined, '', '0']) {
      const env: NodeJS.ProcessEnv = { NODE_USE_ENV_PROXY: switchValue, HTTPS_PROXY: 'http://proxy:3128' };
      exemptLoopback(env);
      expect(env.NO_PROXY).toBeUndefined();
      expect(env.no_proxy).toBeUndefined();
    }
  });
});
