/** 半开网格矩形：left/right 为横向格下标（right 不含），top/bottom 为纵向格行（bottom 不含）。 */
export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export function rectArea(rect: Rect): number {
  return Math.max(0, rect.right - rect.left) * Math.max(0, rect.bottom - rect.top);
}

export function clampRect(rect: Rect, width: number, rows: number): Rect | null {
  const left = Math.max(0, Math.min(width, rect.left));
  const right = Math.max(0, Math.min(width, rect.right));
  const top = Math.max(0, Math.min(rows, rect.top));
  const bottom = Math.max(0, Math.min(rows, rect.bottom));
  if (left >= right || top >= bottom) return null;
  return { left, top, right, bottom };
}

/** 各方向外扩 dx/dy 个格（可为 0），并裁剪到网格。 */
export function dilateRect(rect: Rect, dx: number, dy: number, width: number, rows: number): Rect | null {
  return clampRect({
    left: rect.left - dx,
    top: rect.top - dy,
    right: rect.right + dx,
    bottom: rect.bottom + dy,
  }, width, rows);
}

/**
 * 合并相交或相接的矩形为互不重叠的并集矩形列表（按 top、left 排序）。
 * 合并可能产生少量包围盒空隙，但所有重算路径都按同一套算子逐格刷新，超集仍然精确。
 */
export function mergeRects(rects: readonly Rect[]): Rect[] {
  const sorted = rects
    .filter(rect => rect.right > rect.left && rect.bottom > rect.top)
    .map(rect => ({ ...rect }))
    .sort((a, b) => a.top - b.top || a.left - b.left);
  const merged: Rect[] = [];
  for (const rect of sorted) {
    const last = merged.at(-1);
    if (last && rect.left <= last.right && rect.right >= last.left &&
      rect.top <= last.bottom && rect.bottom >= last.top) {
      last.left = Math.min(last.left, rect.left);
      last.top = Math.min(last.top, rect.top);
      last.right = Math.max(last.right, rect.right);
      last.bottom = Math.max(last.bottom, rect.bottom);
    } else {
      merged.push(rect);
    }
  }
  return merged;
}

export function unionBounds(rects: readonly Rect[]): Rect | null {
  if (rects.length === 0) return null;
  return {
    left: Math.min(...rects.map(r => r.left)),
    top: Math.min(...rects.map(r => r.top)),
    right: Math.max(...rects.map(r => r.right)),
    bottom: Math.max(...rects.map(r => r.bottom)),
  };
}

export function totalArea(rects: readonly Rect[]): number {
  return mergeRects(rects).reduce((sum, rect) => sum + rectArea(rect), 0);
}
