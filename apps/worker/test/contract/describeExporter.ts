import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ExportContext, Exporter, ExporterType, FileResult, MediaFile } from '@aim/core/plugins';

export interface ExporterFixture {
  type: ExporterType;
  config: unknown;
  /** At least three files, each readable until `breakFile` is called. */
  files: MediaFile[];
  ctx: ExportContext & { cancel(): void; progressCalls: unknown[] };
  teardown(): Promise<void>;
  /** Makes a file unreadable (the folder fixture removes it from disk). */
  breakFile?(f: MediaFile): Promise<void>;
}

export interface DescribeExporterOptions {
  /**
   * The exporter runs child processes (rclone's rcd, a script): each case and hook gets the 20 s bound the sprint conventions
   * require for such cases, because the gate runs them under load and a first call can start the process. An exporter whose
   * cases take longer even on a quiet box (restic: init and snapshots, 18.7 s in a Linux gate) declares its own bound,
   * `{ timeoutMs: 60_000 }`; the meta-test then checks every case against that.
   */
  spawnsChildren?: boolean | { timeoutMs: number };
}

/** The bound of a case that waits on a child process (the conventions' 20 s). */
export const CHILD_PROCESS_TIMEOUT_MS = 20_000;

async function collect(exporter: Exporter, fixture: ExporterFixture): Promise<FileResult[]> {
  const results: FileResult[] = [];
  for await (const r of exporter.export(fixture.files, fixture.ctx)) results.push(r);
  return results;
}

/**
 * Behaviour every exporter must have. Copy this into a new plugin's tests and call it
 * with a `setup()` that builds a fresh fixture (files, config, context) per case.
 */
export function describeExporter(name: string, setup: () => Promise<ExporterFixture>, options: DescribeExporterOptions = {}): void {
  const { spawnsChildren } = options;
  let bound: number | undefined;
  if (typeof spawnsChildren === 'object') bound = spawnsChildren.timeoutMs;
  else if (spawnsChildren) bound = CHILD_PROCESS_TIMEOUT_MS;
  describe(`${name} exporter contract`, () => {
    let fixture: ExporterFixture;
    let exporter: Exporter;
    /** The bound each case below actually runs under, by its name: what vitest gave the case, not what this file passed. */
    const boundOf = new Map<string, number>();
    /** The cases registered below, by title: what the meta-test must have seen run. */
    const registered: string[] = [];
    const contractIt = (title: string, fn: () => Promise<void>, timeout?: number): void => {
      registered.push(title);
      it(title, fn, timeout);
    };

    beforeEach(async ({ task }) => {
      boundOf.set(task.name, task.timeout);
      fixture = await setup();
      exporter = fixture.type.create('contract', fixture.type.config.parse(fixture.config));
    }, bound);

    afterEach(async () => {
      await fixture.teardown();
    }, bound);

    contractIt('has a stable validate()', async () => {
      const first = await exporter.validate(fixture.ctx);
      const second = await exporter.validate(fixture.ctx);
      expect(second).toEqual(first);
    }, bound);

    contractIt('yields exactly one result per file, with a location unless failed', async () => {
      const results = await collect(exporter, fixture);
      expect(results).toHaveLength(fixture.files.length);
      const byPath = (a: string, b: string): number => a.localeCompare(b);
      expect(results.map((r) => r.file.relpath).sort(byPath)).toEqual(fixture.files.map((f) => f.relpath).sort(byPath));
      for (const r of results) {
        expect(['done', 'skipped']).toContain(r.status);
        expect(r.location).toBeTruthy();
      }
    }, bound);

    contractIt('reports a per-file error as failed without throwing', async () => {
      const { breakFile, files } = fixture;
      if (breakFile === undefined) return;
      const broken = files[1];
      await breakFile(broken);
      const results = await collect(exporter, fixture);
      expect(results).toHaveLength(files.length);
      for (const r of results) {
        if (r.file.relpath === broken.relpath) {
          expect(r.status).toBe('failed');
          expect(r.error).toBeTruthy();
        } else {
          expect(r.status).toBe('done');
        }
      }
    }, bound);

    contractIt('reports progress at least once', async () => {
      await collect(exporter, fixture);
      expect(fixture.ctx.progressCalls.length).toBeGreaterThan(0);
    }, bound);

    contractIt('stops without yielding the remaining files once cancelled', async () => {
      const results: FileResult[] = [];
      for await (const r of exporter.export(fixture.files, fixture.ctx)) {
        results.push(r);
        fixture.ctx.cancel();
      }
      expect(results).toHaveLength(1);
    }, bound);

    contractIt('skips every file on a second export of the same files', async () => {
      await collect(exporter, fixture);
      const again = await collect(exporter, fixture);
      expect(again).toHaveLength(fixture.files.length);
      for (const r of again) {
        expect(r.status).toBe('skipped');
        expect(r.location).toBeTruthy();
      }
    }, bound);

    // Last, so it reads what every case above ran under (vitest runs a file's cases in order).
    if (bound !== undefined) {
      it('ran every case above under the declared child-process bound', ({ task }) => {
        const others = [...boundOf].filter(([name]) => name !== task.name);
        expect(others.map(([name]) => name)).toEqual(registered);
        expect(registered.length).toBeGreaterThan(0);
        expect(others.filter(([, timeout]) => timeout !== bound)).toEqual([]);
      }, bound);
    }
  });
}
