import { describe, expect, it } from 'vitest';
import type { TreeNode } from '@aim/core/layout';
import {
  HIDE_SKIPPED_KEY,
  LIST_ALL_HIDDEN,
  hiddenCountLine,
  hidesSkipped,
  isHiddenFile,
  lookingLine,
  needsMore,
  everyFolderHidden,
  openedDirs,
  readHideSkipped,
  shownTree,
  skippedHiddenText,
  storeHideSkipped,
  treeCountLabel,
  withoutSkipped,
} from './hide-skipped.ts';

/** A localStorage over a Map, and the Map to look into. */
function memoryStorage(entries: Record<string, string> = {}) {
  const map = new Map(Object.entries(entries));
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
  return { map, storage };
}

/** A storage that refuses every call, as a blocked or private-mode one does. */
const refusing = {
  getItem: (): string | null => {
    throw new DOMException('The operation is insecure.', 'SecurityError');
  },
  setItem: (): void => {
    throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
  },
  removeItem: (): void => {
    throw new DOMException('The operation is insecure.', 'SecurityError');
  },
};

describe('readHideSkipped', () => {
  it('is on with nothing stored, and off only for a stored 0', () => {
    expect(readHideSkipped(memoryStorage().storage)).toBe(true);
    expect(readHideSkipped(memoryStorage({ [HIDE_SKIPPED_KEY]: '0' }).storage)).toBe(false);
  });

  it('reads any other stored value, garbage included, as the default: on', () => {
    for (const value of ['1', 'true', 'false', 'off', '', ' 0', '00', '{"hide":false}']) {
      expect(readHideSkipped(memoryStorage({ [HIDE_SKIPPED_KEY]: value }).storage), value).toBe(true);
    }
  });

  it('is on from a storage that throws', () => {
    expect(readHideSkipped(refusing)).toBe(true);
  });
});

describe('storeHideSkipped', () => {
  it('stores 0 under HIDE_SKIPPED_KEY for off and removes the key for on, leaving other keys alone', () => {
    const { map, storage } = memoryStorage({ other: 'kept' });
    storeHideSkipped(storage, false);
    expect(Object.fromEntries(map)).toEqual({ other: 'kept', [HIDE_SKIPPED_KEY]: '0' });
    storeHideSkipped(storage, true);
    expect(Object.fromEntries(map)).toEqual({ other: 'kept' });
  });

  it('does not throw when the storage refuses', () => {
    expect(() => storeHideSkipped(refusing, false)).not.toThrow();
    expect(() => storeHideSkipped(refusing, true)).not.toThrow();
  });

  it('round-trips through read', () => {
    const { storage } = memoryStorage();
    storeHideSkipped(storage, false);
    expect(readHideSkipped(storage)).toBe(false);
    storeHideSkipped(storage, true);
    expect(readHideSkipped(storage)).toBe(true);
  });
});

describe('hidesSkipped', () => {
  it('hides when the stored choice is on, unless Skipped is selected in the Files list, which implies off', () => {
    expect(hidesSkipped(true, false)).toBe(true);
    expect(hidesSkipped(true, true)).toBe(false);
    expect(hidesSkipped(false, false)).toBe(false);
    expect(hidesSkipped(false, true)).toBe(false);
  });
});

describe('withoutSkipped', () => {
  const files = [
    { id: 1, skipped: false },
    { id: 2, skipped: true },
    { id: 3, skipped: false },
    { id: 4, skipped: true },
  ];
  const isSkipped = (f: { skipped: boolean }): boolean => f.skipped;

  it('drops the skipped files, keeping the order of the rest', () => {
    expect(withoutSkipped(files, isSkipped).map((f) => f.id)).toEqual([1, 3]);
  });

  it('keeps every file when none is skipped, and copes with none', () => {
    expect(withoutSkipped(files.filter((f) => !f.skipped), isSkipped)).toEqual([files[0], files[2]]);
    expect(withoutSkipped([], isSkipped)).toEqual([]);
  });

  it('leaves the list it was given alone', () => {
    const before = structuredClone(files);
    withoutSkipped(files, isSkipped);
    expect(files).toEqual(before);
  });
});

describe('hiddenCountLine', () => {
  it('says "1 skipped file hidden" and "N skipped files hidden"', () => {
    expect(hiddenCountLine(1)).toBe('1 skipped file hidden');
    expect(hiddenCountLine(2)).toBe('2 skipped files hidden');
    expect(hiddenCountLine(154)).toBe('154 skipped files hidden');
  });

  it('adds "so far" while more files are still to be looked through', () => {
    expect(hiddenCountLine(1, true)).toBe('1 skipped file hidden so far');
    expect(hiddenCountLine(40, true)).toBe('40 skipped files hidden so far');
    expect(hiddenCountLine(40, false)).toBe('40 skipped files hidden');
  });
});

