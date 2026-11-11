#!/usr/bin/env node
// The real-tool lane's loud assert (Task 171, R534): asks every tool of scripts/lane-tools.mjs whether it answers, before a
// single suite starts. The suites skip themselves when a binary is missing (right on a developer's machine); on CI a missing tool is
// a red build, so the lane runs this first. It lists EVERY tool that failed, not the first, and exits 1; with all of them answering
// it exits 0.
//
//   node scripts/assert-lane-tools.mjs        # in the lane image (the repo's Dockerfile holds the pins)
import console from 'node:console';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { ascmhlVersion, dockerfilePin, probesFor } from './lane-tools.mjs';
import { runner } from './run.mjs';

const ROOT = path.join(import.meta.dirname, '..');
/** A tool that has to answer with its help or version exits 0; hugin_executor's help exits 255 (it wants a project). */
const OK_EXITS = new Set([0, 255]);

/** The pins the probes compare against, from the repo's Dockerfile and scripts/ascmhl-requirements.txt. */
export function pinsOf(dockerfile, requirements) {
  return {
    rclone: dockerfilePin(dockerfile, 'RCLONE_VERSION'),
    restic: dockerfilePin(dockerfile, 'RESTIC_VERSION'),
    dnglab: dockerfilePin(dockerfile, 'DNGLAB_VERSION'),
    immich: dockerfilePin(dockerfile, 'IMMICH_CLI_VERSION'),
    ascmhl: ascmhlVersion(requirements),
  };
}

/**
 * Runs every probe through `runSync(cmd, args)` (spawnSync's result shape); returns one `{ name, ok, problem }` per probe. A tool that
 * cannot start (not on PATH), exits with another code, or answers something else than its probe expects is a problem.
 */
export function checkTools(probes, runSync) {
  return probes.map(({ name, cmd, args, expect }) => {
    const res = runSync(cmd, args);
    if (res.error !== undefined && res.error !== null) {
      return { name, ok: false, problem: `not found or cannot start (${res.error.code ?? res.error.message})` };
    }
    if (!OK_EXITS.has(res.status)) {
      const how = res.status ?? 'by ' + String(res.signal);
      return { name, ok: false, problem: `exited ${how}` };
    }
    const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
    if (expect !== undefined && !expect(out)) {
      return { name, ok: false, problem: `answered something else than expected: ${out.trim().split('\n')[0]?.slice(0, 120) ?? ''}` };
    }
    return { name, ok: true, problem: undefined };
  });
}

function main() {
  const dockerfile = readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  const requirements = readFileSync(path.join(ROOT, 'scripts', 'ascmhl-requirements.txt'), 'utf8');
  const { runSync } = runner(ROOT, process.env);
  const results = checkTools(probesFor(pinsOf(dockerfile, requirements)), (cmd, args) =>
    runSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }),
  );
  for (const r of results) console.log(r.ok ? `ok       ${r.name}` : `MISSING  ${r.name}: ${r.problem}`);
  const bad = results.filter((r) => !r.ok);
  if (bad.length > 0) {
    console.error(
      `assert-lane-tools: ${bad.length} of ${results.length} tools failed (${bad.map((r) => r.name).join(', ')}): the real-tool lane never skips a tool, it fails`,
    );
    return 1;
  }
  console.log(`assert-lane-tools: all ${results.length} tools answer`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
