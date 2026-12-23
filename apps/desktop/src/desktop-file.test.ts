import { describe, expect, it } from 'vitest';
import { configHome, dataHome, desktopEntryText, execArgument, readDesktopEntry, repointedText, stringValue } from './desktop-file.ts';
import { linuxBase, linuxHome } from './paths.ts';

const APP_IMAGE = '/home/anna/Apps/AIM-1.20.1-linux-x86_64.AppImage';

/** The menu entry's text for `appImage`, as the file lists it, line by line. */
const lines = (appImage: string, autostart: boolean): string[] => desktopEntryText({ appImage, autostart }).split('\n');

describe('the string escapes of a value', () => {
  it('turns a backslash, a new line, a tab and a carriage return into the specification\'s two characters, and nothing else', () => {
    expect(stringValue(String.raw`a\b`)).toBe(String.raw`a\\b`);
    expect(stringValue('a\nb')).toBe(String.raw`a\nb`);
    expect(stringValue('a\tb')).toBe(String.raw`a\tb`);
    expect(stringValue('a\rb')).toBe(String.raw`a\rb`);
    expect(stringValue('/home/José Müller/a "b" $c `d` 50%')).toBe('/home/José Müller/a "b" $c `d` 50%');
  });

  it('escapes a backslash first, so the characters it adds are not escaped again', () => {
    expect(stringValue('\\\n')).toBe(String.raw`\\\n`);
  });
});

describe('the program as the Exec key writes it', () => {
  it('quotes a plain path and a path with a space and a letter outside ASCII', () => {
    expect(execArgument('/opt/AIM/aim')).toBe('"/opt/AIM/aim"');
    expect(execArgument('/home/José Müller/AIM apps/AIM-1.20.1-linux-x86_64.AppImage')).toBe('"/home/José Müller/AIM apps/AIM-1.20.1-linux-x86_64.AppImage"');
  });

  // The Exec key's own escapes first (`"`, a backquote, `$` and a backslash get a backslash inside the quotes, `%` is doubled), then the string
  // escapes over the whole value, which double every backslash again: one literal backslash in a path is four in the file.
  it.each([
    ['a double quote', '/opt/a"b/aim', String.raw`"/opt/a\\"b/aim"`],
    ['a dollar sign', '/opt/a$b/aim', String.raw`"/opt/a\\$b/aim"`],
    ['a backquote', '/opt/a`b/aim', String.raw`"/opt/a\\`+'`b/aim"'],
    ['a backslash', String.raw`/opt/a\b/aim`, String.raw`"/opt/a\\\\b/aim"`],
    ['a percent sign', '/opt/50%/aim', '"/opt/50%%/aim"'],
    ['a new line', '/opt/a\nb/aim', String.raw`"/opt/a\nb/aim"`],
    ['a tab', '/opt/a\tb/aim', String.raw`"/opt/a\tb/aim"`],
  ])('a path with %s is escaped as the specification says', (_name, program, expected) => {
    expect(execArgument(program)).toBe(expected);
  });
});

describe('the entry text', () => {
  it('the autostart entry is exactly this, with LF line ends and one at the end', () => {
    expect(desktopEntryText({ appImage: APP_IMAGE, autostart: true })).toBe(
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=AIM',
        'Comment=Imports photos and videos from cards and cameras',
        `Exec="${APP_IMAGE}" --hidden`,
        `TryExec=${APP_IMAGE}`,
        'Icon=io.github.hotdog-studio.aim',
        'Terminal=false',
        'Categories=Graphics;Photography;',
        'StartupWMClass=io.github.hotdog-studio.aim',
        'X-GNOME-Autostart-enabled=true',
        '',
      ].join('\n'),
    );
  });

  it('the menu entry has neither --hidden nor the autostart line', () => {
    expect(desktopEntryText({ appImage: APP_IMAGE, autostart: false })).toBe(
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=AIM',
        'Comment=Imports photos and videos from cards and cameras',
        `Exec="${APP_IMAGE}"`,
        `TryExec=${APP_IMAGE}`,
        'Icon=io.github.hotdog-studio.aim',
        'Terminal=false',
        'Categories=Graphics;Photography;',
        'StartupWMClass=io.github.hotdog-studio.aim',
        '',
      ].join('\n'),
    );
  });

  it('never has a carriage return', () => {
    expect(desktopEntryText({ appImage: APP_IMAGE, autostart: true })).not.toContain('\r');
    expect(desktopEntryText({ appImage: APP_IMAGE, autostart: false })).not.toContain('\r');
  });

  it('names an AppImage under a home folder with a space and a letter outside ASCII in the Exec key, quoted, and in TryExec as it is', () => {
    const appImage = '/home/José Müller/AIM apps/AIM-1.20.1-linux-x86_64.AppImage';
    expect(lines(appImage, true)).toContain('Exec="/home/José Müller/AIM apps/AIM-1.20.1-linux-x86_64.AppImage" --hidden');
    expect(lines(appImage, true)).toContain('TryExec=/home/José Müller/AIM apps/AIM-1.20.1-linux-x86_64.AppImage');
    expect(lines(appImage, false)).toContain('Exec="/home/José Müller/AIM apps/AIM-1.20.1-linux-x86_64.AppImage"');
  });

  it('a path with a double quote, a backquote, a dollar sign, a backslash, a percent sign, a space, a new line and a tab is escaped in both keys', () => {
    const appImage = '/opt/a"b`c$d\\e%f g\nh\ti/AIM.AppImage';
    const found = lines(appImage, true);
    expect(found).toContain(String.raw`Exec="/opt/a\\"b\\`+'`'+String.raw`c\\$d\\\\e%%f g\nh\ti/AIM.AppImage" --hidden`);
    expect(found).toContain(String.raw`TryExec=/opt/a"b`+'`'+String.raw`c$d\\e%f g\nh\ti/AIM.AppImage`);
    // A new line in the path never starts a line of its own: the file has the same twelve lines (the last is empty) as for a plain path.
    expect(found).toHaveLength(lines(APP_IMAGE, true).length);
  });
});

