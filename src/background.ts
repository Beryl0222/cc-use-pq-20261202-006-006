import type { Setup } from './contract.js';
import { createField, Reason, writeSample } from './field.js';
import type { Field } from './field.js';

interface Peer {
  value: number;
  variance: number;
  coverage: number;
}

export interface Fit {
  level: number;
  noise: number;
  count: number;
  coverage: number;
}

export function fitBackground(peers: Peer[], settings: Setup['background']): Fit | undefined {
  if (peers.length < settings.minimumPeers) return;
  peers.sort((a, b) => a.value - b.value);
  const limit = Math.min(
    Math.floor(peers.length * settings.trimFraction),
    Math.floor((peers.length - settings.minimumPeers) / 2),
  );
  let numerator = 0;
  let weight = 0;
  let noiseNumerator = 0;
  for (let j = limit; j < peers.length - limit; j++) {
    const peer = peers[j];
    numerator += peer.value * peer.coverage;
    noiseNumerator += peer.variance * peer.coverage ** 2;
    weight += peer.coverage;
  }
  if (weight === 0) return;
  const average = numerator / weight;
  let spread = 0;
  for (let j = limit; j < peers.length - limit; j++) {
    const peer = peers[j];
    spread += peer.coverage * (peer.value - average) ** 2;
  }
  const count = peers.length - 2 * limit;
  return {
    level: average,
    noise: Math.max(settings.varianceFloor, spread / weight + noiseNumerator / weight ** 2),
    count,
    coverage: weight / count,
  };
}

export interface BackgroundCell {
  index: number;
  fit: Fit | undefined;
  sourceAvailable: boolean;
  sample?: {
    value: number;
    variance: number;
    coverage: number;
    cameras: number;
    reason: number;
  };
  baseReason: number;
  valueReason: number;
  coverage: number;
  peerCount: number;
}

/** 计算单个网格格的背景拟合与残差输出，与逐行全量路径使用同一套运算顺序。 */
export function backgroundCell(source: Field, x: number, y: number, settings: Setup['background']): BackgroundCell {
  const width = source.width;
  const index = y * width + x;
  const peers: Peer[] = [];
  const low = Math.max(0, x - settings.radius);
  const high = Math.min(width - 1, x + settings.radius);
  for (let j = low; j <= high; j++) {
    const peer = y * width + j;
    if (j === x || !source.available[peer]) continue;
    peers.push({
      value: source.values[peer],
      variance: source.variance[peer],
      coverage: source.coverage[peer],
    });
  }
  const fit = fitBackground(peers, settings);
  const sourceAvailable = source.available[index] === 1;
  if (!fit) {
    return {
      index, fit, sourceAvailable,
      baseReason: Reason.Background,
      valueReason: source.reason[index] | Reason.Background,
      coverage: source.coverage[index],
      peerCount: 0,
    };
  }
  if (!sourceAvailable) {
    return {
      index, fit, sourceAvailable,
      baseReason: 0,
      valueReason: source.reason[index],
      coverage: source.coverage[index],
      peerCount: fit.count,
    };
  }
  return {
    index, fit, sourceAvailable,
    sample: {
      value: source.values[index] - fit.level,
      variance: source.variance[index] + fit.noise,
      coverage: Math.min(source.coverage[index], fit.coverage),
      cameras: source.cameras[index],
      reason: source.reason[index],
    },
    baseReason: 0,
    valueReason: source.reason[index],
    coverage: source.coverage[index],
    peerCount: fit.count,
  };
}

export function applyBackgroundCell(base: Field, value: Field, peerCounts: Uint8Array, cell: BackgroundCell): void {
  const { index, fit } = cell;
  if (fit) {
    writeSample(base, index, fit.level, fit.noise, fit.coverage, 0);
    peerCounts[index] = cell.peerCount;
  } else {
    base.available[index] = 0;
    base.values[index] = 0;
    base.variance[index] = 0;
    base.cameras[index] = 0;
    base.coverage[index] = 0;
    base.reason[index] = cell.baseReason;
    peerCounts[index] = 0;
  }
  if (cell.sample) {
    writeSample(value, index, cell.sample.value, cell.sample.variance,
      cell.sample.coverage, cell.sample.cameras, cell.sample.reason);
  } else {
    value.available[index] = 0;
    value.values[index] = 0;
    value.variance[index] = 0;
    value.cameras[index] = 0;
    value.reason[index] = cell.valueReason;
    value.coverage[index] = cell.coverage;
  }
}

export function residual(source: Field, settings: Setup['background']) {
  const value = createField(source.width, source.rows);
  const base = createField(source.width, source.rows);
  const peerCounts = new Uint8Array(source.values.length);
  for (let y = 0; y < source.rows; y++) {
    for (let x = 0; x < source.width; x++) {
      const cell = backgroundCell(source, x, y, settings);
      applyBackgroundCell(base, value, peerCounts, cell);
    }
  }
  return { base, value, peerCounts };
}

/** 只重算给定矩形并集内的背景/残差格，写入从旧结果复制的字段。 */
export function patchResidual(
  source: Field, base: Field, value: Field, peerCounts: Uint8Array,
  settings: Setup['background'], rects: readonly { left: number; top: number; right: number; bottom: number }[],
): void {
  for (const rect of rects) {
    for (let y = rect.top; y < rect.bottom; y++) {
      for (let x = rect.left; x < rect.right; x++) {
        applyBackgroundCell(base, value, peerCounts, backgroundCell(source, x, y, settings));
      }
    }
  }
}
