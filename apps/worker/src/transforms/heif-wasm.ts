import { readFileSync } from 'node:fs';
import { readFile, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import sharp from 'sharp';

/**
 * The built-in HEIC/HEIF decoder: libheif compiled to WebAssembly (the `libheif-js` package, whose `.wasm` file ships inside it), for
 * a system that has no libheif command-line tools (Windows, macOS). It decodes the file's primary image to 8-bit RGB the way
 * `heif-convert` does (libheif applies the rotation, mirror and crop properties and the colour matrix the file signals itself) and
 * sharp writes the JPEG. A HEIC is hostile input: this module is only ever run in a child process of its own (`heif-wasm-child.ts`,
 * started by `heif-decode.ts` with AIM's own Node under a time limit that the job's cancel also ends), so a file that makes the decoder
 * run out of memory or spin takes that process down and nothing else; the caps below refuse the worst before any pixel is made.
 */

/**
 * The largest picture it decodes: 64 megapixels (a 61 MP Sony file fits, a 102 MP medium-format one is refused with a message). The decoder
 * needs about 17 bytes of memory per pixel at its peak, so the cap keeps one decode near 1.1 GB. Measured on a desktop with the file's
 * own tiles: 12 MP 1.9 s and 290 MB, 48 MP 7.2 s and 870 MB, 100 MP 13 s and 1.7 GB.
 */
export const MAX_PIXELS = 64_000_000;
/** The largest file it reads into memory. */
export const MAX_FILE_BYTES = 256 * 1024 * 1024;
/** What the child's one line of stdout starts with; the rest is the result as JSON. */
export const RESULT_PREFIX = 'aim-heif ';

/** A refusal in words for the job log: the file is not one this decoder can turn into a picture. */
export class HeifWasmError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'HeifWasmError';
  }
}

export interface ConvertRequest {
  src: string;
  /** Where the JPEG is written; the caller gives a `.part` name and renames it when this resolves. */
  out: string;
  /** 1 to 100. */
  quality: number;
  maxPixels: number;
  maxFileBytes: number;
}

export interface ConvertResult {
  width: number;
  height: number;
  /** How many top-level images the file holds. */
  images: number;
  /** The position (from 1) of the one converted: the file's primary image, or the first when none says so. */
  primary: number;
}

// --- libheif-js -------------------------------------------------------------------------------------------

/** The part of libheif-js's wrapper this uses (the package ships no types for it): its images, and the C API underneath, which is exported with it. */
interface HeifImage {
  /** The embind object for libheif's `heif_image_handle`; `$$.ptr` is the C pointer the low-level calls take. */
  handle: { $$: { ptr: number } };
  get_width(): number;
  get_height(): number;
  is_primary(): boolean;
  free(): void;
}
interface Enum {
  value: number;
}
interface Libheif {
  HeifDecoder: new () => { decoder: unknown; decode(file: Uint8Array): HeifImage[] };
  /** The wasm heap; it is replaced when the heap grows, so it is read through the module each time and never kept. */
  HEAPU8: Uint8Array;
  HEAP32: Int32Array;
  heif_colorspace: { heif_colorspace_RGB: Enum };
  heif_chroma: { heif_chroma_interleaved_RGBA: Enum };
  heif_channel: { heif_channel_interleaved: Enum };
  heif_context_free(context: unknown): void;
  _malloc(bytes: number): number;
  _free(pointer: number): void;
  _heif_decoding_options_alloc(): number;
  _heif_decoding_options_free(options: number): void;
  /** Gives its `heif_error` through `error` (a 12-byte struct: code, subcode, message pointer). */
  _heif_decode_image(error: number, handle: number, image: number, colorspace: number, chroma: number, options: number): void;
  _heif_image_get_plane_readonly(image: number, channel: number, stride: number): number;
  _heif_image_get_width(image: number, channel: number): number;
  _heif_image_get_height(image: number, channel: number): number;
  _heif_image_release(image: number): void;
}

let loaded: Libheif | undefined;

/** The WebAssembly module, instantiated once per process from the `.wasm` file the package carries (nothing is fetched). */
function libheif(): Libheif {
  if (loaded === undefined) {
    const nodeRequire = createRequire(import.meta.url);
    const factory = nodeRequire('libheif-js/libheif-wasm/libheif.js') as (options: { wasmBinary: Buffer }) => Libheif;
    loaded = factory({ wasmBinary: readFileSync(nodeRequire.resolve('libheif-js/libheif-wasm/libheif.wasm')) });
  }
  return loaded;
}

/** What libheif-js tells `console.log` (it has no other way to say why a file failed): strings and the `message` of error objects. */
function sayings(args: unknown[]): string {
  const words = args.flatMap((arg) => {
    if (typeof arg === 'string') return [arg];
    const message = (arg as { message?: unknown } | null)?.message;
    return typeof message === 'string' ? [message] : [];
  });
  return words.join(': ');
}

