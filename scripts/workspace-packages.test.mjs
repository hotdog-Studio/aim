// The workspace's packages (`packages/*` and `apps/*`) and the places that must name each one, so a package added later fails here and
// not in a 15-minute Jenkins build (Task 217, review 1): the image's and the lane image's lists of manifests, Sonar's sources and tests,
// the coverage trees, and the version every package carries. Run with `node --test scripts/workspace-packages.test.mjs`
// (`corepack pnpm test:scripts` runs every scripts/*.test.mjs).
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { CONTEXT_FILES, laneDockerfile } from './lane-image.mjs';

const root = path.resolve(import.meta.dirname, '..');
const read = (file) => readFileSync(path.join(root, file), 'utf8');

/** The workspace's packages as repo-relative folders with a forward slash: every folder of `packages` and `apps` that holds a package.json. */
const packages = ['packages', 'apps'].flatMap((group) =>
  readdirSync(path.join(root, group), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(path.join(root, group, entry.name, 'package.json')))
    .map((entry) => `${group}/${entry.name}`),
);

/**
 * A package that is rightly absent from a list, with the reason: the lists below name each one, or this table says why not.
 * Empty today: every package is in every list.
 */
const NOT_LISTED = {
  dockerfile: {},
  laneImage: {},
  sonarSources: {},
  sonarTests: {},
  coverage: {},
};

const csv = (value) => value.split(',').map((entry) => entry.trim());
const property = (text, name) => {
  const line = text.split('\n').find((l) => l.startsWith(`${name}=`));
  assert.ok(line, `sonar-project.properties has no ${name}`);
  return csv(line.slice(name.length + 1));
};

describe('the workspace has the packages this test expects', () => {
  it('finds core, worker, web and desktop (so the lists below are not checked against nothing)', () => {
    assert.deepEqual([...packages].sort((a, b) => a.localeCompare(b)), ['apps/desktop', 'apps/web', 'apps/worker', 'packages/core']);
  });
});

describe('every package carries the root package\'s version (docs/versioning.md, "Starting a sprint")', () => {
  const rootVersion = JSON.parse(read('package.json')).version;

  it('has a root version of the form 1.N.0', () => {
    assert.match(rootVersion, /^1\.\d+\.0$/);
  });

  for (const dir of packages) {
    it(`${dir}/package.json`, () => {
      assert.equal(JSON.parse(read(`${dir}/package.json`)).version, rootVersion);
    });
  }
});

describe('every package\'s manifest is copied before the frozen install', () => {
  const dockerfile = read('Dockerfile');
  const lane = laneDockerfile('1.2');

  for (const dir of packages) {
    const manifest = `${dir}/package.json`;
    it(`${manifest} is in the Dockerfile's deps stage`, (t) => {
      if (NOT_LISTED.dockerfile[dir]) return t.skip(NOT_LISTED.dockerfile[dir]);
      assert.ok(dockerfile.includes(`COPY ${manifest} ${dir}/\n`), `the Dockerfile does not copy ${manifest} to ${dir}/`);
    });
    it(`${manifest} is a lane image context file and is copied by its Dockerfile`, (t) => {
      if (NOT_LISTED.laneImage[dir]) return t.skip(NOT_LISTED.laneImage[dir]);
      assert.ok(CONTEXT_FILES.includes(manifest), `lane-image.mjs CONTEXT_FILES lacks ${manifest}`);
      assert.ok(lane.includes(`COPY --chown=node:node ${manifest} /w/${dir}/\n`), `the lane image's Dockerfile does not copy ${manifest}`);
    });
  }
});

describe('every package\'s source is measured and analysed', () => {
  const sonar = read('sonar-project.properties');
  const vitest = read('vitest.config.ts');
  const includeLine = vitest.split('\n').find((l) => l.trim().startsWith('include: ['));

  it('finds the coverage include line of vitest.config.ts', () => {
    assert.ok(includeLine, 'vitest.config.ts has no `include: [` line');
  });

  for (const dir of packages.filter((d) => existsSync(path.join(root, d, 'src')))) {
    it(`${dir}/src is in sonar.sources and sonar.tests`, (t) => {
      if (NOT_LISTED.sonarSources[dir] && NOT_LISTED.sonarTests[dir]) return t.skip(NOT_LISTED.sonarSources[dir]);
      assert.ok(property(sonar, 'sonar.sources').includes(`${dir}/src`), `sonar.sources lacks ${dir}/src`);
      assert.ok(property(sonar, 'sonar.tests').includes(`${dir}/src`), `sonar.tests lacks ${dir}/src`);
    });
    it(`${dir}/src is in coverage.include`, (t) => {
      if (NOT_LISTED.coverage[dir]) return t.skip(NOT_LISTED.coverage[dir]);
      assert.ok(includeLine.includes(`'${dir}/src'`), `coverage.include lacks ${dir}/src`);
    });
  }
});
