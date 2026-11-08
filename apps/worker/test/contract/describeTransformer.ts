import { stat } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isSidecarOutput } from '@aim/core/plugins';
import type { MediaFile, SidecarOutput, Transformer, TransformerType } from '@aim/core/plugins';
import type { TestExportContext } from '../helpers/context.ts';

export interface TransformerFixture {
  type: TransformerType;
  config: unknown;
  /** At least two files the transform applies to, each readable until `breakFile` is called. */
  files: MediaFile[];
  ctx: TestExportContext;
  teardown(): Promise<void>;
  /** Makes a file unreadable (the usual fixture removes it from disk). */
  breakFile?(f: MediaFile): Promise<void>;
  /** What the transform must be seen to do on these files: `sidecars` it yields at least one `{ path, role: 'sidecar' }` (R537). */
  expect?: { sidecars?: true };
  /**
   * A grouped transform (R538): the suite calls `transform(files, ctx)` once over the whole fixture, as the stage does for one group,
   * instead of once per file, and expects at least one derived file (the merged one, which the stage puts on the first file's row).
   * It may hand back only some of the originals, the members it consumed (R570): a member it leaves out is left as it is by the stage.
   */
  groups?: true;
}

/** What a transform yields: a file (the original or a derived one) or a sidecar of its source. */
type Output = Partial<MediaFile> | SidecarOutput;

/** What the stage compares to tell the original from a derived file (`stage.ts`): relpath and path, never identity. */
const isOriginal = (out: Partial<MediaFile>, source: MediaFile): boolean => out.relpath === source.relpath && out.path === source.path;
/** Whether an output is the original of any of the call's files. */
const isAnyOriginal = (out: Partial<MediaFile>, sources: MediaFile[]): boolean => sources.some((s) => isOriginal(out, s));

/** A derived file's variant is a lower-case token, or none (the stage names it after the instance then). */
const VARIANT_TOKEN = /^[a-z0-9_-]+$/;

/** What each call is given, as the stage calls the transform: one file per call, or the whole fixture as one group (R538). */
const callsOf = (fixture: TransformerFixture): MediaFile[][] => (fixture.groups === true ? [fixture.files] : fixture.files.map((f) => [f]));

/** The outputs of one call of the transform: deep copies of `sources` go in (one file, or a group). */
async function outputsOf(transformer: Transformer, sources: MediaFile[], fixture: TransformerFixture): Promise<Output[]> {
  const outputs: Output[] = [];
  for await (const out of transformer.transform(sources.map((s) => structuredClone(s)), fixture.ctx)) outputs.push(out);
  return outputs;
}

/** The files among the outputs (the original and the derived ones), the sidecars left out. */
const filesAmong = (outputs: Output[]): Array<Partial<MediaFile>> => outputs.filter((out): out is Partial<MediaFile> => !isSidecarOutput(out as MediaFile | SidecarOutput));

/** The sidecars among the outputs. */
const sidecarsAmong = (outputs: Output[]): SidecarOutput[] => outputs.filter((out): out is SidecarOutput => isSidecarOutput(out as MediaFile | SidecarOutput));

/** The derived files and the sidecars of one pass over every file, sorted by path. */
async function derivedPaths(transformer: Transformer, fixture: TransformerFixture): Promise<string[]> {
  const paths: string[] = [];
  for (const sources of callsOf(fixture)) {
    // Sequential on purpose: the stage runs one unit at a time, and two runs must see the work dir the first left.
    for (const out of await outputsOf(transformer, sources, fixture)) {
      if (isSidecarOutput(out as MediaFile | SidecarOutput) || !isAnyOriginal(out, sources)) paths.push(String(out.path));
    }
  }
  return paths.sort((a, b) => a.localeCompare(b));
}