describe('lookingLine', () => {
  it('says how many of the files it has looked through', () => {
    expect(lookingLine(600, 10_004)).toBe('Looking through 600 of 10004 files…');
    expect(lookingLine(60, 150)).toBe('Looking through 60 of 150 files…');
  });
});

describe('needsMore: do I ask for another page', () => {
  const base = { hiding: true, more: true, visible: 4, wanted: 60 };

  it('does while skipped files are hidden, pages remain and fewer files show than one page holds', () => {
    expect(needsMore(base)).toBe(true);
    expect(needsMore({ ...base, visible: 59 })).toBe(true);
    expect(needsMore({ ...base, visible: 0 })).toBe(true);
  });

  it('does not once a full page shows, nor when more than the page wanted shows', () => {
    expect(needsMore({ ...base, visible: 60 })).toBe(false);
    expect(needsMore({ ...base, visible: 61 })).toBe(false);
  });

  it('does not at the last page, whatever shows', () => {
    expect(needsMore({ ...base, more: false })).toBe(false);
    expect(needsMore({ ...base, more: false, visible: 0 })).toBe(false);
  });

  it('does not while skipped files are shown: nothing is looked for', () => {
    expect(needsMore({ ...base, hiding: false })).toBe(false);
    expect(needsMore({ ...base, hiding: false, visible: 0 })).toBe(false);
  });

  it('follows a raised target: after "Load more" the next screenful is a page more than what shows', () => {
    expect(needsMore({ ...base, visible: 60, wanted: 120 })).toBe(true);
    expect(needsMore({ ...base, visible: 119, wanted: 120 })).toBe(true);
    expect(needsMore({ ...base, visible: 120, wanted: 120 })).toBe(false);
  });
});

describe('isHiddenFile', () => {
  it('hides a skipped file, shows any other, and shows the skipped file the person opened', () => {
    expect(isHiddenFile(true, 7, undefined)).toBe(true);
    expect(isHiddenFile(true, 7, 8)).toBe(true);
    expect(isHiddenFile(true, 7, 7)).toBe(false);
    expect(isHiddenFile(false, 7, undefined)).toBe(false);
    expect(isHiddenFile(false, 7, 7)).toBe(false);
  });
});

// The job's files tree: folders with the files beneath them (`count`) and how many of those are skipped (`skipped`).
const folder = (name: string, count: number, skipped: number, children?: TreeNode[]): TreeNode => ({
  name,
  count,
  skipped,
  ...(children === undefined ? {} : { children }),
});
/** A: all skipped. B: mixed. C: mixed with an all-skipped folder inside. D: nothing skipped. */
const TREE: TreeNode[] = [
  folder('A', 2, 2),
  folder('B', 3, 1),
  folder('C', 5, 3, [folder('inner', 3, 3), folder('keep', 1, 0)]),
  folder('D', 4, 0),
];
const namesOf = (shown: ReturnType<typeof shownTree>): string[] => shown.map((f) => f.node.name);

