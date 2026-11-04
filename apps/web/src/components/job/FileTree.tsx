import type { ReactElement } from 'react';
import type { TreeNode } from '@aim/core/layout';
import { MUTED } from '../ui/text.ts';

/** A folder carries a count or children; a node with neither is a file. */
const isFolder = (node: TreeNode): boolean => node.count !== undefined || node.children !== undefined;

function Branch({ nodes }: Readonly<{ nodes: TreeNode[] }>): ReactElement {
  return (
    <ul className="border-l border-zinc-300 pl-3 dark:border-zinc-700">
      {nodes.map((node) => (
        <TreeItem key={`${isFolder(node) ? 'dir' : 'file'}:${node.name}`} node={node} />
      ))}
    </ul>
  );
}

function TreeItem({ node }: Readonly<{ node: TreeNode }>): ReactElement {
  return (
    <li className="font-mono">
      {isFolder(node) ? `${node.name}/` : node.name}
      {node.count !== undefined && <span className="ml-2 text-zinc-500 dark:text-zinc-400">{node.count}</span>}
      {node.children && node.children.length > 0 && <Branch nodes={node.children} />}
    </li>
  );
}

/**
 * The files as the folders that hold them, fully expanded: each folder shows `name/` and the
 * number of files beneath it. The root itself is not shown, only what it holds.
 */
export function FileTree({ tree }: Readonly<{ tree: TreeNode }>): ReactElement {
  const top = tree.children ?? [];
  if (top.length === 0) return <p className={MUTED}>No folders</p>;
  return (
    <ul>
      {top.map((node) => (
        <TreeItem key={`${isFolder(node) ? 'dir' : 'file'}:${node.name}`} node={node} />
      ))}
    </ul>
  );
}
