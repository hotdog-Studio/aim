import sharp from 'sharp';

/** What a HEIC test looks at in a JPEG: the scene's colour in each quarter, after the viewer's turn (see test/helpers/heic-fixtures.ts). */
export type Colour = 'red' | 'blue' | 'green' | 'other';
export interface Picture {
  width: number;
  height: number;
  /** The colour at the middle of each quarter: top left, top right, bottom left, bottom right. */
  quarters: [Colour, Colour, Colour, Colour];
}

/** The nearest of the scene's three colours (decoding is lossy). */
export function colourOf(r: number, g: number, b: number): Colour {
  if (r > 150 && g < 110 && b < 110) return 'red';
  if (b > 150 && r < 110 && g < 110) return 'blue';
  if (g > 150 && r < 110 && b < 110) return 'green';
  return 'other';
}

/** The picture as a viewer shows it: EXIF `Orientation` applied (a turn left in a JPEG would show here). */
export async function pictureOf(file: string): Promise<Picture> {
  const { data, info } = await sharp(file).rotate().raw().toBuffer({ resolveWithObject: true });
  const at = (fx: number, fy: number): Colour => {
    const i = (Math.floor(info.height * fy) * info.width + Math.floor(info.width * fx)) * info.channels;
    return colourOf(data[i]!, data[i + 1]!, data[i + 2]!);
  };
  return { width: info.width, height: info.height, quarters: [at(0.25, 0.25), at(0.75, 0.25), at(0.25, 0.75), at(0.75, 0.75)] };
}

/** The scene upright, at any size: red on the left, blue top right, green bottom right. */
export const UPRIGHT_QUARTERS: Picture['quarters'] = ['red', 'blue', 'red', 'green'];
/** The same scene turned a quarter anticlockwise (`irot` 1). */
export const TURNED_QUARTERS: Picture['quarters'] = ['blue', 'green', 'red', 'red'];

/** How far two JPEGs' pixels are apart, EXIF `Orientation` not applied (what a decoder wrote, not what a viewer shows). */
export interface PixelDifference {
  width: number;
  height: number;
  /** The mean of the absolute difference over every sample (0 to 255). */
  mean: number;
  /** The mean colour of each quarter, by file, to compare where a flat region lets two codecs agree closely. */
  quarters: { a: number[][]; b: number[][] };
}

/** The mean colour of each of the four quarters of raw RGB(A) pixels. */
function quarterMeans(data: Buffer, width: number, height: number, channels: number): number[][] {
  return [0, 1, 2, 3].map((q) => {
    const [x0, y0] = [(q % 2) * (width >> 1), (q >> 1) * (height >> 1)];
    const sum = [0, 0, 0];
    let n = 0;
    // The middle half of the quarter: the edges of a flat region are where two JPEG encoders differ.
    for (let y = y0 + (height >> 3); y < y0 + (height >> 1) - (height >> 3); y += 1) {
      for (let x = x0 + (width >> 3); x < x0 + (width >> 1) - (width >> 3); x += 1) {
        for (let c = 0; c < 3; c += 1) sum[c]! += data[(y * width + x) * channels + c]!;
        n += 1;
      }
    }
    return sum.map((s) => s / n);
  });
}

/** Compares the pixels of two JPEG files of one size; throws when the sizes differ. */
export async function pixelDifference(fileA: string, fileB: string): Promise<PixelDifference> {
  const [a, b] = await Promise.all([fileA, fileB].map((file) => sharp(file).raw().toBuffer({ resolveWithObject: true })));
  if (a!.info.width !== b!.info.width || a!.info.height !== b!.info.height || a!.info.channels !== b!.info.channels) {
    throw new Error(`sizes differ: ${a!.info.width}x${a!.info.height} and ${b!.info.width}x${b!.info.height}`);
  }
  let total = 0;
  for (let i = 0; i < a!.data.length; i += 1) total += Math.abs(a!.data[i]! - b!.data[i]!);
  const { width, height, channels } = a!.info;
  return { width, height, mean: total / a!.data.length, quarters: { a: quarterMeans(a!.data, width, height, channels), b: quarterMeans(b!.data, width, height, channels) } };
}

/** How a file shows its stored picture: turned anticlockwise a quarter, a half or three quarters (`irot` 1, 2, 3), or mirrored (`imir` 0, 1). */
export type SceneTurn = 'quarter' | 'half' | 'three-quarters' | 'flip-top-bottom' | 'flip-left-right';

/** The scene's colour at a pixel, as every AIM HEIC test draws it (the same three colours as `test/helpers/transform-media.ts`). */
const sceneAt = (x: number, y: number, width: number, height: number): readonly [number, number, number] => {
  if (x < width / 2) return [220, 30, 30];
  return y < height / 2 ? [30, 30, 220] : [30, 200, 30];
};

/**
 * Writes the picture a test file SHOULD show as a PNG at `file`: the scene at the size the file displays (`shown`), turned or mirrored as
 * the file's property says. This is the ground truth a decode is judged by; the encoder was given exactly these pixels.
 */
export async function writeSceneSource(file: string, shown: { width: number; height: number }, turn?: SceneTurn): Promise<void> {
  // The scene is drawn at the STORED size (a quarter turn swaps the sides) and turned by sharp, which turns clockwise.
  const swapped = turn === 'quarter' || turn === 'three-quarters';
  const [width, height] = swapped ? [shown.height, shown.width] : [shown.width, shown.height];
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) raw.set(sceneAt(x, y, width, height), (y * width + x) * 3);
  }
  let image = sharp(raw, { raw: { width, height, channels: 3 } });
  if (turn === 'quarter') image = image.rotate(270);
  else if (turn === 'half') image = image.rotate(180);
  else if (turn === 'three-quarters') image = image.rotate(90);
  else if (turn === 'flip-top-bottom') image = image.flip();
  else if (turn === 'flip-left-right') image = image.flop();
  await image.png().toFile(file);
}
