import type { MediaKind } from '../media.ts';
import type { TokenContext, WallClock } from './tokens.ts';

const imported: WallClock = { year: 2026, month: 10, day: 25, hour: 9, minute: 0, second: 0 };
const at = (year: number, month: number, day: number, hour: number, minute: number, second: number): WallClock => ({ year, month, day, hour, minute, second });

function dated(seq: number, filename: string, taken: WallClock, camera: string, make: string, kind: MediaKind = 'photo', cardPath = 'DCIM/100MSDCF'): TokenContext {
  return { taken, mtime: taken, imported, camera, make, card: 'Card A', label: 'CARD_A', job: 0, filename, cardPath, kind, seq };
}

export const SAMPLE_FILES: TokenContext[] = [
  dated(1, 'DSC04512.ARW', at(2026, 10, 23, 14, 30, 12), 'X-T4', 'FUJIFILM'),
  dated(2, 'DSC04512.JPG', at(2026, 10, 23, 14, 30, 12), 'X-T4', 'FUJIFILM'),
  dated(3, 'IMG_0042.HEIC', at(2026, 10, 23, 16, 5, 40), 'iPhone 15 Pro', 'Apple'),
  dated(4, 'DJI_0007.MP4', at(2026, 10, 24, 10, 12, 0), 'DJI Mini 4', 'DJI', 'video', 'DCIM/100DJI'),
  { mtime: at(1970, 1, 1, 0, 0, 0), imported, card: 'Card A', label: 'CARD_A', job: 0, filename: 'NOEXIF.JPG', cardPath: 'DCIM/100MSDCF', kind: 'photo', seq: 5 },
  dated(6, 'P1000123.JPG', at(2025, 12, 31, 23, 59, 59), 'DC-GH6', 'Panasonic'),
];