describe('the entry text with its AppImage replaced', () => {
  const NEW_APP_IMAGE = '/home/anna/Apps/AIM-1.20.4-linux-x86_64.AppImage';

  it.each([true, false])('is what the entry text is for the new file, for the text AIM wrote (autostart %s)', (autostart) => {
    expect(repointedText(desktopEntryText({ appImage: APP_IMAGE, autostart }), APP_IMAGE, NEW_APP_IMAGE)).toBe(desktopEntryText({ appImage: NEW_APP_IMAGE, autostart }));
  });

  it('changes only the lines whose value names the old file, and keeps every other line, comment, blank line, order and line end', () => {
    const own = desktopEntryText({ appImage: APP_IMAGE, autostart: true }).split('\n');
    const edited = ['# put here by Anna', ...own.slice(0, 3), 'Name[de]=Foto-Import', 'Keywords=photos;import;', '', ...own.slice(3), 'X-GNOME-Autostart-Delay=30'].join('\r\n');
    const repointed = repointedText(edited, APP_IMAGE, NEW_APP_IMAGE);
    const before = edited.split('\r\n');
    const after = repointed.split('\r\n');
    expect(after).toHaveLength(before.length);
    const changed = before.flatMap((line, i) => (line === after[i] ? [] : [after[i]]));
    expect(changed.map((line) => line.split('=')[0])).toEqual(['Exec', 'TryExec']);
    expect(after).toContain('# put here by Anna');
    expect(after).toContain('X-GNOME-Autostart-Delay=30');
    expect(after).toContain('Keywords=photos;import;');
    expect(repointed).not.toContain(APP_IMAGE);
  });

  it('changes any other key that holds the path, in another group too (an action\'s Exec, a Path)', () => {
    const text = `[Desktop Entry]\nExec=${execArgument(APP_IMAGE)}\nPath=${stringValue(APP_IMAGE)}\n\n[Desktop Action Quit]\nExec=${execArgument(APP_IMAGE)} --quit\n`;
    expect(repointedText(text, APP_IMAGE, NEW_APP_IMAGE)).toBe(`[Desktop Entry]\nExec=${execArgument(NEW_APP_IMAGE)}\nPath=${stringValue(NEW_APP_IMAGE)}\n\n[Desktop Action Quit]\nExec=${execArgument(NEW_APP_IMAGE)} --quit\n`);
  });

  it('leaves a value that only starts with the old path, and a comment that names it', () => {
    const text = `# ${stringValue(APP_IMAGE)}\nTryExec=${stringValue(APP_IMAGE)}.bak\nComment=Starts ${APP_IMAGE}\n`;
    expect(repointedText(text, APP_IMAGE, NEW_APP_IMAGE)).toBe(text);
  });

  it('puts a path with a dollar sign and a percent sign in as it is, not as a replacement pattern', () => {
    const odd = '/home/anna/$&/50%/AIM.AppImage';
    expect(repointedText(desktopEntryText({ appImage: APP_IMAGE, autostart: false }), APP_IMAGE, odd)).toBe(desktopEntryText({ appImage: odd, autostart: false }));
  });
});

