// The six control codes the helper may send to a volume (Volumes.cs), pinned as source text on every platform: a wrong one would send an
// unknown request to a card. Each value is also rebuilt here from the CTL_CODE macro of the Windows headers (device type, function,
// access), so the test does not copy the number it checks, and each is tied to the one named call that sends it.
import { readFileSync } from 'node:fs';
import path from 'node:path';

const SOURCE = readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'tools', 'win-helper', 'Volumes.cs'), 'utf8');

/** CTL_CODE(deviceType, function, METHOD_BUFFERED, access). */
const ctl = (deviceType: number, fn: number, access: number): number => ((deviceType << 16) | (access << 14) | (fn << 2)) >>> 0;
const FILE_DEVICE_FILE_SYSTEM = 0x9;
const IOCTL_STORAGE_BASE = 0x2d;
const FILE_ANY_ACCESS = 0;
const FILE_READ_ACCESS = 1;

const CODES: Array<[constant: string, call: string, name: string, value: number]> = [
  ['FsctlLockVolume', 'Lock', 'LOCK_VOLUME', ctl(FILE_DEVICE_FILE_SYSTEM, 6, FILE_ANY_ACCESS)],
  ['FsctlDismountVolume', 'Dismount', 'DISMOUNT_VOLUME', ctl(FILE_DEVICE_FILE_SYSTEM, 8, FILE_ANY_ACCESS)],
  ['FsctlGetNtfsVolumeData', 'NtfsSerial', 'GET_NTFS_VOLUME_DATA', ctl(FILE_DEVICE_FILE_SYSTEM, 25, FILE_ANY_ACCESS)],
  ['IoctlStorageQueryProperty', 'Bus', 'QUERY_PROPERTY', ctl(IOCTL_STORAGE_BASE, 0x500, FILE_ANY_ACCESS)],
  ['IoctlStorageMediaRemoval', 'AllowRemoval', 'MEDIA_REMOVAL', ctl(IOCTL_STORAGE_BASE, 0x201, FILE_READ_ACCESS)],
  ['IoctlStorageEjectMedia', 'Eject', 'EJECT_MEDIA', ctl(IOCTL_STORAGE_BASE, 0x202, FILE_READ_ACCESS)],
];

describe('the control codes of Volumes.cs', () => {
  it.each(CODES)('%s is the value of its CTL_CODE and is sent, under its trace name, by one call only', (constant, _call, name, value) => {
    const declared = new RegExp(String.raw`private const uint ${constant} = (0x[0-9A-Fa-f]+);`).exec(SOURCE);
    expect(declared, `${constant} is declared`).not.toBeNull();
    expect(Number(declared![1])).toBe(value);
    const sends = SOURCE.match(new RegExp(String.raw`Control\("${name}", ${constant}\b`, 'g'));
    expect(sends, `${name} is sent with ${constant}`).toHaveLength(1);
  });

  it('declares no other control code constant', () => {
    const declared = [...SOURCE.matchAll(/private const uint ((?:Fsctl|Ioctl)\w+) =/g)].map((m) => m[1]);
    expect(declared.toSorted()).toEqual(CODES.map(([constant]) => constant).toSorted());
  });
});
