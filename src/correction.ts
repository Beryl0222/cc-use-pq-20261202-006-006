import { InputError, identifier, object, sequence, strict } from './contract.js';
import type { SensorRow, Setup, Strip } from './contract.js';
import { readSensorRow } from './strip.js';
import { canonicalJson, sha256Hex } from './hash.js';

/**
 * 一次更正由若干行级操作组成，整体应用到某一版报告的原始线扫：
 * - add：补传一条基材料中不存在的原始行（漏掉的线）；
 * - remove：撤回一条已登记的原始行（串卷的线）；
 * - replace：用同 tick 的新读数替换一条既有原始行。
 */
export type CorrectionOp =
  | { kind: 'add'; camera: string; row: SensorRow }
  | { kind: 'remove'; camera: string; tick: number }
  | { kind: 'replace'; camera: string; row: SensorRow };

export interface NormalizedCorrection {
  reviewer: string;
  note: string | null;
  ops: CorrectionOp[];
  hash: string;
}

export interface CorrectionRequestInput {
  reviewer?: unknown;
  note?: unknown;
  ops?: unknown;
}

const maxOps = 64;
const maxReviewerLength = 64;
const maxNoteLength = 500;

function readReviewer(value: unknown): string {
  if (typeof value !== 'string') throw new InputError('correction.reviewer', '应为复核员名称字符串');
  const reviewer = value.trim();
  if (reviewer.length === 0 || reviewer.length > maxReviewerLength) {
    throw new InputError('correction.reviewer', '复核员名称长度应在 1 至 ' + maxReviewerLength + ' 之间');
  }
  if (/[\u0000-\u001f\u007f]/.test(reviewer)) {
    throw new InputError('correction.reviewer', '复核员名称不能包含控制字符');
  }
  return reviewer;
}

function readNote(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new InputError('correction.note', '应为字符串');
  const note = value.trim();
  if (note.length > maxNoteLength) throw new InputError('correction.note', '备注最长 ' + maxNoteLength + ' 字');
  return note.length ? note : null;
}

function readOp(value: unknown, field: string, setup: Setup, baseStrip: Strip): CorrectionOp {
  const data = object(value, field);
  strict(data, field, ['kind', 'camera', 'tick', 'row']);
  const kind = data.kind;
  if (kind !== 'add' && kind !== 'remove' && kind !== 'replace') {
    throw new InputError(field + '.kind', '更正类型应为 add、remove 或 replace');
  }
  const cameraId = identifier(data.camera, field + '.camera');
  const camera = setup.cameras.find(item => item.id === cameraId);
  if (!camera) throw new InputError(field + '.camera', '相机没有标定');
  const scan = baseStrip.scans.find(item => item.camera === cameraId);
  if (!scan) throw new InputError(field + '.camera', '该报告材料没有此相机的原始扫描，不能对其更正');
  const ticks = new Set(scan.rows.map(row => row.tick));
  if (kind === 'remove') {
    const tick = data.tick;
    if (typeof tick !== 'number' || !Number.isSafeInteger(tick) || Math.abs(tick) > 1_000_000_000_000) {
      throw new InputError(field + '.tick', '应为编码计数整数');
    }
    if (data.row !== undefined) throw new InputError(field + '.row', 'remove 操作不接受 row');
    if (!ticks.has(tick)) throw new InputError(field + '.tick', '要撤回的原始行不存在');
    return { kind, camera: cameraId, tick };
  }
  if (data.tick !== undefined) throw new InputError(field + '.tick', kind + ' 操作使用 row.tick 定位');
  const row = readSensorRow(data.row, field + '.row', camera);
  if (kind === 'add') {
    if (ticks.has(row.tick)) throw new InputError(field + '.row.tick', '该相机已有同编码计数的原始行，补传应为 replace');
    return { kind, camera: cameraId, row };
  }
  if (!ticks.has(row.tick)) throw new InputError(field + '.row.tick', '要替换的原始行不存在，新增应为 add');
  return { kind: 'replace', camera: cameraId, row };
}

/** 解析并校验更正请求；同一 (相机,tick) 不允许在一次更正中出现多次。 */
export function readCorrection(input: unknown, setup: Setup, baseStrip: Strip): NormalizedCorrection {
  const data = object(input, 'correction');
  strict(data, 'correction', ['reviewer', 'note', 'ops']);
  const reviewer = readReviewer(data.reviewer);
  const note = readNote(data.note);
  const rawOps = sequence(data.ops, 'correction.ops', 1, maxOps, (value, field) => readOp(value, field, setup, baseStrip));
  const keys = new Set<string>();
  for (const op of rawOps) {
    const tick = op.kind === 'remove' ? op.tick : op.row.tick;
    const key = op.camera + '\u0000' + tick;
    if (keys.has(key)) throw new InputError('correction.ops', '一次更正不能重复操作同一相机的同一原始行');
    keys.add(key);
  }
  const ops = [...rawOps].sort((a, b) => {
    const ta = a.kind === 'remove' ? a.tick : a.row.tick;
    const tb = b.kind === 'remove' ? b.tick : b.row.tick;
    return a.camera.localeCompare(b.camera, 'en') || ta - tb || a.kind.localeCompare(b.kind);
  });
  const hash = sha256Hex(canonicalJson(ops));
  return { reviewer, note, ops, hash };
}

export function opKey(op: CorrectionOp): string {
  const tick = op.kind === 'remove' ? op.tick : op.row.tick;
  return op.camera + ':' + tick;
}

/**
 * 把更正应用到基材料，返回带新片段标识的候选 Strip（尚未经过 readStrip 规范化）。
 * 调用方随后用 readStrip 做完整边界校验；任何失败都不会写入任何版本。
 */
export function applyCorrectionCandidate(base: Strip, correction: NormalizedCorrection, revisionId: string): Strip {
  const removeKeys = new Set<string>();
  const upserts = new Map<string, { camera: string; row: SensorRow; replace: boolean }>();
  for (const op of correction.ops) {
    const tick = op.kind === 'remove' ? op.tick : op.row.tick;
    const key = op.camera + '\u0000' + tick;
    if (op.kind === 'remove') removeKeys.add(key);
    else upserts.set(key, { camera: op.camera, row: op.row, replace: op.kind === 'replace' });
  }
  const scans = base.scans.map(scan => {
    let rows = scan.rows.filter(row => !removeKeys.has(scan.camera + '\u0000' + row.tick));
    for (const [key, change] of upserts) {
      if (!key.startsWith(scan.camera + '\u0000')) continue;
      if (change.replace) {
        rows = rows.map(row => row.tick === change.row.tick ? change.row : row);
      } else if (!rows.some(row => row.tick === change.row.tick)) {
        rows = [...rows, change.row];
      }
    }
    rows = [...rows].sort((a, b) => a.tick - b.tick);
    return { ...scan, rows };
  });
  return { ...base, id: revisionId, scans };
}

export function revisionRunId(segmentId: string, baseRunId: string, correctionHash: string): string {
  return 'rev-' + sha256Hex(segmentId + '\u0000' + baseRunId + '\u0000' + correctionHash).slice(0, 24);
}

export function correctionRecordId(segmentId: string, baseRunId: string, correctionHash: string): string {
  return 'cor-' + sha256Hex(segmentId + '\u0000' + baseRunId + '\u0000' + correctionHash).slice(0, 24);
}