describe('reading the entry group of a desktop file', () => {
  it('answers the keys of the [Desktop Entry] group of the text this module writes', () => {
    const keys = readDesktopEntry(desktopEntryText({ appImage: APP_IMAGE, autostart: true }));
    expect(keys?.get('Type')).toBe('Application');
    expect(keys?.get('Exec')).toBe(`"${APP_IMAGE}" --hidden`);
    expect(keys?.get('X-GNOME-Autostart-enabled')).toBe('true');
    expect(keys?.has('Hidden')).toBe(false);
  });

  it('answers undefined for a text with no [Desktop Entry] group', () => {
    expect(readDesktopEntry('this is not a desktop file\n')).toBeUndefined();
    expect(readDesktopEntry('')).toBeUndefined();
    expect(readDesktopEntry('[Desktop Action x]\nExec=/bin/x\n')).toBeUndefined();
  });

  it('accepts Windows line ends', () => {
    const keys = readDesktopEntry('[Desktop Entry]\r\nExec=/bin/x\r\nHidden=true\r\n');
    expect(keys?.get('Exec')).toBe('/bin/x');
    expect(keys?.get('Hidden')).toBe('true');
  });

  it('reads only the entry group: keys of another group, comments and lines without a key are left out', () => {
    const text = ['# written by a tool', '[Desktop Entry]', 'Exec=/bin/a', '# Hidden=true', 'no equals sign', '=nokey', '[Desktop Action x]', 'Hidden=true', 'Exec=/bin/b'].join('\n');
    const keys = readDesktopEntry(text);
    expect([...(keys ?? [])]).toEqual([['Exec', '/bin/a']]);
  });

  it('keeps the first of a key that appears twice, and the value after the first equals sign', () => {
    const keys = readDesktopEntry('[Desktop Entry]\nExec=/bin/a --x=1\nExec=/bin/b\n');
    expect(keys?.get('Exec')).toBe('/bin/a --x=1');
  });

  it('reads the entry group wherever it is in the file, and a second group of the same name adds its keys', () => {
    const keys = readDesktopEntry('[Other]\nA=1\n[Desktop Entry]\nB=2\n[Other]\nC=3\n[Desktop Entry]\nD=4\n');
    expect([...(keys ?? [])]).toEqual([
      ['B', '2'],
      ['D', '4'],
    ]);
  });

  it('keeps a localized key as its own key', () => {
    const keys = readDesktopEntry('[Desktop Entry]\nName=AIM\nName[de]=AIM de\n');
    expect(keys?.get('Name[de]')).toBe('AIM de');
  });
});

describe('where the config and data homes are', () => {
  it('the config home is ~/.config when XDG_CONFIG_HOME is not set or is empty', () => {
    expect(configHome({}, '/home/anna')).toBe('/home/anna/.config');
    expect(configHome({ XDG_CONFIG_HOME: '' }, '/home/anna')).toBe('/home/anna/.config');
  });

  it('the data home is ~/.local/share when XDG_DATA_HOME is not set or is empty', () => {
    expect(dataHome({}, '/home/anna')).toBe('/home/anna/.local/share');
    expect(dataHome({ XDG_DATA_HOME: '' }, '/home/anna')).toBe('/home/anna/.local/share');
  });

  it('each is the variable when it is an absolute path', () => {
    expect(configHome({ XDG_CONFIG_HOME: '/data/anna-config' }, '/home/anna')).toBe('/data/anna-config');
    expect(dataHome({ XDG_DATA_HOME: '/data/anna-data' }, '/home/anna')).toBe('/data/anna-data');
  });

  it('each ignores a relative variable, as the base directory rule says', () => {
    expect(configHome({ XDG_CONFIG_HOME: 'config' }, '/home/anna')).toBe('/home/anna/.config');
    expect(configHome({ XDG_CONFIG_HOME: '~/config' }, '/home/anna')).toBe('/home/anna/.config');
    expect(dataHome({ XDG_DATA_HOME: 'data' }, '/home/anna')).toBe('/home/anna/.local/share');
  });

  it('takes the home from HOME when that is absolute and the system\'s own answer otherwise', () => {
    expect(configHome({ HOME: '/home/other' }, '/home/anna')).toBe('/home/other/.config');
    expect(dataHome({ HOME: '/home/other' }, '/home/anna')).toBe('/home/other/.local/share');
    expect(configHome({ HOME: 'relative' }, '/home/anna')).toBe('/home/anna/.config');
    expect(dataHome({}, '/home/anna')).toBe('/home/anna/.local/share');
  });

  it('a home with a space and a letter outside ASCII keeps both', () => {
    expect(configHome({ HOME: '/home/José Müller' }, '')).toBe('/home/José Müller/.config');
    expect(dataHome({ HOME: '/home/José Müller' }, '')).toBe('/home/José Müller/.local/share');
  });

  it('with no home at all each throws, naming the home folder', () => {
    expect(() => configHome({}, '')).toThrow(/home folder/);
    expect(() => dataHome({}, '')).toThrow(/home folder/);
    expect(() => configHome({ XDG_CONFIG_HOME: 'config' }, '')).toThrow(/home folder/);
  });

  it('follows the shell\'s own folder rule: a variable it takes is the one the shell takes, and the same fallback below the same home', () => {
    const env = { HOME: '/home/anna', XDG_DATA_HOME: '/data/x' };
    expect(dataHome(env, '/home/other')).toBe(linuxBase(env.XDG_DATA_HOME, linuxHome(env, '/home/other'), ['.local', 'share']));
    expect(configHome({}, '/home/other')).toBe(linuxBase(undefined, linuxHome({}, '/home/other'), ['.config']));
  });
});
