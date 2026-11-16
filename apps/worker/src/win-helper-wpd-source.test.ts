// A camera's card is read-only to AIM (Task 204). The helper's portable-device code is guarded by what it CONTAINS, on every
// platform: no API that creates, deletes, moves, formats or sets anything on a device may appear in Wpd.cs, and the file that
// copies to the PC (WpdCopy.cs) holds no COM at all. This is a source test, so a later edit that adds a mutating call fails here
// before any camera meets it. The list is the brief's five names plus every other mutating WPD interface, method and command met
// in the SDK (PortableDeviceApi.idl, PortableDevice.h) while reading the documentation.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { codeOf } from '../test/helpers/cs-source.ts';

const DIR = path.join(import.meta.dirname, '..', '..', '..', 'tools', 'win-helper');
const read = (name: string): string => readFileSync(path.join(DIR, name), 'utf8');

/** The brief's five, then the rest of the mutating surface of WPD (each is a name a call or a declaration would carry). */
const FORBIDDEN = [
  'Delete',
  'CreateObjectWith',
  'SetValues',
  'WPD_COMMAND_STORAGE_FORMAT',
  'WPD_COMMAND_OBJECT_MANAGEMENT_DELETE',
  // every command constant: the helper sends no command, it calls the typed interfaces below
  'WPD_COMMAND_',
  'SendCommand',
  // interfaces and methods that change a device
  'IPortableDeviceContent2',
  'UpdateObjectWith',
  'IPortableDevicePropertiesBulk',
  'QueueSetValues',
  'IPortableDeviceService',
  'IPortableDeviceDispatchFactory',
  'IPortableDeviceWebControl',
  'CreateResource',
  'IPortableDeviceUnitsStream',
  'CreateObjectWithPropertiesAndData',
  'CreateObjectWithPropertiesOnly',
  'WriteObjectData',
  'FormatStorage',
  'Eject',
  'Format',
  'Commit',
  'Revert',
  'SetSize',
  'LockRegion',
  'Advise',
  'Unadvise',
  'ResetDevice',
  'CaptureInitiate',
  'MediaCapture',
  'StillImageCapture',
  'SmsSend',
  'MtpExt',
  'ExecuteCommand',
  'GENERIC_WRITE',
  'GenericWrite',
  '0x40000000',
  'GENERIC_ALL',
  'STGM_WRITE',
  'STGM_READWRITE',
  'STGM_CREATE',
];

/** The only `Set...` identifiers Wpd.cs may hold: both fill the client information that stays in this process's memory. */
const ALLOWED_SETTERS = new Set(['SetStringValue', 'SetUnsignedIntegerValue', 'SetApartmentState']);

/** Words that, as whole identifiers, would write or move a file or a stream: they may not appear in the COM file. */
const FORBIDDEN_WORDS = ['Move', 'Copy', 'Write', 'Rename', 'CreateNew', 'OpenWrite', 'Create'];

