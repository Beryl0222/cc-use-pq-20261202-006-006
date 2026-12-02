import type { Setup, View, Strip } from './contract.js';
import { createField, Reason, writeSample, cloneField } from './field.js';
import type { Field, ViewField } from './field.js';
import type { Registered } from './projection.js';

export interface Fused {
  views: Record<View, ViewField>;
  consensus: Field;
  conflicting: number;
  paired: number;
}

export function cloneViewField(field: ViewField): ViewField {
  const copy = cloneField(field) as ViewField;
  copy.view = field.view;
  copy.paired = field.paired.slice();
  return copy;
}

interface ViewCell {
  blocked: boolean;
  reason: number;
  coverage: number;
  value?: number;
  variance?: number;
  cameraMask?: number;
  paired: number;
}

export function computeViewCell(registered: Registered[], setup: Setup, i: number): ViewCell {
  let coverage = 0;
  let weight = 0;
  let weighted = 0;
  let variance = 0;
  let reasons = 0;
  let cameraMask = 0;
  let contributing = 0;
  for (const sensor of registered) {
    const data = sensor.field;
    reasons |= data.reason[i];
    if (!data.available[i]) continue;
    const rawWeight = sensor.trust * data.coverage[i] / data.variance[i];
    const w = Math.min(setup.fusion.maximumWeight, rawWeight);
    weight += w;
    weighted += w * data.values[i];
    variance += w * w * data.variance[i];
    coverage = Math.max(coverage, data.coverage[i]);
    cameraMask |= data.cameras[i];
    contributing++;
  }
  if (coverage + 1e-12 < setup.fusion.minimumCoverage || weight === 0) {
    return {
      blocked: true,
      reason: reasons | (weight > 0 ? Reason.Coverage : Reason.Gap),
      coverage,
      paired: 0,
    };
  }
  return {
    blocked: false,
    reason: reasons,
    coverage,
    value: weighted / weight,
    variance: variance / (weight * weight),
    cameraMask,
    paired: Number(contributing >= 2),
  };
}

function applyViewCell(output: ViewField, paired: Uint8Array, registered: Registered[], setup: Setup, i: number) {
  const cell = computeViewCell(registered, setup, i);
  if (cell.blocked) {
    output.available[i] = 0;
    output.values[i] = 0;
    output.variance[i] = 0;
    output.cameras[i] = 0;
    output.reason[i] = cell.reason;
    output.coverage[i] = cell.coverage;
    paired[i] = 0;
    return;
  }
  writeSample(output, i, cell.value!, cell.variance!, cell.coverage, cell.cameraMask!, cell.reason);
  paired[i] = cell.paired;
}

function fuseView(registered: Registered[], setup: Setup, strip: Strip, view: View): ViewField {
  const output = createField(setup.width, strip.rows) as ViewField;
  output.view = view;
  output.paired = new Uint8Array(output.values.length);
  for (let i = 0; i < output.values.length; i++) {
    applyViewCell(output, output.paired, registered, setup, i);
  }
  return output;
}

/** 在从旧视图复制的字段上只重算矩形并集内的融合格。 */
export function patchViewField(
  output: ViewField, registered: Registered[], setup: Setup,
  rects: readonly { left: number; top: number; right: number; bottom: number }[],
): void {
  for (const rect of rects) {
    for (let y = rect.top; y < rect.bottom; y++) {
      for (let x = rect.left; x < rect.right; x++) {
        applyViewCell(output, output.paired, registered, setup, y * output.width + x);
      }
    }
  }
}

export type ConsensusCell =
  | { kind: 'dispute'; reason: number; coverage: number; cameras: number }
  | { kind: 'paired'; value: number; variance: number; coverage: number; cameras: number; reason: number }
  | { kind: 'take'; value: number; variance: number; coverage: number; cameras: number; reason: number }
  | { kind: 'empty'; reason: number; coverage: number };

