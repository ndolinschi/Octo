import { firstTrue } from "../../lib/bisect";

/** Trees larger than this render only the visible window of rows plus overscan. */
export const FILE_TREE_VIRTUAL_THRESHOLD = 150;
export const FILE_TREE_OVERSCAN = 16;
/** Top margin (`mt-2` = 8px) added before each root folder after the first. */
export const FILE_TREE_ROOT_GAP_PX = 8;

export type TreeWindow = {
  virtual: boolean;
  start: number;
  end: number;
  topPad: number;
  bottomPad: number;
  totalHeight: number;
};

/** Pixel offset of row `index` from the top of the tree container, accounting for 8px gaps on non-first root folders. */
export function treeRowTop(index: number, rowHeight: number, rootGapIndexes: readonly number[]): number {
  let gaps = 0;
  for (const gapAt of rootGapIndexes) {
    if (gapAt <= index) gaps += 1;
    else break;
  }
  return index * rowHeight + gaps * FILE_TREE_ROOT_GAP_PX;
}

export function treeTotalHeight(count: number, rowHeight: number, rootGapIndexes: readonly number[]): number {
  return count * rowHeight + rootGapIndexes.length * FILE_TREE_ROOT_GAP_PX;
}

export function computeTreeWindow(opts: {
  count: number;
  rowHeight: number;
  rootGapIndexes: readonly number[];
  scrollTop: number;
  viewportHeight: number;
  overscan?: number;
}): TreeWindow {
  const { count, rowHeight, rootGapIndexes, scrollTop, viewportHeight } = opts;
  const totalHeight = treeTotalHeight(count, rowHeight, rootGapIndexes);
  if (count <= FILE_TREE_VIRTUAL_THRESHOLD) {
    return { virtual: false, start: 0, end: count, topPad: 0, bottomPad: 0, totalHeight };
  }
  const overscan = opts.overscan ?? FILE_TREE_OVERSCAN;
  const effectiveHeight = viewportHeight > 0 ? viewportHeight : 600;
  const firstVisible = firstTrue(count, (i) => treeRowTop(i + 1, rowHeight, rootGapIndexes) > scrollTop);
  const start = Math.max(0, firstVisible - overscan);
  const afterVisible = firstTrue(count, (i) => treeRowTop(i, rowHeight, rootGapIndexes) >= scrollTop + effectiveHeight);
  const end = Math.min(count, afterVisible + overscan);
  const topPad = treeRowTop(start, rowHeight, rootGapIndexes);
  const bottomPad = Math.max(0, totalHeight - treeRowTop(end, rowHeight, rootGapIndexes));
  return { virtual: true, start, end, topPad, bottomPad, totalHeight };
}