describe('shownTree', () => {
  it('shows every folder, with nothing hidden, while the box is off', () => {
    const shown = shownTree(TREE, false);
    expect(namesOf(shown)).toEqual(['A', 'B', 'C', 'D']);
    expect(shown.map((f) => f.hidden)).toEqual([0, 0, 0, 0]);
    expect(namesOf(shown[2]!.children)).toEqual(['inner', 'keep']);
  });

  it('leaves out a folder whose files, at any depth, are all skipped, and keeps the rest in order', () => {
    expect(namesOf(shownTree(TREE, true))).toEqual(['B', 'C', 'D']);
  });

  it('keeps a mixed folder with the number of skipped files it hides, a clean one with none', () => {
    const shown = shownTree(TREE, true);
    expect(shown.map((f) => f.hidden)).toEqual([1, 3, 0]);
  });

  it('leaves out an all-skipped folder inside a mixed one, and the mixed one still counts it as hidden', () => {
    const c = shownTree(TREE, true)[1]!;
    expect(namesOf(c.children)).toEqual(['keep']);
    expect(c.node.count).toBe(5);
    expect(c.hidden).toBe(3);
  });

  it('leaves out a folder that holds only all-skipped folders (its own count says so)', () => {
    const nested = [folder('X', 4, 4, [folder('x1', 2, 2), folder('x2', 2, 2)])];
    expect(shownTree(nested, true)).toEqual([]);
  });

  it('shows a folder with no files and no skipped ones (a count of 0 is nothing to hide)', () => {
    expect(namesOf(shownTree([folder('Empty', 0, 0)], true))).toEqual(['Empty']);
  });

  it('treats a folder without a skipped number (an older server) as having none hidden', () => {
    const old: TreeNode[] = [{ name: 'DCIM', count: 5, children: [{ name: 'a', count: 5 }] }];
    const shown = shownTree(old, true);
    expect(namesOf(shown)).toEqual(['DCIM']);
    expect(shown[0]!.hidden).toBe(0);
    expect(shown[0]!.children[0]!.hidden).toBe(0);
  });

  it('keeps a node that is a file (no count, no children) as it is', () => {
    const files: TreeNode[] = [{ name: 'a.JPG' }, folder('A', 1, 1)];
    expect(namesOf(shownTree(files, true))).toEqual(['a.JPG']);
  });

  it('shows the folders on the way to the file the person opened although they hold only skipped files, counting that file as shown', () => {
    const shown = shownTree(TREE, true, ['A']);
    expect(namesOf(shown)).toEqual(['A', 'B', 'C', 'D']);
    expect(shown[0]!.hidden).toBe(1);
    const deep = shownTree(TREE, true, ['C', 'inner']);
    expect(namesOf(deep)).toEqual(['B', 'C', 'D']);
    expect(namesOf(deep[1]!.children)).toEqual(['inner', 'keep']);
    expect(deep[1]!.hidden).toBe(2);
    expect(deep[1]!.children[0]!.hidden).toBe(2);
  });

  it('does not let the opened file reach into a folder of the same name elsewhere', () => {
    const shown = shownTree([folder('P', 2, 2, [folder('A', 2, 2)]), folder('A', 1, 1)], true, ['P', 'A']);
    expect(namesOf(shown)).toEqual(['P']);
    expect(namesOf(shown[0]!.children)).toEqual(['A']);
  });

  it('never reports a negative number of hidden files', () => {
    expect(shownTree([folder('A', 2, 0)], true, ['A'])[0]!.hidden).toBe(0);
  });
});

describe('everyFolderHidden', () => {
  const root = (children: TreeNode[]): TreeNode => ({ name: '/', count: 9, skipped: 9, children });

  it('is true while hiding when every folder holds only skipped files, at the top level', () => {
    expect(everyFolderHidden(root([folder('A', 2, 2), folder('B', 3, 3)]), true)).toBe(true);
  });

  it('is false while not hiding, or when a folder shows', () => {
    expect(everyFolderHidden(root([folder('A', 2, 2)]), false)).toBe(false);
    expect(everyFolderHidden(root([folder('A', 2, 2), folder('B', 3, 1)]), true)).toBe(false);
  });

  it('is false for a tree with no folder at all: nothing was hidden', () => {
    expect(everyFolderHidden({ name: '/', count: 2, skipped: 2 }, true)).toBe(false);
    expect(everyFolderHidden(root([]), true)).toBe(false);
  });

  it('is false when the folder of the file the person opened keeps one shown', () => {
    expect(everyFolderHidden(root([folder('A', 2, 2)]), true, ['A'])).toBe(false);
  });
});

describe('treeCountLabel', () => {
  it('is the plain count when nothing is hidden, in the style of the list pager when some are', () => {
    expect(treeCountLabel(12, 0)).toBe('12');
    expect(treeCountLabel(12, 7)).toBe('5 of 12, 7 skipped hidden');
    expect(treeCountLabel(1, 0)).toBe('1');
  });

  it('is nothing for a node with no count', () => {
    expect(treeCountLabel(undefined, 0)).toBeUndefined();
  });
});

describe('the wording the grid, the pager and the tree share', () => {
  it('words the skipped files left out once, for the pager and for a folder', () => {
    expect(skippedHiddenText(7)).toBe('7 skipped hidden');
    expect(treeCountLabel(12, 7)).toBe(`5 of 12, ${skippedHiddenText(7)}`);
  });

  it('says of an emptied list that every file listed was skipped', () => {
    expect(LIST_ALL_HIDDEN).toBe('No files to show: every file listed here was skipped.');
  });
});

describe('openedDirs', () => {
  it('is the folders of a path, as the server splits them, and none for a file at the root', () => {
    expect(openedDirs('DCIM/100MSDCF/DSC00001.JPG')).toEqual(['DCIM', '100MSDCF']);
    expect(openedDirs('DSC00001.JPG')).toEqual([]);
    expect(openedDirs('/DCIM//a/x.JPG')).toEqual(['DCIM', 'a']);
    expect(openedDirs('')).toEqual([]);
  });
});
