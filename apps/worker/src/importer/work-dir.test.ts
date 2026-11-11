import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { workDirOf, workRootOf } from './work-dir.ts';

describe('work dirs', () => {
  it('keeps every job’s work dir under <config>/work, named by the job id', () => {
    expect(workRootOf('/config')).toBe(path.join('/config', 'work'));
    expect(workDirOf('/config', 7)).toBe(path.join('/config', 'work', '7'));
    expect(path.dirname(workDirOf('/cfg/aim', 12))).toBe(workRootOf('/cfg/aim'));
  });

  it('gives two jobs two dirs', () => {
    expect(workDirOf('/config', 1)).not.toBe(workDirOf('/config', 11));
  });
});