/** Runs `work` with `console.log` collecting libheif-js's messages instead of printing them; returns them with the result. */
async function collecting<T>(work: () => Promise<T>): Promise<{ done: T | undefined; failure: unknown; said: string[] }> {
  const said: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => {
    said.push(sayings(args));
  };
  try {
    return { done: await work(), failure: undefined, said };
  } catch (error) {
    return { done: undefined, failure: error, said };
  } finally {
    console.log = log;
  }
}

const reason = (said: string[]): string => {
  const text = said.filter((line) => line !== '').join('; ');
  return text === '' ? '' : `: ${text}`;
};

const megapixels = (pixels: number): string => `${(pixels / 1_000_000).toFixed(1)} megapixels`;
const sizeOf = (bytes: number): string => (bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MiB` : `${bytes} bytes`);

/**
 * Where `strict_decoding` is in libheif 1.23's `heif_decoding_options` on wasm32 (the `version` and `ignore_transformations` bytes,
 * three pointers from offset 4, `convert_hdr_to_8bit` at 20). Set, a tile or a slice that cannot be read is an error; unset, libheif
 * conceals it and a grid with its tail cut off decodes as a picture with a green fill where the missing tiles were: a wrong picture. The
 * pinned package version (heif-wasm.test.ts asserts it) and the truncated-file cases there are what keep this offset true.
 *
 * What the decode asks for, so that a 10-bit file has one stated behaviour: 8-bit interleaved RGBA, `strict_decoding` set, and every other
 * option (`ignore_transformations`, `convert_hdr_to_8bit` at byte 20) left at libheif's default of 0 (nobody read what options `heif-convert` runs
 * with; the lane case below compares the pictures, not the settings). A 10-bit file is therefore DECODED, and libheif reduces its samples to the 8-bit target in its own colour conversion. WHY that
 * comes out right with byte 20 at 0 was not read in libheif's source: the evidence is the Linux lane's case "makes the picture heif-convert
 * makes of a 10-bit file" (heif.lane.test.ts), where this decoder and `heif-convert` made the same picture of the lane's real 10-bit file
 * (mean difference under 2 of 255, each quarter within 8). No 10-bit file can be made on Windows, so that case is the only proof, and it
 * must not be skipped or removed unless this decoder refuses bit depths above 8 instead (`_heif_image_handle_get_luma_bits_per_pixel` is
 * exported by the module): "the 10-bit evidence" in heif-wasm.test.ts fails when the case is gone and no refusal is here.
 */
const STRICT_DECODING_OFFSET = 21;
const HEIF_ERROR_BYTES = 12;
const HEIF_OK = 0;
const MESSAGE_LIMIT = 400;

/** The NUL-ended text at `pointer` of the wasm heap. */
function textAt(heif: Libheif, pointer: number): string {
  if (pointer === 0) return '';
  const heap = heif.HEAPU8;
  let end = pointer;
  while (end < heap.length && heap[end] !== 0 && end - pointer < MESSAGE_LIMIT) end += 1;
  return Buffer.from(heap.subarray(pointer, end)).toString('utf8').trim();
}

/** Decodes `image` strictly to 8-bit interleaved RGBA, as a copy of the pixels, or throws with libheif's words. */
function decodeStrict(heif: Libheif, image: HeifImage, width: number, height: number): Buffer {
  const channel = heif.heif_channel.heif_channel_interleaved.value;
  const options = heif._heif_decoding_options_alloc();
  const error = heif._malloc(HEIF_ERROR_BYTES);
  const slot = heif._malloc(8); // the decoded image's pointer, then the plane's stride
  let decoded = 0;
  try {
    heif.HEAPU8[options + STRICT_DECODING_OFFSET] = 1;
    heif.HEAP32[slot >> 2] = 0;
    heif._heif_decode_image(error, image.handle.$$.ptr, slot, heif.heif_colorspace.heif_colorspace_RGB.value, heif.heif_chroma.heif_chroma_interleaved_RGBA.value, options);
    decoded = heif.HEAP32[slot >> 2]!;
    if (heif.HEAP32[error >> 2] !== HEIF_OK || decoded === 0) {
      throw new HeifWasmError(`could not decode the picture: ${textAt(heif, heif.HEAP32[(error + 8) >> 2]!) || 'libheif gave no reason'}`);
    }
    if (heif._heif_image_get_width(decoded, channel) !== width || heif._heif_image_get_height(decoded, channel) !== height) {
      throw new HeifWasmError('could not decode the picture: the decoded size is not the size the file states');
    }
    const plane = heif._heif_image_get_plane_readonly(decoded, channel, slot + 4);
    const stride = heif.HEAP32[(slot + 4) >> 2]!;
    const row = width * 4;
    if (plane === 0 || stride < row) throw new HeifWasmError('could not decode the picture: libheif gave no pixels');
    // The heap is read after every call above: it may have grown (and been replaced) while libheif worked.
    const heap = heif.HEAPU8;
    const rgba = Buffer.allocUnsafe(row * height);
    for (let y = 0; y < height; y += 1) rgba.set(heap.subarray(plane + y * stride, plane + y * stride + row), y * row);
    return rgba;
  } finally {
    if (decoded !== 0) heif._heif_image_release(decoded);
    heif._heif_decoding_options_free(options);
    heif._free(slot);
    heif._free(error);
  }
}

interface Decoded {
  /** How many top-level images the file holds. */
  count: number;
  /** The position (from 0) of the one decoded. */
  at: number;
  rgba: Buffer;
  width: number;
  height: number;
  /** Gives libheif's handles and context back. */
  release: () => void;
}

/** Decodes `bytes` and picks the image to convert. Refuses a picture over the cap before its pixels are made. */
async function decodePrimary(bytes: Uint8Array, maxPixels: number): Promise<Decoded> {
  const heif = libheif();
  const decoder = new heif.HeifDecoder();
  const parsed = await collecting(() => Promise.resolve(decoder.decode(bytes)));
  const images = parsed.done ?? [];
  const release = (): void => {
    for (const image of images) image.free();
    heif.heif_context_free(decoder.decoder);
  };
  if (parsed.failure !== undefined || images.length === 0) {
    release();
    throw new HeifWasmError(`the file is not a HEIC/HEIF file libheif can read${reason(parsed.said)}`, { cause: parsed.failure });
  }
  try {
    const at = Math.max(
      images.findIndex((image) => image.is_primary()),
      0,
    );
    const chosen = images[at]!;
    const [width, height] = [chosen.get_width(), chosen.get_height()];
    if (width * height > maxPixels) {
      throw new HeifWasmError(`the picture is ${megapixels(width * height)} (${width}x${height}); the built-in HEIC decoder takes up to ${megapixels(maxPixels)}`);
    }
    return { count: images.length, at, rgba: decodeStrict(heif, chosen, width, height), width, height, release };
  } catch (e) {
    release();
    throw e;
  }
}

/**
 * Converts the primary image of `req.src` into a JPEG at `req.out`. Anything it cannot turn into a right picture is a HeifWasmError
 * with the words the job log shows, and `req.out` is not left behind.
 */
export async function convertFile(req: ConvertRequest): Promise<ConvertResult> {
  let size: number;
  try {
    size = (await stat(req.src)).size;
  } catch (e) {
    throw new HeifWasmError(`could not read the file: ${(e as Error).message}`, { cause: e });
  }
  if (size === 0) throw new HeifWasmError('the file is empty');
  if (size > req.maxFileBytes) throw new HeifWasmError(`the file is ${sizeOf(size)}; the built-in HEIC decoder takes files up to ${sizeOf(req.maxFileBytes)}`);
  const bytes = await readFile(req.src);
  const { count, at, rgba, width, height, release } = await decodePrimary(bytes, req.maxPixels);
  try {
    // Alpha is dropped, not blended: heif-convert's JPEG has none either.
    await sharp(rgba, { raw: { width, height, channels: 4 } })
      .removeAlpha()
      .jpeg({ quality: req.quality })
      .toFile(req.out);
  } catch (e) {
    await rm(req.out, { force: true });
    throw new HeifWasmError(`could not write the JPEG: ${(e as Error).message}`, { cause: e });
  } finally {
    release();
  }
  return { width, height, images: count, primary: at + 1 };
}

// --- The child's entry ------------------------------------------------------------------------------------

const USAGE = 'usage: heif-wasm-child <src> <out> <quality 1-100> <max pixels> <max file bytes>';

/** `text` as a whole number from `min` up to `max`, or undefined. */
const wholeNumber = (text: string | undefined, min: number, max = Number.MAX_SAFE_INTEGER): number | undefined => {
  const n = Number(text);
  return text !== undefined && /^\d{1,16}$/.test(text) && n >= min && n <= max ? n : undefined;
};

export interface ChildIo {
  out(text: string): void;
  err(text: string): void;
}

/**
 * The child process's whole job: arguments in, one result line on stdout and exit 0, or the reason on stderr and exit 1 (2 for
 * arguments it does not understand). Never throws: a failure it did not expect is still a message and an exit code.
 */
export async function main(argv: readonly string[], io: ChildIo): Promise<number> {
  const [src, out] = argv;
  const quality = wholeNumber(argv[2], 1, 100);
  const maxPixels = wholeNumber(argv[3], 1);
  const maxFileBytes = wholeNumber(argv[4], 1);
  if (argv.length !== 5 || src === undefined || out === undefined || quality === undefined || maxPixels === undefined || maxFileBytes === undefined) {
    io.err(`${USAGE}\n`);
    return 2;
  }
  try {
    const result = await convertFile({ src, out, quality, maxPixels, maxFileBytes });
    io.out(`${RESULT_PREFIX}${JSON.stringify(result)}\n`);
    return 0;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    io.err((e instanceof HeifWasmError ? message : 'the decoder failed: ' + message) + '\n');
    return 1;
  }
}
