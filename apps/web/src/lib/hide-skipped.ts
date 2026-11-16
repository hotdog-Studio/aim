// "Hide skipped" on the job page: a view filter of this browser, never of the data. Skipped means the file's
// state is `skipped`, whatever its reason (already imported, at the destination, not taken, a duplicate, merged):
// exactly the files the job's "Skipped" figure counts. No React and no DOM at import time.

import type { TreeNode } from '@aim/core/layout';

/** The localStorage key, one for every job; absent means on (the default). */
export const HIDE_SKIPPED_KEY = 'aim-hide-skipped';

/** On unless a stored `0` says off: nothing, any other value, or a storage that throws (blocked, private mode) is on. */
export function readHideSkipped(storage: Pick<Storage, 'getItem'>): boolean {
  try {
    return storage.getItem(HIDE_SKIPPED_KEY) !== '0';
  } catch {
    return true;
  }
}

/** Remembers off as `0`; on removes the key, the default. A storage that refuses leaves the choice on this page only. */
export function storeHideSkipped(storage: Pick<Storage, 'setItem' | 'removeItem'>, hide: boolean): void {
  try {
    if (hide) storage.removeItem(HIDE_SKIPPED_KEY);
    else storage.setItem(HIDE_SKIPPED_KEY, '0');
  } catch {
    // Blocked or full: the choice holds until the page closes.
  }
}

/**
 * Whether skipped files are hidden now. Selecting Skipped in the Files list is an explicit ask for them, so it
 * counts as the box being off while it lasts; the stored choice is not touched.
 */
export function hidesSkipped(stored: boolean, skippedSelected: boolean): boolean {
  return stored && !skippedSelected;
}

/**
 * Whether a file is left out while skipped files are hidden: it is skipped and it is not the one the person opened (which
 * shows regardless, until they open another or change the filter).
 */
export function isHiddenFile(skipped: boolean, id: number, opened: number | undefined): boolean {
  return skipped && id !== opened;
}

/** `files` without the skipped ones, in their order. The caller applies it only while skipped files are hidden and keeps the list itself otherwise. */
export function withoutSkipped<T>(files: readonly T[], isSkipped: (file: T) => boolean): readonly T[] {
  return files.filter((file) => !isSkipped(file));
}

/**
 * The line that tells nobody's files are missing. `partial`: more files are still to be looked through, so
 * the count is of what has been loaded.
 */
export function hiddenCountLine(count: number, partial = false): string {
  return `${count} skipped ${count === 1 ? 'file' : 'files'} hidden${partial ? ' so far' : ''}`;
}

/** What the box says while the page is still looking through the job's files for ones that show. */
export function lookingLine(looked: number, total: number): string {
  return `Looking through ${looked} of ${total} files…`;
}

/**
 * Whether the page asks for another page of files by itself: skipped files are hidden, pages remain, and fewer
 * files show than `wanted` (one page's worth, raised by a page each time "Load more" is pressed). Nothing is asked
 * for while skipped files are shown, so a job with none makes the requests it always made.
 */
export function needsMore({ hiding, more, visible, wanted }: { hiding: boolean; more: boolean; visible: number; wanted: number }): boolean {
  return hiding && more && visible < wanted;
}

/** Said in place of the folders when skipped files are hidden and every folder holds only skipped files. */
export const TREE_ALL_HIDDEN = 'No folders to show: every file in them was skipped.';

/** Said in place of the list when skipped files are hidden and every file listed was skipped (the Files table, and the box's status region). */
export const LIST_ALL_HIDDEN = 'No files to show: every file listed here was skipped.';

/** How many skipped files are left out of what shows: the one wording of the list's pager and of a folder's count. */
export const skippedHiddenText = (hidden: number): string => `${hidden} skipped hidden`;

/** A folder of the job's files tree as the page shows it: the node, how many skipped files beneath it are left out, and the folders in it that show. */
export interface ShownFolder {
  node: TreeNode;
  hidden: number;
  children: ShownFolder[];
}

/** A folder carries a count or children; a node with neither is a file. */
export const isFolderNode = (node: TreeNode): boolean => node.count !== undefined || node.children !== undefined;

/**
 * The files tree as it shows while `hide`: a folder whose files, at any depth, are all skipped is left out (the
 * server's `skipped` is the number of skipped files beneath a folder, as `count` is of all), and a folder with
 * some skipped files stays with that number as `hidden`. `opened` is the folders on the way to the skipped file the
 * person opened (`openedDirs`): they stay although they hold only skipped files, and that file counts as shown.
 * A node without a `skipped` number (an older server) has none to hide. Nothing is hidden while not `hide`.
 */
export function shownTree(nodes: readonly TreeNode[], hide: boolean, opened: readonly string[] = []): ShownFolder[] {
  const shown: ShownFolder[] = [];
  for (const node of nodes) {
    const onPath = isFolderNode(node) && opened[0] === node.name;
    const count = node.count ?? 0;
    const skipped = hide && isFolderNode(node) ? (node.skipped ?? 0) : 0;
    if (skipped > 0 && skipped >= count && !onPath) continue;
    shown.push({
      node,
      hidden: Math.max(0, skipped - (onPath && skipped > 0 ? 1 : 0)),
      children: shownTree(node.children ?? [], hide, onPath ? opened.slice(1) : []),
    });
  }
  return shown;
}

/** Whether the tree has folders and, while `hide`, every one of them is left out: all they hold is skipped files. */
export function everyFolderHidden(root: TreeNode, hide: boolean, opened: readonly string[] = []): boolean {
  return hide && (root.children?.length ?? 0) > 0 && shownTree(root.children ?? [], hide, opened).length === 0;
}

/**
 * The number a folder shows: its count of files, or, when skipped files are hidden from it, how many show of how many
 * in the style of the list's pager ("5 of 12, 7 skipped hidden"). Nothing for a node with no count.
 */
export function treeCountLabel(count: number | undefined, hidden: number): string | undefined {
  if (count === undefined) return undefined;
  return hidden > 0 ? `${count - hidden} of ${count}, ${skippedHiddenText(hidden)}` : String(count);
}

/** The folders of a file's path, split as the server builds the tree (empty segments dropped); none for a file at the root. */
export function openedDirs(relpath: string): string[] {
  return relpath.split('/').slice(0, -1).filter((part) => part !== '');
}