/** Whether `child` is `dir` or below it. */
const isUnder = (child: string, dir: string): boolean => {
  const rel = path.relative(dir, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/**
 * Behaviour every transform must have. Copy this into a new plugin's tests and call it with a
 * `setup()` that builds a fresh fixture (files, config, context) per case. The transform is called
 * as the stage calls it: once per file, with a one-element array holding a copy of the file, or, for a fixture with `groups`, once
 * with copies of all its files.
 */
export function describeTransformer(name: string, setup: () => Promise<TransformerFixture>): void {
  describe(`${name} transformer contract`, () => {
    let fixture: TransformerFixture;
    let transformer: Transformer;

    beforeEach(async () => {
      fixture = await setup();
      transformer = fixture.type.create('contract', fixture.type.config.parse(fixture.config));
    });

    afterEach(async () => {
      await fixture.teardown();
    });

    it('yields the original exactly once for each file it is given', async () => {
      expect(fixture.files.length).toBeGreaterThanOrEqual(2);
      for (const sources of callsOf(fixture)) {
        const outputs = filesAmong(await outputsOf(transformer, sources, fixture));
        // A group call may leave members out (R570); none may be yielded twice, and one at least is handed back.
        const times = sources.map((source) => outputs.filter((out) => isOriginal(out, source)).length);
        if (fixture.groups === true) {
          expect(Math.max(...times)).toBe(1);
          expect(times.every((n) => n <= 1)).toBe(true);
        } else {
          expect(times).toEqual(sources.map(() => 1));
        }
      }
    });

    it('yields at least one derived file for a group (R538)', async (t) => {
      if (fixture.groups !== true) return t.skip();
      const outputs = filesAmong(await outputsOf(transformer, fixture.files, fixture));
      expect(outputs.filter((out) => !isAnyOriginal(out, fixture.files)).length).toBeGreaterThanOrEqual(1);
    });

    it('gives every derived file a path that exists and a variant that is a lower-case token or none', async () => {
      const derived: Array<Partial<MediaFile>> = [];
      for (const sources of callsOf(fixture)) {
        const outputs = filesAmong(await outputsOf(transformer, sources, fixture));
        derived.push(...outputs.filter((out) => !isAnyOriginal(out, sources)));
      }
      for (const out of derived) {
        expect(typeof out.path).toBe('string');
        expect((await stat(out.path!)).isFile()).toBe(true);
        if (out.variant !== undefined && out.variant !== '') expect(out.variant).toMatch(VARIANT_TOKEN);
      }
    });

    it('gives every sidecar output a path that exists, and never also yields that path as a file (R537)', async () => {
      let seen = 0;
      for (const sources of callsOf(fixture)) {
        const outputs = await outputsOf(transformer, sources, fixture);
        const files = new Set(filesAmong(outputs).map((out) => out.path));
        for (const sidecar of sidecarsAmong(outputs)) {
          seen++;
          expect(typeof sidecar.path).toBe('string');
          expect((await stat(sidecar.path)).isFile()).toBe(true);
          expect(files.has(sidecar.path)).toBe(false);
          expect(Object.keys(sidecar).sort((a, b) => a.localeCompare(b))).toEqual(['path', 'role']);
        }
      }
      // A transform that declares sidecars must be seen to make one; any other may make none.
      if (fixture.expect?.sidecars === true) expect(seen).toBeGreaterThan(0);
    });

    it('throws for a file it cannot read, and still handles the others', async (t) => {
      const { breakFile, files } = fixture;
      // A fixture without `breakFile` is shown as skipped, never as a silent pass.
      if (breakFile === undefined) return t.skip();
      const [first, broken] = [files[0]!, files[1]!];
      await breakFile(broken);
      // A group is one call: a file it cannot read fails the group, which the stage then fails for every member.
      await expect(outputsOf(transformer, fixture.groups === true ? files : [broken], fixture)).rejects.toThrow();
      const outputs = filesAmong(await outputsOf(transformer, [first], fixture));
      const handedBack = outputs.filter((out) => isOriginal(out, first)).length;
      if (fixture.groups === true) expect(handedBack).toBeLessThanOrEqual(1);
      else expect(handedBack).toBe(1);
    });

    it('yields no derived file or sidecar after the job was cancelled, and may throw instead', async () => {
      const sources = callsOf(fixture)[0]!;
      let cancelled = false;
      const lateDerived: Output[] = [];
      try {
        for await (const out of transformer.transform(sources.map((s) => structuredClone(s)), fixture.ctx)) {
          if (cancelled && (isSidecarOutput(out as MediaFile | SidecarOutput) || !isAnyOriginal(out, sources))) lateDerived.push(out);
          fixture.ctx.cancel();
          cancelled = true;
        }
      } catch {
        // A throw under a cancel is the cancel itself (the stage does not count it as a failure).
        expect(fixture.ctx.cancelled()).toBe(true);
      }
      expect(lateDerived).toEqual([]);
    });

    it('creates ctx.workDir itself when it does not exist', async () => {
      fixture.ctx.workDir = path.join(fixture.ctx.workDir, 'not', 'yet', 'made');
      const derived = (await derivedPaths(transformer, fixture));
      for (const file of derived) expect(isUnder(file, fixture.ctx.workDir)).toBe(true);
      if (derived.length > 0) expect((await stat(fixture.ctx.workDir)).isDirectory()).toBe(true);
    });

    it('gives the same outputs, overwritten and never suffixed, when run twice over one work dir', async () => {
      const first = await derivedPaths(transformer, fixture);
      const second = await derivedPaths(transformer, fixture);
      expect(second).toEqual(first);
      expect(new Set(first).size).toBe(first.length);
    });
  });
}
