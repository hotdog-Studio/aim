import { describe, expect, it, vi } from 'vitest';
import { FILE_KINDS, MAX_START_LENGTH, fileDialogOptions, folderDialogOptions, isLocalAbsolutePath as isLocalAbsolutePathOn, parseFileRequest as parseFileRequestOn, parseFolderRequest as parseFolderRequestOn, pickFile, pickFolder } from './pickers.ts';
import type { OpenDialogOptions, PickerDialog } from './pickers.ts';

/** The checks as Windows has them: the cases below that name no system are these. The Linux cases pass 'linux' to the `...On` functions. */
const isLocalAbsolutePath = (value: string): boolean => isLocalAbsolutePathOn(value, 'win32');
const parseFolderRequest = (payload: unknown) => parseFolderRequestOn(payload, 'win32');
const parseFileRequest = (payload: unknown) => parseFileRequestOn(payload, 'win32');

/** A fake system dialog: it records the options it was opened with and answers with what the "user" chose. */
function fakeDialog(answer: { canceled: boolean; filePaths: string[] }) {
  const opened: OpenDialogOptions[] = [];
  const dialog: PickerDialog = {
    showOpenDialog: vi.fn(async (options: OpenDialogOptions) => {
      opened.push(options);
      return answer;
    }),
  };
  return { dialog, opened };
}

describe('isLocalAbsolutePath', () => {
  it('takes a drive letter and a separator, either slash, and nothing else', () => {
    for (const path of [String.raw`C:\Users\José Müller\Pictures`, 'D:/Photos', String.raw`z:\x`, String.raw`C:\\`]) expect(isLocalAbsolutePath(path), path).toBe(true);
    const refused = [
      String.raw`\\attacker\share\x`, '//attacker/share/x', String.raw`\\?\C:\x`, String.raw`\\.\pipe\x`, String.raw`\\?\UNC\host\share`,
      'C:', 'C:photos', String.raw`\Users\me`, '/home/me', 'photos', String.raw`relative\path`, 'rest:https://host:8000/repo', 's3:bucket/x', 'file:///C:/x', 'smb://host/share', '~', '',
    ];
    for (const path of refused) expect(isLocalAbsolutePath(path), path).toBe(false);
  });
});

describe('parseFolderRequest', () => {
  it('takes an object with a starting folder, or with none', () => {
    expect(parseFolderRequest({ defaultPath: String.raw`C:\Users\José Müller\Pictures` })).toEqual({ defaultPath: String.raw`C:\Users\José Müller\Pictures` });
    expect(parseFolderRequest({})).toEqual({});
    expect(parseFolderRequest({ defaultPath: undefined })).toEqual({});
    expect(parseFolderRequest(Object.assign(Object.create(null) as object, { defaultPath: String.raw`D:\photos` }))).toEqual({ defaultPath: String.raw`D:\photos` });
  });

  it('takes a starting folder that does not exist: it is only a hint', () => {
    expect(parseFolderRequest({ defaultPath: String.raw`Z:\no\such\folder` })).toEqual({ defaultPath: String.raw`Z:\no\such\folder` });
  });

  it('drops, and does not refuse, a hint that is not a plain local absolute path: a network path, a device path, a URL, a relative path', () => {
    const win = [String.raw`\\attacker\share`, '//attacker/share', String.raw`\\?\C:\x`, 'rest:https://host:8000/repo', 's3:s3.example.com/bucket', String.raw`relative\path`, '~', '/home/me'];
    for (const hint of win) expect(parseFolderRequest({ defaultPath: hint }), hint).toEqual({});
    expect(parseFileRequest({ kind: 'lut', defaultPath: String.raw`\\attacker\share\a.cube` })).toEqual({ kind: 'lut' });
  });

  it('keeps an empty hint out: it means no starting folder', () => {
    expect(parseFolderRequest({ defaultPath: '' })).toEqual({});
  });

  it('takes the longest hint and refuses one character more (a malformed call, not a dropped hint)', () => {
    const longest = `D:\\${'a'.repeat(MAX_START_LENGTH - 3)}`;
    expect(parseFolderRequest({ defaultPath: longest })).toEqual({ defaultPath: longest });
    expect(parseFolderRequest({ defaultPath: `${longest}a` })).toBeUndefined();
  });

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['a string', '/photos'],
    ['a number', 7],
    ['an array', ['/photos']],
    ['a class instance', new Date()],
    ['a starting folder that is not text', { defaultPath: 5 }],
    ['a starting folder that is null', { defaultPath: null }],
    ['a starting folder with a NUL character', { defaultPath: 'C:\\a\0b' }],
    ['a title', { title: 'Give me your files' }],
    ['a filter', { filters: [{ name: 'All', extensions: ['*'] }] }],
    ['dialog properties', { properties: ['openFile', 'multiSelections'] }],
    ['a kind (folders have none)', { kind: 'lut' }],
    ['an own __proto__ key', JSON.parse('{"__proto__": {"defaultPath": "x"}}') as unknown],
  ])('refuses %s', (_name, payload) => {
    expect(parseFolderRequest(payload)).toBeUndefined();
  });
});

