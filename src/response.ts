import type { Filter } from './contract.js';
import { createField, Reason, writeSample } from './field.js';
import type { Field } from './field.js';

interface Moments {
  mass: Float64Array;
  first: Float64Array;
  noise: Float64Array;
  available: Uint8Array;
  cameras: Uint16Array;
  reason: Uint16Array;
}

interface MomentsCell {
  mass: number;
  first: number;
  noise: number;
  available: boolean;
  cameras: number;
  reason: number;
}

/** 单个中间矩格：水平核在 (x,y) 上的可分离卷积矩，运算顺序与 rowMoments 一致。 */
export function momentsAt(source: Field, x: number, y: number, tap: readonly number[]): MomentsCell {
  const width = source.width;
  const radius = (tap.length - 1) / 2;
  const target = y * width + x;
  let mass = 0;
  let first = 0;
  let noise = 0;
  let cameras = 0;
  let reason = 0;
  let available = false;
  for (let k = 0; k < tap.length; k++) {
    const column = x + k - radius;
    if (column < 0 || column >= width || tap[k] === 0) continue;
    const index = y * width + column;
    reason |= source.reason[index];
    if (!source.available[index]) continue;
    available = true;
    const factor = tap[k] * source.coverage[index];
    mass += factor;
    first += factor * source.values[index];
    noise += factor ** 2 * source.variance[index];
    cameras |= source.cameras[index];
  }
  return { mass, first, noise, available, cameras, reason };
}

function rowMoments(source: Field, tap: number[]): Moments {
  const length = source.width * source.rows;
  const result = {
    mass: new Float64Array(length),
    first: new Float64Array(length),
    noise: new Float64Array(length),
    available: new Uint8Array(length),
    cameras: new Uint16Array(length),
    reason: new Uint16Array(length),
  };
  for (let row = 0; row < source.rows; row++) {
    for (let x = 0; x < source.width; x++) {
      const cell = momentsAt(source, x, row, tap);
      const target = row * source.width + x;
      result.mass[target] = cell.mass;
      result.first[target] = cell.first;
      result.noise[target] = cell.noise;
      result.available[target] = Number(cell.available);
      result.cameras[target] = cell.cameras;
      result.reason[target] = cell.reason;
    }
  }
  return result;
}

export interface ResponseCell {
  standardized: number;
  mass: number;
  gated: boolean;
  /** 卷积核覆盖格累积的原因位（成功路径直接写入）。 */
  kernelReason: number;
  /** 应写入 field.reason 的最终原因位（门控路径还会并入目标自身原因与 Filter 位）。 */
  reason: number;
  sample?: {
    value: number;
    variance: number;
    coverage: number;
    cameras: number;
  };
}

/** 单个响应格：垂直核组合水平矩并按极性标准化，与 response 全量路径一致。 */
export function responseAt(source: Field, filter: Filter, x: number, y: number): ResponseCell {
  const width = source.width;
  const radius = (filter.vertical.length - 1) / 2;
  let mass = 0;
  let first = 0;
  let noise = 0;
  let cameras = 0;
  let kernelReason = 0;
  for (const [k, tap] of filter.vertical.entries()) {
    const row = y + k - radius;
    if (row < 0 || row >= source.rows || tap === 0) continue;
    const intermediate = momentsAt(source, x, row, filter.horizontal);
    kernelReason |= intermediate.reason;
    if (!intermediate.available) continue;
    mass += tap * intermediate.mass;
    first += tap * intermediate.first;
    noise += tap * tap * intermediate.noise;
    cameras |= intermediate.cameras;
  }
  const target = y * width + x;
  if (mass + 1e-12 < filter.minimumSupport || !mass || !noise || !source.available[target]) {
    return {
      standardized: 0, mass, gated: true, kernelReason,
      reason: kernelReason | source.reason[target] | Reason.Filter,
    };
  }
  const average = first / mass;
  const variance = noise / mass ** 2;
  const sign = filter.direction === 'dark' ? -1 : 1;
  return {
    standardized: sign * average / Math.sqrt(variance),
    mass, gated: false, kernelReason, reason: kernelReason,
    sample: { value: average, variance, coverage: mass, cameras },
  };
}

export interface Response {
  field: Field;
  standardized: Float64Array;
  filter: Filter;
}

export function response(source: Field, filter: Filter): Response {
  const field = createField(source.width, source.rows);
  const standardized = new Float64Array(field.values.length);
  for (let y = 0; y < source.rows; y++) {
    for (let x = 0; x < source.width; x++) {
      const target = y * source.width + x;
      const cell = responseAt(source, filter, x, y);
      standardized[target] = cell.standardized;
      if (cell.sample) {
        writeSample(field, target, cell.sample.value, cell.sample.variance,
          cell.sample.coverage, cell.sample.cameras, cell.reason);
      } else {
        field.reason[target] = cell.reason;
        field.coverage[target] = cell.mass;
      }
    }
  }
  return { field, standardized, filter };
}

/**
 * 在从旧响应复制的字段上只重算给定矩形并集。
 * 矩形必须覆盖变化残差经水平/垂直核半径传播后的全部目标格。
 */
export function patchResponse(
  base: Response, source: Field, filter: Filter,
  rects: readonly { left: number; top: number; right: number; bottom: number }[],
): Response {
  const field = cloneResponseField(base.field);
  const standardized = base.standardized.slice();
  for (const rect of rects) {
    for (let y = rect.top; y < rect.bottom; y++) {
      for (let x = rect.left; x < rect.right; x++) {
        const target = y * field.width + x;
        const cell = responseAt(source, filter, x, y);
        standardized[target] = cell.standardized;
        if (cell.sample) {
          writeSample(field, target, cell.sample.value, cell.sample.variance,
            cell.sample.coverage, cell.sample.cameras, cell.reason);
        } else {
          field.available[target] = 0;
          field.values[target] = 0;
          field.variance[target] = 0;
          field.cameras[target] = 0;
          field.reason[target] = cell.reason;
          field.coverage[target] = cell.mass;
        }
      }
    }
  }
  return { field, standardized, filter };
}

function cloneResponseField(field: Field): Field {
  return {
    width: field.width,
    rows: field.rows,
    values: field.values.slice(),
    variance: field.variance.slice(),
    coverage: field.coverage.slice(),
    available: field.available.slice(),
    reason: field.reason.slice(),
    cameras: field.cameras.slice(),
  };
}
