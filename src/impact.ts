import type { CorrectionOp } from './correction.js';
import { InputError } from './contract.js';
import type { Setup, Strip } from './contract.js';
import { footprintRange } from './projection.js';
import { dilateRect, mergeRects, totalArea, unionBounds } from './rects.js';
import type { Rect } from './rects.js';

export interface ChangedLineRange {
  camera: string;
  kind: CorrectionOp['kind'];
  tick: number;
  yOffset: number;
  /** 该原始行足迹直接相交的输出格矩形（核心变化范围）。 */
  core: Rect;
}

export interface StageRange {
  stage: string;
  rects: Rect[];
  cells: number;
}

export interface ComputationRange {
  /** 所有光学阶段实际局部重算矩形的并集（报告的受影响计算范围）。 */
  rects: Rect[];
  bounds: Rect | null;
  recomputedCells: number;
  gridCells: number;
  fraction: number;
  changedLines: ChangedLineRange[];
  margins: {
    backgroundX: number;
    kernelX: number;
    kernelY: number;
  };
  stages: StageRange[];
}

export interface RegionRangeItem {
  filter: string;
  /** 连通性追踪到实际边界后，受影响区域的完整包围矩形并集。 */
  rects: Rect[];
  bounds: Rect | null;
  beforeRegionIds: string[];
  afterRegionIds: string[];
  tracedToBoundary: true;
}

/**
 * 由更正操作推导核心变化格，再沿三条传播链外扩：
 * 1. 原始行固定曝光足迹按相机纵向偏移投影到相邻输出格（核心矩形本身已含相邻行）；
 * 2. 背景估计在同一行横向 radius 邻域内取两端裁剪 peers；
 * 3. 卷积核水平半径传播残差、垂直半径传播行矩。
 * 外扩后的矩形保证局部重算结果与更正后全量计算逐格一致。
 */
export function computeComputationRange(setup: Setup, strip: Strip, ops: readonly CorrectionOp[]): ComputationRange {
  const gridCells = setup.width * strip.rows;
  const changedLines: ChangedLineRange[] = [];
  const coreRects: Rect[] = [];
  for (const op of ops) {
    const tick = op.kind === 'remove' ? op.tick : op.row.tick;
    const camera = setup.cameras.find(item => item.id === op.camera);
    if (!camera) throw new InputError('correction.ops', '更正引用了未标定相机 ' + op.camera);
    const start = tick + camera.yOffset;
    const yRange = footprintRange(start, setup.stride, strip.firstTick, setup.stride, strip.rows);
    const xStarts = camera.columns.map((_, i) => camera.xOffset + i * camera.xPitch);
    let xFirst = setup.width;
    let xLast = -1;
    for (const columnStart of xStarts) {
      const range = footprintRange(columnStart, camera.xPitch, 0, 1, setup.width);
      if (range) {
        xFirst = Math.min(xFirst, range.first);
        xLast = Math.max(xLast, range.last);
      }
    }
    if (!yRange || xLast < 0) {
      throw new InputError('correction.ops', '更正线 ' + op.camera + ':' + tick + ' 与片段网格没有交集');
    }
    const core: Rect = { left: xFirst, top: yRange.first, right: xLast + 1, bottom: yRange.last + 1 };
    coreRects.push(core);
    changedLines.push({ camera: op.camera, kind: op.kind, tick, yOffset: camera.yOffset, core });
  }

  const backgroundX = setup.background.radius;
  const kernelX = Math.max(0, ...setup.filters.map(filter => (filter.horizontal.length - 1) / 2));
  const kernelY = Math.max(0, ...setup.filters.map(filter => (filter.vertical.length - 1) / 2));

  const backgroundRects = mergeRects(
    coreRects.flatMap(rect => [dilateRect(rect, backgroundX, 0, setup.width, strip.rows)].filter((r): r is Rect => r !== null)),
  );
  const stageRanges: StageRange[] = [
    { stage: 'projection', rects: mergeRects(coreRects), cells: totalArea(coreRects) },
    { stage: 'fusion', rects: mergeRects(coreRects), cells: totalArea(coreRects) },
    { stage: 'background', rects: backgroundRects, cells: totalArea(backgroundRects) },
  ];
  const envelopeParts: Rect[] = [...coreRects, ...backgroundRects];
  for (const filter of setup.filters) {
    const hx = (filter.horizontal.length - 1) / 2;
    const vy = (filter.vertical.length - 1) / 2;
    const responseRects = mergeRects(
      backgroundRects.flatMap(rect => [dilateRect(rect, hx, vy, setup.width, strip.rows)].filter((r): r is Rect => r !== null)),
    );
    stageRanges.push({ stage: 'response:' + filter.name, rects: responseRects, cells: totalArea(responseRects) });
    envelopeParts.push(...responseRects);
  }
  const rects = mergeRects(envelopeParts);
  return {
    rects,
    bounds: unionBounds(rects),
    recomputedCells: totalArea(rects),
    gridCells,
    fraction: gridCells > 0 ? totalArea(rects) / gridCells : 0,
    changedLines,
    margins: { backgroundX, kernelX, kernelY },
    stages: stageRanges,
  };
}
