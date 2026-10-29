import type { ReactElement } from 'react';
import type { TreeNode } from '@aim/core/layout';
import { FileTree } from '../job/FileTree.tsx';

const MUTED = 'text-xs text-zinc-500';

/** The folders a layout makes of the sample files (`POST /api/layout/preview`), as a tree; null until the first answer. */
export function TreePreview({ tree, paths }: Readonly<{ tree: TreeNode | null; paths: string[] }>): ReactElement {
  if (tree === null) return <p className={MUTED}>No preview yet</p>;
  return (
    <div className="space-y-1">
      <p className={MUTED}>{`Preview of ${paths.length} sample ${paths.length === 1 ? 'file' : 'files'}`}</p>
      <div className="overflow-x-auto">
        <FileTree tree={tree} />
      </div>
    </div>
  );
}
