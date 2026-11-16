import { useMemo } from 'react';
import type { ReactElement } from 'react';
import type { TreeNode } from '@aim/core/layout';
import { TREE_ALL_HIDDEN, everyFolderHidden, isFolderNode, shownTree, treeCountLabel } from '../../lib/hide-skipped.ts';
import type { ShownFolder } from '../../lib/hide-skipped.ts';
import { MUTED } from '../ui/text.ts';

const NO_FOLDERS: readonly string[] = [];

function Branch({ folders }: Readonly<{ folders: readonly ShownFolder[] }>): ReactElement {
  return (
    <ul className="border-l border-zinc-300 pl-3 dark:border-zinc-700">
      {folders.map((folder) => (
        <TreeItem key={`${isFolderNode(folder.node) ? 'dir' : 'file'}:${folder.node.name}`} folder={folder} />
      ))}
    </ul>
  );
}

function TreeItem({ folder }: Readonly<{ folder: ShownFolder }>): ReactElement {
  const { node, hidden, children } = folder;
  const count = treeCountLabel(node.count, hidden);
  return (
    <li className="font-mono">
      {isFolderNode(node) ? `${node.name}/` : node.name}
      {/* A space before the count, so a screen reader does not run the name into it ("B/2 of 4"). */}
      {count !== undefined && (
        <>
          {' '}
          <span className="ml-1 text-zinc-500 dark:text-zinc-400">{count}</span>
        </>
      )}
      {children.length > 0 && <Branch folders={children} />}
    </li>
  );
}

/**
 * The files as the folders that hold them, fully expanded: each folder shows `name/` and the number of files beneath
 * it. While `hide` (skipped files are hidden: the job page's box), a folder whose files are all skipped is left out and
 * a folder with some says how many show of how many and how many are hidden (`shownTree`); `opened` is the folders on
 * the way to a skipped file the person opened, which stay. The root itself is not shown, only what it holds. A plain
 * nested list: it holds only what shows, so nothing it says of its own size can be stale, and nothing in it takes the
 * focus. The layout preview uses it without `hide`. `data-files-tree` marks the list (or the line that stands for it) for the
 * specs and nothing else.
 */
export function FileTree({ tree, hide = false, opened = NO_FOLDERS }: Readonly<{ tree: TreeNode; hide?: boolean; opened?: readonly string[] }>): ReactElement {
  const folders = useMemo(() => shownTree(tree.children ?? [], hide, opened), [tree, hide, opened]);
  if (folders.length === 0) {
    return <p data-files-tree className={MUTED}>{everyFolderHidden(tree, hide, opened) ? TREE_ALL_HIDDEN : 'No folders'}</p>;
  }
  return (
    <ul data-files-tree>
      {folders.map((folder) => (
        <TreeItem key={`${isFolderNode(folder.node) ? 'dir' : 'file'}:${folder.node.name}`} folder={folder} />
      ))}
    </ul>
  );
}
