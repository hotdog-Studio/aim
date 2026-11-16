import { LANE_RUN_ENV, LANE_SUITES } from '../../../scripts/lane-suites.mjs';
import { resolveTool } from '../src/tools.ts';
import { hermeticTools, isLaneRun, isLaneSuite, repoFile } from './helpers/hermetic.ts';

// The worker project's setup (apps/worker/test/hermetic-tools.ts, named in vitest.config.ts) keeps a unit test from starting a program that ships
// with AIM. Dropping it from the config, or a path match that stops matching, fails the first two cases, whatever the run was started with.
describe('the worker project is hermetic about the programs that ship with AIM', () => {
  it('gives this unit test no bundled tools folder, whatever the run was started with', () => {
    expect(isLaneSuite(expect.getState().testPath)).toBe(false);
    expect(process.env.AIM_BUNDLED_TOOLS_DIR).toBe('');
  });

  it('therefore never resolves a program as bundled: a lookup of rclone answers nothing, or PATH, or a tools folder, whichever of those holds it here', async () => {
    const found = await resolveTool('rclone');
    expect(found?.via).not.toBe('bundled');
  });

  it('leaves every real-tool lane suite the tools it was given when the run is the lane, on either spelling of its path', () => {
    for (const suite of LANE_SUITES) {
      for (const spelling of [repoFile(suite), repoFile(suite).replaceAll('/', '\\')]) {
        const env: NodeJS.ProcessEnv = { AIM_BUNDLED_TOOLS_DIR: 'C:/tools', ...LANE_RUN_ENV };
        hermeticTools(spelling, env);
        expect(env).toEqual({ AIM_BUNDLED_TOOLS_DIR: 'C:/tools', ...LANE_RUN_ENV });
      }
    }
  });

  it("takes the folder away from a lane suite too in any other run (the unit run, the gate's test:ci): its real-tool cases skip there when the fetched folder is the only source of tools", () => {
    for (const suite of LANE_SUITES) {
      const env: NodeJS.ProcessEnv = { AIM_BUNDLED_TOOLS_DIR: 'C:/tools' };
      hermeticTools(repoFile(suite), env);
      expect(env).toEqual({ AIM_BUNDLED_TOOLS_DIR: '' });
    }
  });

  it('knows the lane run by its variable, exactly', () => {
    expect(isLaneRun({})).toBe(false);
    expect(isLaneRun({ AIM_REAL_TOOL_LANE: '0' })).toBe(false);
    expect(isLaneRun({ AIM_REAL_TOOL_LANE: '' })).toBe(false);
    expect(isLaneRun({ ...LANE_RUN_ENV })).toBe(true);
    expect(LANE_RUN_ENV).toEqual({ AIM_REAL_TOOL_LANE: '1' });
  });

  it('takes the folder away from every other file, set or not', () => {
    for (const file of [repoFile('apps/worker/src/commands.test.ts'), repoFile('apps/worker/src/importer.test.ts'), repoFile('apps/worker/test/hermetic-tools.test.ts')]) {
      const set: NodeJS.ProcessEnv = { AIM_BUNDLED_TOOLS_DIR: 'C:/tools', KEEP: '1' };
      hermeticTools(file, set);
      expect(set).toEqual({ AIM_BUNDLED_TOOLS_DIR: '', KEEP: '1' });
      const unset: NodeJS.ProcessEnv = {};
      hermeticTools(file, unset);
      expect(unset).toEqual({ AIM_BUNDLED_TOOLS_DIR: '' });
    }
  });

  it('refuses a setup that does not know its test file, rather than strip the tools from the lane by guessing', () => {
    expect(() => isLaneSuite(undefined)).toThrow('the test file of this setup is unknown');
    expect(() => isLaneSuite('')).toThrow('unknown');
  });
});