export function computeConsensusCell(direct: Field, oblique: Field, setup: Setup, i: number): ConsensusCell {
  const first = direct.available[i] === 1;
  const second = oblique.available[i] === 1;
  const reason = direct.reason[i] | oblique.reason[i];
  if (first && second) {
    const delta = direct.values[i] - oblique.values[i];
    if (Math.abs(delta) > setup.fusion.disagreement) {
      return {
        kind: 'dispute',
        reason: reason | Reason.Disagreement,
        coverage: Math.max(direct.coverage[i], oblique.coverage[i]),
        cameras: direct.cameras[i] | oblique.cameras[i],
      };
    }
    return {
      kind: 'paired',
      value: 0.5 * (direct.values[i] + oblique.values[i]),
      variance: 0.25 * (direct.variance[i] + oblique.variance[i]),
      coverage: Math.min(direct.coverage[i], oblique.coverage[i]),
      cameras: direct.cameras[i] | oblique.cameras[i],
      reason,
    };
  }
  if (first || second) {
    const source = first ? direct : oblique;
    return {
      kind: 'take',
      value: source.values[i],
      variance: source.variance[i],
      coverage: source.coverage[i],
      cameras: source.cameras[i],
      reason,
    };
  }
  return { kind: 'empty', reason, coverage: Math.max(direct.coverage[i], oblique.coverage[i]) };
}

function applyConsensusCell(output: Field, direct: Field, oblique: Field, setup: Setup, i: number) {
  const cell = computeConsensusCell(direct, oblique, setup, i);
  switch (cell.kind) {
    case 'dispute':
      // 冲突格不参与计算，但仍保留两路相机来源位（与全量路径一致，供证据与瓦片展示）。
      output.available[i] = 0;
      output.values[i] = 0;
      output.variance[i] = 0;
      output.cameras[i] = cell.cameras;
      output.reason[i] = cell.reason;
      output.coverage[i] = cell.coverage;
      break;
    case 'empty':
      output.available[i] = 0;
      output.values[i] = 0;
      output.variance[i] = 0;
      output.cameras[i] = 0;
      output.reason[i] = cell.reason;
      output.coverage[i] = cell.coverage;
      break;
    default:
      writeSample(output, i, cell.value, cell.variance, cell.coverage, cell.cameras, cell.reason);
  }
}

export function fuse(registered: Registered[], setup: Setup, strip: Strip): Fused {
  const direct = fuseView(registered.filter(sensor => sensor.view === 'direct'), setup, strip, 'direct');
  const oblique = fuseView(registered.filter(sensor => sensor.view === 'oblique'), setup, strip, 'oblique');
  const consensus = createField(setup.width, strip.rows);
  let conflicting = 0;
  let paired = 0;
  for (let i = 0; i < consensus.values.length; i++) {
    const cell = computeConsensusCell(direct, oblique, setup, i);
    if (cell.kind === 'dispute') conflicting++;
    else if (cell.kind === 'paired') paired++;
    applyConsensusCell(consensus, direct, oblique, setup, i);
  }
  return { views: { direct, oblique }, consensus, conflicting, paired };
}

/** 在从旧共识复制的字段上只重算矩形并集内的格，并返回全网格一致的冲突/配对计数。 */
export function patchConsensus(
  consensus: Field, direct: Field, oblique: Field, setup: Setup,
  rects: readonly { left: number; top: number; right: number; bottom: number }[],
): { conflicting: number; paired: number } {
  for (const rect of rects) {
    for (let y = rect.top; y < rect.bottom; y++) {
      for (let x = rect.left; x < rect.right; x++) {
        applyConsensusCell(consensus, direct, oblique, setup, y * consensus.width + x);
      }
    }
  }
  let conflicting = 0;
  let paired = 0;
  for (let i = 0; i < consensus.values.length; i++) {
    if (direct.available[i] === 1 && oblique.available[i] === 1) {
      if (consensus.reason[i] & Reason.Disagreement) conflicting++;
      else paired++;
    }
  }
  return { conflicting, paired };
}