describe('Wpd.cs (the COM file) holds nothing that changes a device', () => {
  const code = codeOf(read('Wpd.cs'));

  it.each(FORBIDDEN)('does not contain %s', (token) => {
    expect(code).not.toContain(token);
  });

  it.each(FORBIDDEN_WORDS)('has no identifier %s (a call that writes, moves or copies)', (word) => {
    expect(new RegExp(String.raw`\b${word}\b`).test(code)).toBe(false);
  });

  it('calls only the two setters that fill the client information, and requests GENERIC_READ', () => {
    const setters = new Set(code.match(/\bSet[A-Z]\w*/g) ?? []);
    expect([...setters].filter((s) => !ALLOWED_SETTERS.has(s))).toEqual([]);
    expect(code).toMatch(/GenericRead\s*=\s*0x80000000/);
    expect(code.match(/\bGenericRead\b/g)?.length).toBeGreaterThan(1);
  });

  it('opens a resource stream with STGM_READ (0) only', () => {
    expect(code).toMatch(/StgmRead\s*=\s*0\b/);
    expect(code).toMatch(/GetStream\(\s*\w+,\s*ref\s+\w+,\s*StgmRead\b/);
  });

  it('declares only the interfaces the reader needs, none of the writing ones', () => {
    const declared = [...code.matchAll(/\binterface\s+(\w+)/g)].map((m) => m[1]).toSorted((a, b) => a.localeCompare(b));
    expect(declared).toEqual(
      [
        'IEnumPortableDeviceObjectIDs',
        'IPortableDevice',
        'IPortableDeviceContent',
        'IPortableDeviceDataStream',
        'IPortableDeviceKeyCollection',
        'IPortableDeviceManager',
        'IPortableDeviceProperties',
        'IPortableDeviceResources',
        'IPortableDeviceValues',
      ].toSorted((a, b) => a.localeCompare(b)),
    );
  });

  it('does not touch the job (device commands are the second helper\'s: R1076)', () => {
    expect(code).not.toMatch(/\bJob\b/);
  });
});

describe('WpdCopy.cs (the copy loop) holds no COM and touches the disk only through ILocalFiles', () => {
  const copy = codeOf(read('WpdCopy.cs'));

  it.each(['ComImport', 'Portable', 'IStream', 'Marshal', 'DllImport', 'WPD_', 'CoCreate', 'FileStream', 'FileMode'])('does not contain %s', (token) => {
    expect(copy).not.toContain(token);
  });

  it.each(['File', 'Directory', 'Path'])('uses no static %s call on the disk (Path is for names only)', (type) => {
    const calls = [...copy.matchAll(new RegExp(String.raw`\b${type}\.(\w+)`, 'g'))].map((m) => m[1]);
    const allowed = type === 'Path' ? new Set(['GetFullPath', 'DirectorySeparatorChar', 'Combine', 'IsPathRooted']) : new Set<string>();
    expect(calls.filter((c) => !allowed.has(c))).toEqual([]);
  });

  it('deletes only through the ILocalFiles it was given, and only the .part it created itself', () => {
    const calls = copy.split('.Delete(').slice(0, -1).map((before) => before.split(/\W/).at(-1));
    expect(calls.length).toBeGreaterThan(0);
    expect(new Set(calls)).toEqual(new Set(['files']));
    // Every Delete is guarded by `created`: the engine deletes a .part only after its own CreateNew succeeded.
    expect(copy).toMatch(/created/);
  });
});

describe('WpdLocalFiles.cs (the only code that writes on the PC)', () => {
  const local = codeOf(read('WpdLocalFiles.cs'));

  it('creates .part with CreateNew, never overwrites, and renames without replacing', () => {
    expect(local).toMatch(/FileMode\.CreateNew/);
    expect(local).not.toMatch(/FileMode\.(?:Create|Truncate|OpenOrCreate|Append)\b/);
    expect(local).not.toMatch(/File\.Replace/);
    expect(local).not.toMatch(/\bCopy\b/);
  });

  it('deletes nothing but a path that ends in .part, and has no other way to remove or change a file', () => {
    expect(local.match(/\bFile\.Delete\(/g)).toHaveLength(1);
    expect(local).toMatch(/EndsWith\(PartSuffix/);
    expect(local).not.toMatch(/\bDirectory\.Delete\(/);
    expect(local).not.toMatch(/\bFile\.(?:WriteAll\w*|Open\w*|Append\w*|SetAttributes|SetCreationTime|SetLastWriteTime|Replace|Create)\b/);
  });

  it('renames with one File.Move, which never replaces an existing file, of a .part to its name', () => {
    expect(local.match(/\bFile\.Move\(/g)).toHaveLength(1);
    expect(local).toMatch(/File\.Exists\(to\)/);
  });
});

describe('every C# file of the helper (the self-test folder excluded)', () => {
  const files = readdirSync(DIR).filter((name) => name.endsWith('.cs'));

  it('is found: the scan reads the whole folder, not three named files', () => {
    expect(files).toEqual(expect.arrayContaining(['Dispatcher.cs', 'Program.cs', 'Volumes.cs', 'Job.cs', 'Json.cs', 'Wpd.cs', 'WpdCopy.cs', 'WpdLocalFiles.cs']));
  });

  it.each(files)('%s never calls a ReservedN slot (an unused vtable slot, which may be a writer, is never called)', (name) => {
    expect(codeOf(read(name))).not.toMatch(/\.Reserved\d+\s*\(/);
  });

  it.each(files.filter((name) => name !== 'Wpd.cs'))('%s holds no portable-device COM: only Wpd.cs declares or uses it', (name) => {
    const code = codeOf(read(name));
    for (const token of ['IPortableDevice', 'ComImport', 'WPD_', 'PortableDevice', 'IEnumPortableDevice']) expect(code, token).not.toContain(token);
  });
});

describe('the refusal wait (M3) delays only the idle list, never a copy or a listing the user started', () => {
  const code = codeOf(readFileSync(path.join(DIR, 'Wpd.cs'), 'utf8'));
  const bodyOf = (signature: string): string => {
    const at = code.indexOf(signature);
    if (at < 0) return '';
    // The body ends where the next member of the class starts (eight spaces and a modifier), whatever its access.
    const rest = code.slice(at + 1);
    const end = rest.search(/\n {8}(?:public|private|internal) /);
    return end < 0 ? code.slice(at) : code.slice(at, at + 1 + end);
  };

  it('wpd.list asks IdentityOf (which honours a refusal made less than RetryAfterMs ago) and CameraId, behind wpd.files and wpd.copy, asks IdentityNow (which never does)', () => {
    expect(bodyOf('public static Dictionary<string, object> List(Request request)')).toContain('IdentityOf(manager, id)');
    const cameraId = bodyOf('private static string CameraId(string wanted)');
    expect(cameraId).toContain('IdentityNow(manager, id)');
    expect(cameraId).not.toContain('IdentityOf(');
    const now = bodyOf('private static Identity IdentityNow(');
    expect(now).toContain('Opening.Add(id)');
    expect(now).not.toContain('RetryDue');
    expect(now).not.toContain('Refusals.TryGetValue');
  });
});
