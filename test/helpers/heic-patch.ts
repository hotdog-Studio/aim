/**
 * Patching an ISO base media file (HEIC, AVIF) by hand: the lane's HEICs need item properties `heif-enc` 1.15 cannot write
 * (a rotation, a colour description, an ICC profile), so `withProperty` adds one to a finished file the way a phone's encoder
 * would have, keeping every size and `iloc` offset that holds the change consistent. Moved out of `transform-media.ts` (ledger 228).
 */

/** One ISO base media box: where it starts, its type and where it ends. */
interface Box {
  start: number;
  type: string;
  end: number;
}

/** The boxes lying side by side between `from` and `to`. */
function boxesIn(buf: Buffer, from: number, to: number): Box[] {
  const boxes: Box[] = [];
  for (let at = from; at + 8 <= to; ) {
    const size = buf.readUInt32BE(at);
    if (size < 8) throw new Error(`HEIC: a box of size ${size} at ${at}`);
    boxes.push({ start: at, type: buf.toString('latin1', at + 4, at + 8), end: at + size });
    at += size;
  }
  return boxes;
}

function boxNamed(boxes: Box[], type: string): Box {
  const found = boxes.find((b) => b.type === type);
  if (found === undefined) throw new Error(`HEIC: no ${type} box`);
  return found;
}

const u32 = (value: number): Buffer => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value, 0);
  return out;
};
const u16 = (value: number): Buffer => {
  const out = Buffer.alloc(2);
  out.writeUInt16BE(value, 0);
  return out;
};

/** A box of `type` holding `payload`. */
const boxOf = (type: string, ...payload: Buffer[]): Buffer => {
  const body = Buffer.concat(payload);
  return Buffer.concat([u32(8 + body.length), Buffer.from(type, 'latin1'), body]);
};

/** The `irot` property: the image is shown turned `quarterTurns` quarter turns anticlockwise. */
export const irotProperty = (quarterTurns: 1 | 2 | 3): Buffer => boxOf('irot', Buffer.from([quarterTurns]));

/** The `imir` property: the image is shown mirrored; `axis` 0 swaps top and bottom, 1 swaps left and right (as libheif and Windows read it). */
export const imirProperty = (axis: 0 | 1): Buffer => boxOf('imir', Buffer.from([axis]));

/** The `colr` property with an `nclx` colour description (H.273 code points). */
export const nclxProperty = (colour: Colour): Buffer =>
  boxOf('colr', Buffer.from('nclx', 'latin1'), u16(colour.primaries), u16(colour.transfer), u16(colour.matrix), Buffer.from([0x80]));

/** The `colr` property holding an ICC profile. */
export const iccProperty = (profile: Buffer): Buffer => boxOf('colr', Buffer.from('prof', 'latin1'), profile);

/** Where the ipma box keeps the property associations of `itemId`: the count's position and where the entry ends. */
function ipmaEntry(buf: Buffer, ipma: Box, itemId: number): { countAt: number; end: number; wide: boolean } {
  const version = buf[ipma.start + 8]!;
  const wide = (buf.readUIntBE(ipma.start + 9, 3) & 1) === 1;
  const idSize = version === 0 ? 2 : 4;
  const entries = buf.readUInt32BE(ipma.start + 12);
  let at = ipma.start + 16;
  for (let i = 0; i < entries; i++) {
    const id = idSize === 2 ? buf.readUInt16BE(at) : buf.readUInt32BE(at);
    const next = at + idSize + 1 + buf[at + idSize]! * (wide ? 2 : 1);
    if (id === itemId) return { countAt: at + idSize, end: next, wide };
    at = next;
  }
  throw new Error(`HEIC: item ${itemId} has no property associations`);
}