describe('parseFileRequest', () => {
  it('takes a known kind, with a starting folder or without', () => {
    expect(parseFileRequest({ kind: 'lut' })).toEqual({ kind: 'lut' });
    expect(parseFileRequest({ kind: 'lut', defaultPath: String.raw`D:\luts\film.cube` })).toEqual({ kind: 'lut', defaultPath: String.raw`D:\luts\film.cube` });
    expect(parseFileRequest({ kind: 'lut', defaultPath: '' })).toEqual({ kind: 'lut' });
  });

  it('has exactly one kind in the fixed list: LUT files', () => {
    expect(Object.keys(FILE_KINDS)).toEqual(['lut']);
    expect(FILE_KINDS.lut).toEqual({ name: 'LUT files', extensions: ['cube'] });
  });

  it.each([
    ['no kind', {}],
    ['no payload', undefined],
    ['an unknown kind', { kind: 'photo' }],
    ['a kind that is the name of an object\'s own member', { kind: 'toString' }],
    ['a kind that is __proto__', { kind: '__proto__' }],
    ['a kind that is not text', { kind: 3 }],
    ['an extension list from the page', { kind: 'lut', extensions: ['*'] }],
    ['a filter from the page', { kind: 'lut', filters: [{ name: 'All', extensions: ['*'] }] }],
    ['a title from the page', { kind: 'lut', title: 'x' }],
    ['dialog properties from the page', { kind: 'lut', properties: ['multiSelections'] }],
    ['a starting folder that is not text', { kind: 'lut', defaultPath: {} }],
    ['a starting folder that is too long', { kind: 'lut', defaultPath: 'a'.repeat(MAX_START_LENGTH + 1) }],
    ['a string', 'lut'],
    ['an array', ['lut']],
  ])('refuses %s', (_name, payload) => {
    expect(parseFileRequest(payload)).toBeUndefined();
  });
});

describe('the dialogs the shell opens', () => {
  it('opens a folder dialog at the starting folder as given, where a new folder may be made', () => {
    expect(folderDialogOptions({ defaultPath: String.raw`C:\Users\José Müller\AIM` })).toEqual({
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: String.raw`C:\Users\José Müller\AIM`,
    });
  });

  it('opens a folder dialog at the system\'s own default when there is no starting folder', () => {
    const options = folderDialogOptions({});
    expect(options).toEqual({ properties: ['openDirectory', 'createDirectory'] });
    expect(Object.keys(options)).not.toContain('defaultPath');
  });

  it('opens a file dialog filtered to the kind\'s extension, and nothing else, at the starting folder as given', () => {
    expect(fileDialogOptions({ kind: 'lut', defaultPath: '/luts/film.cube' })).toEqual({
      properties: ['openFile'],
      filters: [{ name: 'LUT files', extensions: ['cube'] }],
      defaultPath: '/luts/film.cube',
    });
    expect(fileDialogOptions({ kind: 'lut' })).toEqual({ properties: ['openFile'], filters: [{ name: 'LUT files', extensions: ['cube'] }] });
  });

  it('hands the dialog a copy of the filter, so a dialog cannot change the fixed list', () => {
    const options = fileDialogOptions({ kind: 'lut' });
    options.filters?.[0]?.extensions.push('exe');
    expect(FILE_KINDS.lut.extensions).toEqual(['cube']);
  });
});

