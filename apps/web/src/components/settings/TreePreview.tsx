import type { ReactElement } from 'react';
import type { TreeNode } from '@aim/core/layout';
import { FileTree } from '../job/FileTree.tsx';
import { FOCUS_RING } from '../ui/focusRing.ts';
import { scrollRegion } from '../ui/scrollRegion.ts';
import { HINT } from '../ui/text.ts';

/** The folders a layout makes of the sample files (`POST /api/layout/preview`), as a tree; null until the first answer. */
export function TreePreview({ tree, paths }: Readonly<{ tree: TreeNode | null; paths: string[] }>): ReactElement {
  if (tree === null) return <p className={HINT}>No preview yet</p>;
  return (
    <div className="space-y-1">
      <p className={HINT}>{`Preview of ${paths.length} sample ${paths.length === 1 ? 'file' : 'files'}`}</p>
      <div {...scrollRegion('Folder preview')} className={`overflow-x-auto ${FOCUS_RING}`}>
        <FileTree tree={tree} />
      </div>
    </div>
  );
}
