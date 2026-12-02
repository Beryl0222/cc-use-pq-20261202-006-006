import type { CalibratedScan } from './calibration.js';
import type { Setup, Strip } from './contract.js';
import { createField, Reason, writeSample } from './field.js';
import type { Field } from './field.js';

export interface Overlap {
  index: number;
  mass: number;
}

export interface AxisPlan {
  buckets: Overlap[][];
  maximumLoad: number;
}

export function projectAxis(starts: readonly number[], physicalWidth: number, origin: number,
  spacing: number, cells: number): AxisPlan {
  const buckets: Overlap[][] = Array.from({ length: cells }, () => []);
  for (const [index, start] of starts.entries()) {
    const end = start + physicalWidth;
    if (end <= origin || start >= origin + cells * spacing) continue;
    const first = Math.max(0, Math.floor((start - origin) / spacing));
    const last = Math.min(cells - 1, Math.ceil((end - origin) / spacing) - 1);
    for (let i = first; i <= last; i++) {
      const low = origin + i * spacing;
      const high = low + spacing;
      const mass = (Math.min(end, high) - Math.max(start, low)) / spacing;
      if (mass > 0) buckets[i].push({ index, mass });
    }
  }
  const maximumLoad = buckets.reduce((max, bucket) => Math.max(max, bucket.length), 0);
  return { buckets, maximumLoad };
}

/** 一个物理足迹（半开区间 [start, start+length)）与网格轴相交的格下标范围。 */
export function footprintRange(
  start: number, physicalLength: number, origin: number, spacing: number, cells: number,
): { first: number; last: number } | null {
  const end = start + physicalLength;
  if (end <= origin || start >= origin + cells * spacing) return null;
  const first = Math.max(0, Math.floor((start - origin) / spacing));
  const last = Math.min(cells - 1, Math.ceil((end - origin) / spacing) - 1);
  if (first > last) return null;
  return { first, last };
}

interface AggregatedCell {
  mass: number;
  total: number;
  variance: number;
  reason: number;
}

function aggregateCell(
  scan: CalibratedScan, xPlan: AxisPlan, yPlan: AxisPlan, x: number, y: number,
): AggregatedCell {
  const sourceRows = yPlan.buckets[y];
  const sourceColumns = xPlan.buckets[x];
  let mass = 0;
  let total = 0;
  let variance = 0;
  let reason = 0;
  for (const cy of sourceRows) {
    const row = scan.rows[cy.index];
    for (const cx of sourceColumns) {
      const cause = row.reason[cx.index];
      if (cause) {
        reason |= cause;
        continue;
      }
      const scale = cx.mass * cy.mass;
      mass += scale;
      total += scale * row.values[cx.index];
      variance += scale * scale * row.variance[cx.index];
    }
  }
  return { mass, total, variance, reason };
}

export interface RegistrationGeometry {
  maximumHorizontalLoad: number;
  maximumVerticalLoad: number;
}

export function registerScan(scan: CalibratedScan, setup: Setup, strip: Strip, cameraMask: number) {
  const xStarts = scan.camera.columns.map((_, i) => scan.camera.xOffset + i * scan.camera.xPitch);
  const xPlan = projectAxis(xStarts, scan.camera.xPitch, 0, 1, setup.width);
  const yPlan = projectAxis(scan.rows.map(row => row.start), setup.stride, strip.firstTick, setup.stride, strip.rows);
  const field = createField(setup.width, strip.rows);
  writeProjection(field, scan, xPlan, yPlan, cameraMask, null);
  return {
    field,
    id: scan.camera.id,
    view: scan.camera.view,
    trust: scan.camera.trust,
    geometry: { maximumHorizontalLoad: xPlan.maximumLoad, maximumVerticalLoad: yPlan.maximumLoad } as RegistrationGeometry,
  };
}

/**
 * 把投影结果写入 field；rects 为 null 时重算全网格，否则只重算矩形并集内的格。
 * 矩形外的数组保持调用方提供的旧值，因此增量路径可在克隆字段上局部刷新。
 */
export function writeProjection(
  field: Field, scan: CalibratedScan, xPlan: AxisPlan, yPlan: AxisPlan,
  cameraMask: number, rects: readonly { left: number; top: number; right: number; bottom: number }[] | null,
): RegistrationGeometry {
  const width = field.width;
  const height = field.rows;
  const ranges: Array<[number, number, number, number]> = rects
    ? rects.map(rect => [
      Math.max(0, rect.left), Math.min(width, rect.right),
      Math.max(0, rect.top), Math.min(height, rect.bottom),
    ])
    : [[0, width, 0, height]];
  for (const [left, right, top, bottom] of ranges) {
    for (let y = top; y < bottom; y++) {
      for (let x = left; x < right; x++) {
        const position = y * width + x;
        const cell = aggregateCell(scan, xPlan, yPlan, x, y);
        if (!cell.mass) {
          field.available[position] = 0;
          field.values[position] = 0;
          field.variance[position] = 0;
          field.cameras[position] = 0;
          field.coverage[position] = 0;
          field.reason[position] = cell.reason | Reason.Gap;
          continue;
        }
        writeSample(field, position, cell.total / cell.mass, cell.variance / (cell.mass * cell.mass),
          Math.min(cell.mass, 1), cameraMask, cell.reason);
      }
    }
  }
  return { maximumHorizontalLoad: xPlan.maximumLoad, maximumVerticalLoad: yPlan.maximumLoad };
}

/** 为更正后的相机扫描构建投影计划（几何与全量 registerScan 一致）。 */
export function projectionPlans(scan: CalibratedScan, setup: Setup, strip: Strip) {
  const xStarts = scan.camera.columns.map((_, i) => scan.camera.xOffset + i * scan.camera.xPitch);
  const xPlan = projectAxis(xStarts, scan.camera.xPitch, 0, 1, setup.width);
  const yPlan = projectAxis(scan.rows.map(row => row.start), setup.stride, strip.firstTick, setup.stride, strip.rows);
  return { xPlan, yPlan, geometry: { maximumHorizontalLoad: xPlan.maximumLoad, maximumVerticalLoad: yPlan.maximumLoad } };
}

export type Registered = ReturnType<typeof registerScan>;
