import { rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Platform } from '@aim/core/platform';
import type { ExportContext, MediaFile } from '@aim/core/plugins';
import { renameRetry } from '../fsutil.ts';
import { MAX_FILE_BYTES, MAX_PIXELS, RESULT_PREFIX } from './heif-wasm.ts';
import { runTool, ToolError } from './tools.ts';

/**
 * How the HEIC/HEIF transform decodes a picture, one way per platform. Linux keeps libheif's command-line tools (`heif-convert`,
 * `heif-info`; the Debian package the image installs). A system with no such tools (Windows, macOS) decodes with libheif as
 * WebAssembly (`libheif-js`, `heif-wasm.ts`) in a child process of its own: a HEIC off a camera card is hostile input, and a file that
 * makes the decoder run out of memory or spin must cost that one process and nothing more. The child runs under a time limit, the job's
 * cancel ends it, and it writes a `.part` that is renamed into place only when it finished.
 */

export type DecoderKind = 'tools' | 'wasm';

/** The decoder a platform gets: the tools where the image installs them (Linux), the built-in one everywhere else. */
export const decoderKindFor = (platform: Platform): DecoderKind => (platform === 'linux' ? 'tools' : 'wasm');

/** What a decoder is told besides the file: the JPEG quality and where to say a line once per job. */
export interface DecodeNotes {
  quality: number;
  /** A job-log line said once per job under `key` (the transform's `sayOnce`). */
  say(key: string, line: string): void;
}

export interface HeifDecoder {
  readonly kind: DecoderKind;
  /** Writes the JPEG of `file`'s primary image at `out`; throws, leaving nothing at `out`, when it cannot. */
  toJpeg(file: MediaFile, out: string, ctx: ExportContext, notes: DecodeNotes): Promise<void>;
}

/** Calls `fire` after `ms` and gives back what cancels it: the clock the bound runs on, replaced by a test that advances it itself. */
export type BoundTimer = (fire: () => void, ms: number) => () => void;

const realTimer: BoundTimer = (fire, ms) => {
  const timer = setTimeout(fire, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

/** One decode may take three minutes (a 100-megapixel picture takes about 8 s on a desktop; the rest is margin for a slow disk or an antivirus scan). */
export const DECODE_TIMEOUT_MS = 180_000;

/**
 * The child's entry file, beside the module that is running: in development and under test that is the `.ts` source next to this one
 * (Node strips the types), in the production bundle `heif-wasm-child.mjs` next to `main.mjs` (tsup builds it as its own entry).
 */
export function childEntryOf(moduleUrl: string): string {
  const here = fileURLToPath(moduleUrl);
  return path.join(path.dirname(here), here.endsWith('.ts') ? 'heif-wasm-child.ts' : 'heif-wasm-child.mjs');
}

export interface WasmDecoderOptions {
  /** The program that runs the child: AIM's own Node. */
  execPath?: string;
  childPath?: string;
  timeoutMs?: number;
  /** The clock the time bound runs on (a timer that fires after `timeoutMs`); a test gives one it advances. */
  timer?: BoundTimer;
  maxPixels?: number;
  maxFileBytes?: number;
}

interface ChildResult {
  images: number;
  primary: number;
}

/** The child's one result line, or undefined for any other line. */
function resultOf(line: string): ChildResult | undefined {
  if (!line.startsWith(RESULT_PREFIX)) return undefined;
  try {
    const parsed = JSON.parse(line.slice(RESULT_PREFIX.length)) as Partial<ChildResult>;
    return Number.isInteger(parsed.images) && Number.isInteger(parsed.primary) ? (parsed as ChildResult) : undefined;
  } catch {
    return undefined;
  }
}

const NAME = 'the built-in HEIC decoder';

/** The last line the child wrote to stderr, which is the reason it gives (its warnings come before it). */
const lastLine = (text: string): string => text.split(/\r\n|\r|\n/).filter((line) => line.trim() !== '').at(-1)?.trim() ?? '';

/** A failed run in words for the job log: the child's own reason, a timeout, or what a death with no word probably was. */
function explain(error: unknown): Error {
  if (!(error instanceof ToolError)) return new Error(`${NAME} could not start: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  const said = lastLine(error.stderr);
  if (error.kind === 'exit') return new Error(said === '' ? `${NAME} stopped with code ${error.code} and no message (out of memory?)` : said, { cause: error });
  return new Error(said === '' ? `${NAME} was ended by the system (out of memory?)` : `${NAME} could not start: ${said}`, { cause: error });
}

/** The built-in decoder: a Node child per file (see the head of this file). */
export function createWasmDecoder(opts: WasmDecoderOptions = {}): HeifDecoder {
  const execPath = opts.execPath ?? process.execPath;
  const childPath = opts.childPath ?? childEntryOf(import.meta.url);
  const timeoutMs = opts.timeoutMs ?? DECODE_TIMEOUT_MS;
  const timer = opts.timer ?? realTimer;
  const maxPixels = opts.maxPixels ?? MAX_PIXELS;
  const maxFileBytes = opts.maxFileBytes ?? MAX_FILE_BYTES;
  return {
    kind: 'wasm',
    async toJpeg(file, out, ctx, notes) {
      const part = `${out}.part`;
      await rm(part, { force: true });
      const reports: ChildResult[] = [];
      try {
        // `--no-warnings`: Node's notice that it runs TypeScript (development) must not be what a failure's last stderr line says.
        const args = ['--no-warnings', childPath, file.path, part, String(notes.quality), String(maxPixels), String(maxFileBytes)];
        // The bound is this decoder's own, on `timer`: when it fires the child is ended through the same signal a cancel uses.
        const bound = new AbortController();
        let timedOut = false;
        const stopTimer = timer(() => {
          timedOut = true;
          bound.abort();
        }, timeoutMs);
        const signal = ctx.signal === undefined ? bound.signal : AbortSignal.any([ctx.signal, bound.signal]);
        try {
          await runTool(execPath, args, {
            ctx: { cancelled: () => ctx.cancelled(), signal },
            onProgress: (line) => {
              const report = resultOf(line);
              if (report !== undefined) reports.push(report);
            },
          });
        } catch (e) {
          if (ctx.cancelled()) throw new Error(`${NAME} cancelled`, { cause: e });
          throw timedOut ? new Error(`${NAME} timed out after ${timeoutMs / 1000} s`, { cause: e }) : explain(e);
        } finally {
          stopTimer();
        }
        const result = reports.at(-1);
        if (result === undefined) throw new Error(`${NAME} finished without saying what it made`);
        if (await stat(part).then((s) => s.size === 0, () => true)) throw new Error(`${NAME} said it was done but wrote no file`);
        await renameRetry(part, out);
        if (result.images > 1) {
          notes.say('images', `${file.relpath} holds ${result.images} images; converting the primary one (${result.primary}), as for every such file of the job`);
        }
      } finally {
        await rm(part, { force: true });
      }
    },
  };
}