/** Adds `delta` to every absolute offset an `iloc` box holds: the file after the grown `meta` box moved by it. */
function shiftOffsets(buf: Buffer, iloc: Box, delta: number): void {
  const version = buf[iloc.start + 8]!;
  const sizes = buf.readUInt16BE(iloc.start + 12);
  const [offsetSize, lengthSize, baseSize] = [sizes >> 12, (sizes >> 8) & 15, (sizes >> 4) & 15];
  const indexSize = version === 0 ? 0 : sizes & 15;
  const idSize = version < 2 ? 2 : 4;
  let at = iloc.start + 14;
  const items = version < 2 ? buf.readUInt16BE(at) : buf.readUInt32BE(at);
  at += idSize;
  for (let i = 0; i < items; i++) {
    at += idSize;
    const absolute = version === 0 || (buf.readUInt16BE(at) & 15) === 0;
    at += version === 0 ? 2 : 4; // the construction method (versions 1 and 2) and the data reference index
    const baseAt = at;
    at += baseSize;
    const extents = buf.readUInt16BE(at);
    at += 2;
    for (let e = 0; e < extents; e++) {
      at += indexSize;
      if (absolute && baseSize === 0) buf.writeUIntBE(buf.readUIntBE(at, offsetSize) + delta, at, offsetSize);
      at += offsetSize + lengthSize;
    }
    if (absolute && baseSize > 0) buf.writeUIntBE(buf.readUIntBE(baseAt, baseSize) + delta, baseAt, baseSize);
  }
}

/**
 * The HEIC with one more item property (`property`, a whole box) on its primary image. Every size that holds the
 * change grows with it and the `iloc` offsets that moved are shifted, so libheif and ExifTool read it as if the
 * encoder had written it. `itemId` puts it on another item (a tile of a grid) instead of the primary one. heif-enc 1.15 cannot write a rotation or a colour description; phones and cameras do.
 */
export function withProperty(heic: Buffer, property: Buffer, essential: boolean, itemId?: number): Buffer {
  const meta = boxNamed(boxesIn(heic, 0, heic.length), 'meta');
  const children = boxesIn(heic, meta.start + 12, meta.end); // a full box: four bytes of version and flags
  const pitm = boxNamed(children, 'pitm');
  const primary = heic[pitm.start + 8] === 0 ? heic.readUInt16BE(pitm.start + 12) : heic.readUInt32BE(pitm.start + 12);
  const iprp = boxNamed(children, 'iprp');
  const inner = boxesIn(heic, iprp.start + 8, iprp.end);
  const ipco = boxNamed(inner, 'ipco');
  const ipma = boxNamed(inner, 'ipma');
  if (ipco.end !== ipma.start) throw new Error('HEIC: ipma does not follow ipco');
  const index = boxesIn(heic, ipco.start + 8, ipco.end).length + 1;
  const entry = ipmaEntry(heic, ipma, itemId ?? primary);
  const flag = essential ? 1 : 0;
  const association = entry.wide ? u16((flag << 15) | index) : Buffer.from([(flag << 7) | index]);
  const grown = Buffer.concat([
    heic.subarray(0, ipco.end),
    property,
    heic.subarray(ipma.start, entry.end),
    association,
    heic.subarray(entry.end),
  ]);
  const delta = property.length + association.length;
  grown[entry.countAt + property.length] = grown[entry.countAt + property.length]! + 1;
  grown.writeUInt32BE(ipco.end - ipco.start + property.length, ipco.start);
  grown.writeUInt32BE(ipma.end - ipma.start + association.length, ipma.start + property.length);
  grown.writeUInt32BE(iprp.end - iprp.start + delta, iprp.start);
  grown.writeUInt32BE(meta.end - meta.start + delta, meta.start);
  shiftOffsets(grown, boxNamed(children, 'iloc'), delta);
  return grown;
}

/** An ICC profile of a header and one tag (a copyright): ExifTool reads it and a copy can be told by it. */
export function tinyIccProfile(): Buffer {
  const profile = Buffer.alloc(156);
  profile.writeUInt32BE(profile.length, 0);
  profile.writeUInt32BE(0x02400000, 8); // version 2.4
  profile.write('mntr', 12, 'latin1'); // device class: display
  profile.write('RGB ', 16, 'latin1');
  profile.write('XYZ ', 20, 'latin1');
  profile.write('acsp', 36, 'latin1');
  profile.writeUInt32BE(0x0000f6d6, 68); // the D50 illuminant
  profile.writeUInt32BE(0x00010000, 72);
  profile.writeUInt32BE(0x0000d32d, 76);
  // One tag, the copyright: a `text` element at 144.
  profile.writeUInt32BE(1, 128);
  profile.write('cprt', 132, 'latin1');
  profile.writeUInt32BE(144, 136);
  profile.writeUInt32BE(12, 140);
  profile.write('text', 144, 'latin1');
  profile.write('AIM', 152, 'latin1');
  return profile;
}

/** The colour description of a 10-bit file: H.273 colour primaries, transfer characteristics and matrix coefficients. */
export interface Colour {
  primaries: number;
  transfer: number;
  matrix: number;
}