describe('pickFolder and pickFile', () => {
  it('returns the folder the user chose in the dialog', async () => {
    const { dialog, opened } = fakeDialog({ canceled: false, filePaths: [String.raw`D:\Photos\Trip`] });
    await expect(pickFolder(dialog, { defaultPath: String.raw`D:\Photos` })).resolves.toBe(String.raw`D:\Photos\Trip`);
    expect(opened).toEqual([{ properties: ['openDirectory', 'createDirectory'], defaultPath: String.raw`D:\Photos` }]);
  });

  it('returns the file the user chose, through the kind\'s filter', async () => {
    const { dialog, opened } = fakeDialog({ canceled: false, filePaths: ['/luts/slog3.cube'] });
    await expect(pickFile(dialog, { kind: 'lut', defaultPath: '/luts' })).resolves.toBe('/luts/slog3.cube');
    expect(opened).toEqual([{ properties: ['openFile'], filters: [{ name: 'LUT files', extensions: ['cube'] }], defaultPath: '/luts' }]);
  });

  it('returns null on a cancel, whatever the dialog still lists', async () => {
    const cancelled = fakeDialog({ canceled: true, filePaths: [] });
    await expect(pickFolder(cancelled.dialog, {})).resolves.toBeNull();
    await expect(pickFile(cancelled.dialog, { kind: 'lut' })).resolves.toBeNull();
    const odd = fakeDialog({ canceled: true, filePaths: ['/should/not/count'] });
    await expect(pickFolder(odd.dialog, {})).resolves.toBeNull();
  });

  it('returns null when the dialog answers with no path, or an empty one', async () => {
    await expect(pickFolder(fakeDialog({ canceled: false, filePaths: [] }).dialog, {})).resolves.toBeNull();
    await expect(pickFolder(fakeDialog({ canceled: false, filePaths: [''] }).dialog, {})).resolves.toBeNull();
  });

  it('lets a failure of the dialog through, for the handler to answer in a fixed sentence', async () => {
    const dialog: PickerDialog = { showOpenDialog: vi.fn(() => Promise.reject(new Error('the window is gone'))) };
    await expect(pickFolder(dialog, {})).rejects.toThrow('the window is gone');
  });
});

describe('the pickers on Linux: a starting folder is a plain POSIX absolute path', () => {
  it('isLocalAbsolutePath takes /home/ana and a name with a space and an accent, and refuses a Windows path, a double slash, a relative path and a URL', () => {
    for (const path of ['/home/ana', '/', '/home/José Müller/Bilder', '/mnt/usb/DCIM']) expect(isLocalAbsolutePathOn(path, 'linux'), path).toBe(true);
    const refused = [String.raw`C:\x`, 'C:/x', String.raw`\\server\share`, '//server/share', '///x', 'photos', './photos', '~', '~/Pictures', 'rest:https://host:8000/repo', 'smb://host/share', 'file:///home/x', ''];
    for (const path of refused) expect(isLocalAbsolutePathOn(path, 'linux'), path).toBe(false);
  });

  it('a Windows path is no starting folder on Linux, and a POSIX path is none on Windows', () => {
    expect(isLocalAbsolutePathOn('/home/ana', 'win32')).toBe(false);
    expect(isLocalAbsolutePathOn(String.raw`C:\Users\ana`, 'linux')).toBe(false);
  });

  it('the folder request keeps a POSIX hint and drops, without refusing, one that is not', () => {
    expect(parseFolderRequestOn({ defaultPath: '/home/ana' }, 'linux')).toEqual({ defaultPath: '/home/ana' });
    expect(parseFolderRequestOn({ defaultPath: String.raw`C:\x` }, 'linux')).toEqual({});
    expect(parseFolderRequestOn({ defaultPath: '//server/share' }, 'linux')).toEqual({});
    expect(parseFolderRequestOn({}, 'linux')).toEqual({});
    expect(parseFolderRequestOn({ defaultPath: 5 }, 'linux')).toBeUndefined();
    expect(parseFolderRequestOn({ title: 'x' }, 'linux')).toBeUndefined();
  });

  it('the file request keeps a POSIX hint and its kind', () => {
    expect(parseFileRequestOn({ kind: 'lut', defaultPath: '/home/ana/luts' }, 'linux')).toEqual({ kind: 'lut', defaultPath: '/home/ana/luts' });
    expect(parseFileRequestOn({ kind: 'lut', defaultPath: String.raw`D:\luts` }, 'linux')).toEqual({ kind: 'lut' });
    expect(parseFileRequestOn({ kind: 'exe' }, 'linux')).toBeUndefined();
  });
});
