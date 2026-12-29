// Pins what the Linux Dockerfile must keep now that the arm64 image is the only platform image built from it besides the controller's
// amd64 one: no memory option for the web build (by design, there is no cap), and that no Windows image's file is left in its build
// context. The Dockerfile is text, so this reads it.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const ROOT = path.join(import.meta.dirname, '..');
const read = (name) => readFileSync(path.join(ROOT, name), 'utf8');

describe('the Linux Dockerfile', () => {
  it('is not changed by the platform images: no memory option for the web build, nothing for arm64 (by design, there is no memory cap)', () => {
    const linux = read('Dockerfile');
    assert.ok(!/NODE_BUILD_OPTIONS|NODE_OPTIONS|max-old-space/.test(linux));
    assert.ok(linux.includes('\nRUN pnpm --filter @aim/web build\n'));
  });

  it('is the only Dockerfile of the repository: the Windows image has no file and no .dockerignore line', () => {
    assert.ok(existsSync(path.join(ROOT, 'Dockerfile')));
    assert.ok(!existsSync(path.join(ROOT, `Dockerfile.${'windows'}`)));
    const listed = read('.dockerignore').split('\n').filter((line) => line.trim() !== '' && !line.startsWith('#'));
    assert.ok(!listed.some((line) => /windows/i.test(line)), 'the ignore file lists nothing of the Windows image');
  });
});

/**
 * What is wrong with the one RUN of the licences stage: every step after the first starts with ` && ` and every line but the last ends with ` \`, so a failed download or a hash
 * that does not match ends the build instead of being followed by the next step.
 */
function chainProblems(text) {
  const all = text.split('\n');
  const first = all.findIndex((line) => line.startsWith('RUN mkdir -p /licences/'));
  if (first === -1) return ['no RUN of the licences stage'];
  const last = all.findIndex((line, i) => i >= first && !line.endsWith(' \\'));
  const chain = all.slice(first, last + 1);
  const problems = chain.filter((line, i) => i > 0 && !line.startsWith(' && ')).map((line) => `not chained with &&: ${line}`);
  const checks = chain.filter((line) => line.includes('sha256sum -c -')).length;
  if (checks !== 3) problems.push(`${checks} checks in the RUN, not 3`);
  return problems;
}

describe('the licence texts of the programs the image downloads, and AIM\'s own licence and notices', () => {
  const dockerfile = read('Dockerfile');
  const lines = dockerfile.split('\n');
  const runtime = dockerfile.slice(dockerfile.lastIndexOf('\nFROM ') + 1);
  // Each program, the project it comes from, the text it keeps, and where the image puts that text.
  const PROGRAMS = [
    { name: 'rclone', arg: 'RCLONE', repo: 'rclone/rclone', file: 'COPYING' },
    { name: 'restic', arg: 'RESTIC', repo: 'restic/restic', file: 'LICENSE' },
    { name: 'dnglab', arg: 'DNGLAB', repo: 'dnglab/dnglab', file: 'LICENSE' },
  ];

  for (const { name, arg, repo, file } of PROGRAMS) {
    it(`pins ${name}'s licence text by the hash of the file, one line beside the version`, () => {
      const versionAt = lines.findIndex((line) => line.startsWith(`ARG ${arg}_VERSION=`));
      const hashAt = lines.findIndex((line) => line.startsWith(`ARG ${arg}_LICENCE_SHA256=`));
      assert.ok(versionAt >= 0 && hashAt > versionAt, `ARG ${arg}_LICENCE_SHA256 comes after ARG ${arg}_VERSION`);
      assert.match(lines[hashAt], /^ARG [A-Z]+_LICENCE_SHA256=[0-9a-f]{64}$/);
    });

    it(`downloads ${name}'s licence text at the pinned version and refuses the image build unless its SHA-256 matches`, () => {
      const download = `https://github.com/${repo}/raw/v\${${arg}_VERSION}/${file}`;
      const at = lines.findIndex((line) => line.includes(download));
      assert.ok(at >= 0, `the Dockerfile downloads ${download}`);
      assert.match(lines[at], /curl -fsSL -o "\/licences\//, 'curl follows the redirect to raw.githubusercontent.com (-L) and fails on an error status');
      const checked = lines.slice(at, at + 3).join('\n');
      assert.ok(checked.includes(`echo "$${arg}_LICENCE_SHA256  /licences/${name}/${file}" | sha256sum -c -`), `${name}'s text is checked with sha256sum -c`);
    });

    it(`copies ${name}'s licence text into /usr/share/doc/${name} of the runtime stage`, () => {
      assert.ok(runtime.includes(`COPY --from=licences /licences/${name}/${file} /usr/share/doc/${name}/${file}\n`), `the runtime stage copies ${name}'s ${file}`);
    });
  }

  it('chains the downloads and their checks with && in one RUN, so a text that does not match fails the build', () => {
    assert.deepEqual(chainProblems(dockerfile), []);
    // The test has teeth: any one `&&` of the chain turned into `;` (the build would go on past a failed check) is found.
    const chain = lines.slice(lines.findIndex((line) => line.startsWith('RUN mkdir -p /licences/')));
    for (let i = 1; i < chain.findIndex((line) => !line.endsWith(' \\')) + 1; i += 1) {
      const changed = dockerfile.replace(chain[i], chain[i].replace(' && ', ' ; '));
      assert.notDeepEqual(chainProblems(changed), [], `line ${i + 1} of the RUN with ; instead of &&`);
    }
  });

  it('takes the three downloads in a stage of their own that starts from the dnglab stage, which has curl and the certificates', () => {
    const stage = lines.findIndex((line) => line === 'FROM dnglab AS licences');
    assert.ok(stage >= 0, 'a stage `licences` starts from `dnglab`');
    const body = lines.slice(stage, lines.findIndex((line, i) => i > stage && line.startsWith('FROM '))).join('\n');
    for (const { arg } of PROGRAMS) {
      assert.ok(body.includes(`\nARG ${arg}_VERSION\n`), `${arg}_VERSION is taken into the stage`);
      assert.ok(body.includes(`\nARG ${arg}_LICENCE_SHA256\n`), `${arg}_LICENCE_SHA256 is taken into the stage`);
    }
    assert.ok(!body.includes('apt-get'), 'no second apt-get: curl comes from the dnglab stage');
  });

  it("copies AIM's own licence and the notices into /app, beside start.mjs", () => {
    assert.ok(runtime.includes('\nWORKDIR /app\n'));
    assert.ok(runtime.includes('\nCOPY LICENSE THIRD-PARTY-NOTICES.md ./\n'), 'the runtime stage copies both files into the working folder, /app');
    assert.ok(runtime.indexOf('\nWORKDIR /app\n') < runtime.indexOf('\nCOPY LICENSE THIRD-PARTY-NOTICES.md ./\n'), 'after WORKDIR /app');
  });

  it('lets both files into the build context', () => {
    const ignored = read('.dockerignore').split('\n').map((line) => line.trim());
    assert.ok(!ignored.includes('LICENSE') && !ignored.includes('THIRD-PARTY-NOTICES.md'));
    assert.ok(existsSync(path.join(ROOT, 'LICENSE')) && existsSync(path.join(ROOT, 'THIRD-PARTY-NOTICES.md')));
  });
});
