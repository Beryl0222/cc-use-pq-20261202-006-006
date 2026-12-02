import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { InputError, identifier, integer } from './contract.js';
import type { Setup, Strip } from './contract.js';
import { compare } from './compare.js';
import { inspect, tile } from './inspect.js';
import type { Report } from './inspect.js';
import { opticalDiagnostics } from './diagnostics.js';
import { regionEvidence } from './evidence.js';
import { readSetup } from './setup.js';
import { readStrip, setupReference } from './strip.js';
import {
  applyCorrectionCandidate, correctionRecordId, readCorrection, revisionRunId,
} from './correction.js';
import type { NormalizedCorrection } from './correction.js';
import { buildRevision } from './revise.js';
import type { Correspondence } from './correspond.js';
import type { ComputationRange, RegionRangeItem } from './impact.js';

export class Conflict extends Error {}
export class Missing extends Error {}
export class IntegrityFailure extends Error {}

/** 提交所基于的报告已不是该片段的当前修订；载荷携带当前版本供复核员接续。 */
export class StaleCorrection extends Conflict {
  constructor(public readonly payload: Record<string, unknown>) {
    super('该报告已有更新的修订，已返回当前版本，请基于当前版本重新提交更正');
    this.name = 'StaleCorrection';
  }
}

const pipeline = 'optical-strip-v1';
const schema = 1;

const digest = (text: string) => createHash('sha256').update(text).digest('hex');

interface SavedSetup {
  id: string;
  payload: string;
  hash: string;
}

interface SavedRun {
  id: string;
  setup_id: string;
  setup_hash: string;
  input: string;
  input_hash: string;
  report: string;
  report_hash: string;
  pipeline: string;
}

interface SavedSegment {
  id: string;
  setup_id: string;
  base_run_id: string;
  head_run_id: string;
}

interface SavedCorrection {
  id: string;
  segment_id: string;
  base_run_id: string;
  run_id: string;
  correction_hash: string;
  reviewer: string;
  payload: string;
  impact: string;
  correspondence: string;
  report_hash: string;
  created_at: string;
}

function requireDigest(text: string, expected: string, field: string) {
  if (digest(text) !== expected) throw new IntegrityFailure(field + ' 的指纹无法核对');
}

function decodeSetup(row: SavedSetup): Setup {
  requireDigest(row.payload, row.hash, '标定');
  const value = JSON.parse(row.payload) as Setup;
  if (value.id !== row.id) throw new IntegrityFailure('标定身份不一致');
  return value;
}

function decodeRun(row: SavedRun): { strip: Strip; report: Report } {
  requireDigest(row.input, row.input_hash, '片段');
  requireDigest(row.report, row.report_hash, '报告');
  if (row.pipeline !== pipeline) throw new IntegrityFailure('没有与记录匹配的算子版本');
  const strip = JSON.parse(row.input) as Strip;
  const report = JSON.parse(row.report) as Report;
  if (strip.setup !== row.setup_id || report.setup !== row.setup_id ||
      strip.id !== row.id || report.strip !== row.id) {
    throw new IntegrityFailure('留存材料身份不一致');
  }
  return { strip, report };
}

function identity(row: SavedRun) {
  return {
    id: row.id,
    setup: row.setup_id,
    setupHash: row.setup_hash,
    inputHash: row.input_hash,
    reportHash: row.report_hash,
    pipeline: row.pipeline,
  };
}

export interface CorrectionPackage {
  created: boolean;
  duplicate: boolean;
  segment: string;
  correction: {
    id: string;
    reviewer: string;
    note: string | null;
    ops: NormalizedCorrection['ops'];
    hash: string;
    createdAt: string;
  };
  revision: ReturnType<typeof identity> & { parent: string };
  report: Report;
  computationRange: ComputationRange;
  regionRange: RegionRangeItem[];
  correspondence: Correspondence;
}

const createSchema = `
  CREATE TABLE IF NOT EXISTS setups (
    id TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    hash TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    setup_id TEXT NOT NULL REFERENCES setups(id),
    setup_hash TEXT NOT NULL,
    input TEXT NOT NULL,
    input_hash TEXT NOT NULL,
    report TEXT NOT NULL,
    report_hash TEXT NOT NULL,
    pipeline TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS runs_setup_id ON runs(setup_id, id);
  CREATE TABLE IF NOT EXISTS segments (
    id TEXT PRIMARY KEY,
    setup_id TEXT NOT NULL REFERENCES setups(id),
    base_run_id TEXT NOT NULL,
    head_run_id TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS corrections (
    id TEXT PRIMARY KEY,
    segment_id TEXT NOT NULL REFERENCES segments(id),
    base_run_id TEXT NOT NULL,
    run_id TEXT NOT NULL UNIQUE,
    correction_hash TEXT NOT NULL,
    reviewer TEXT NOT NULL,
    payload TEXT NOT NULL,
    impact TEXT NOT NULL,
    correspondence TEXT NOT NULL,
    report_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(segment_id, base_run_id, correction_hash)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS corrections_segment ON corrections(segment_id, created_at);
  CREATE INDEX IF NOT EXISTS corrections_run ON corrections(run_id);
`;

export class InspectionStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000');
      this.transaction(() => {
        const current = this.db.prepare('PRAGMA user_version').get()?.user_version;
        if (current !== 0 && current !== schema) {
          throw new IntegrityFailure('无法打开不同版本的报告库');
        }
        this.db.exec(createSchema);
        this.db.exec('PRAGMA user_version = ' + schema);
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private getSetup(input: unknown): SavedSetup {
    const id = identifier(input, 'setup');
    const row = this.db.prepare('SELECT id, payload, hash FROM setups WHERE id = ?').get(id);
    if (!row) throw new Missing('找不到标定 ' + id);
    return row as unknown as SavedSetup;
  }

  register(input: unknown) {
    const setup = readSetup(input);
    const payload = JSON.stringify(setup);
    const hash = digest(payload);
    return this.transaction(() => {
      const result = this.db.prepare('INSERT INTO setups VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
        .run(setup.id, payload, hash);
      const row = this.getSetup(setup.id);
      decodeSetup(row);
      if (row.hash !== hash) throw new Conflict('同一标定标识对应不同内容');
      return { id: setup.id, hash, created: result.changes === 1 };
    });
  }

  setupInfo(id: unknown) {
    const row = this.getSetup(id);
    return { config: decodeSetup(row), hash: row.hash };
  }

  private findRun(id: string): SavedRun | undefined {
    return this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as unknown as SavedRun | undefined;
  }

  private getRun(input: unknown): SavedRun {
    const id = identifier(input, 'strip.id');
    const row = this.findRun(id);
    if (!row) throw new Missing('找不到片段 ' + id);
    return row;
  }

  private validateSetup(row: SavedRun): Setup {
    const setup = this.getSetup(row.setup_id);
    if (setup.hash !== row.setup_hash) throw new IntegrityFailure('报告引用的标定已变更');
    return decodeSetup(setup);
  }

  private existing(row: SavedRun, expectedInputHash: string, expectedSetupHash: string) {
    const { report } = decodeRun(row);
    this.validateSetup(row);
    if (row.input_hash !== expectedInputHash || row.setup_hash !== expectedSetupHash) {
      throw new Conflict('同一片段标识对应不同原始数据或标定');
    }
    return { ...identity(row), report, created: false };
  }

  insert(input: unknown) {
    const setupRow = this.getSetup(setupReference(input));
    const setup = decodeSetup(setupRow);
    const decoded = readStrip(input, setup);
    const payload = JSON.stringify(decoded);
    const hash = digest(payload);
    const initial = this.findRun(decoded.id);
    if (initial) return this.existing(initial, hash, setupRow.hash);
    const result = inspect(setup, decoded).report;
    const report = JSON.stringify(result);
    const reportHash = digest(report);
    return this.transaction(() => {
      const row = this.findRun(decoded.id);
      if (row) return this.existing(row, hash, setupRow.hash);
      const currentSetup = this.getSetup(setup.id);
      decodeSetup(currentSetup);
      if (currentSetup.hash !== setupRow.hash) throw new IntegrityFailure('计算期间标定发生变化');
      this.db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(decoded.id, setup.id, setupRow.hash, payload, hash, report, reportHash, pipeline);
      this.db.prepare('INSERT INTO segments (id, setup_id, base_run_id, head_run_id) VALUES (?, ?, ?, ?)')
        .run(decoded.id, setup.id, decoded.id, decoded.id);
      return { ...identity(this.getRun(decoded.id)), report: result, created: true };
    });
  }

  report(input: unknown) {
    const row = this.getRun(input);
    this.validateSetup(row);
    return { ...identity(row), report: decodeRun(row).report };
  }

  private recheck(input: unknown) {
    const row = this.getRun(input);
    const setup = this.validateSetup(row);
    const { strip } = decodeRun(row);
    const result = inspect(setup, strip);
    requireDigest(JSON.stringify(result.report), row.report_hash, '重放报告');
    return { row, setup, strip, result };
  }

  replay(input: unknown) {
    const { row, result } = this.recheck(input);
    return { ...identity(row), report: result.report };
  }

  window(input: unknown, stage: string, bounds: unknown) {
    const { row, result } = this.recheck(input);
    return { ...identity(row), ...tile(result, stage, bounds) };
  }

  diagnostics(input: unknown, config: unknown) {
    const { row, result } = this.recheck(input);
    return { ...identity(row), ...opticalDiagnostics(result, config) };
  }

  evidence(input: unknown, filter: unknown, region: unknown) {
    const { row, result } = this.recheck(input);
    return { ...identity(row), ...regionEvidence(result, filter, region) };
  }

  review(input: unknown, candidate: unknown, limits: unknown) {
    const { row, setup, strip } = this.recheck(input);
    const proposal = this.getSetup(candidate);
    return { ...identity(row), candidateHash: proposal.hash, ...compare(setup, decodeSetup(proposal), strip, limits) };
  }

  private resolveSegmentId(runId: string): string {
    if (!this.findRun(runId)) throw new Missing('找不到片段报告 ' + runId);
    const direct = this.db.prepare('SELECT id FROM segments WHERE id = ?').get(runId);
    if (direct) return runId;
    const link = this.db.prepare('SELECT segment_id FROM corrections WHERE run_id = ? OR base_run_id = ? LIMIT 1')
      .get(runId, runId) as { segment_id: string } | undefined;
    return link?.segment_id ?? runId;
  }

  private ensureSegment(runId: string, baseRow: SavedRun): string {
    const direct = this.db.prepare('SELECT id FROM segments WHERE id = ?').get(runId);
    if (direct) return runId;
    const link = this.db.prepare('SELECT segment_id FROM corrections WHERE run_id = ? OR base_run_id = ? LIMIT 1')
      .get(runId, runId) as { segment_id: string } | undefined;
    if (link) return link.segment_id;
    this.db.prepare('INSERT INTO segments (id, setup_id, base_run_id, head_run_id) VALUES (?, ?, ?, ?)')
      .run(runId, baseRow.setup_id, runId, runId);
    return runId;
  }

  private correctionPackage(row: SavedCorrection, created: boolean, duplicate: boolean): CorrectionPackage {
    const runRow = this.getRun(row.run_id);
    const { report } = decodeRun(runRow);
    const correction = JSON.parse(row.payload) as NormalizedCorrection;
    const impact = JSON.parse(row.impact) as { computationRange: ComputationRange; regionRange: RegionRangeItem[] };
    const correspondence = JSON.parse(row.correspondence) as Correspondence;
    return {
      created,
      duplicate,
      segment: row.segment_id,
      correction: {
        id: row.id,
        reviewer: row.reviewer,
        note: correction.note,
        ops: correction.ops,
        hash: row.correction_hash,
        createdAt: row.created_at,
      },
      revision: { ...identity(runRow), parent: row.base_run_id },
      report,
      computationRange: impact.computationRange,
      regionRange: impact.regionRange,
      correspondence,
    };
  }

  /**
   * 对某一版已交接报告提交更正。
   * 同一 (片段, 所基于报告, 更正指纹) 的重复提交返回既有修订（duplicate）；
   * 基于旧版提交不同更正时返回 409 与当前版本（StaleCorrection）；
   * 成功则在一个事务内整体写入新材料、新报告、更正记录并推进片段头。
   */
  submitCorrection(runValue: unknown, input: unknown): CorrectionPackage {
    const runId = identifier(runValue, 'run');
    return this.transaction(() => {
      const replayed = this.recheck(runId);
      const baseRow = replayed.row;
      const { setup, strip: baseStrip, result: baseInspection } = replayed;
      const baseReport = baseInspection.report;

      const segmentId = this.ensureSegment(runId, baseRow);
      const segment = this.db.prepare('SELECT * FROM segments WHERE id = ?').get(segmentId) as unknown as SavedSegment | undefined;

      // 先做内容去重：网络重试与重复提交必须取回同一修订，即使片段头已被另一条更正推进。
      const correction = readCorrection(input, setup, baseStrip);
      const duplicateRow = this.db.prepare(
        'SELECT * FROM corrections WHERE segment_id = ? AND base_run_id = ? AND correction_hash = ?',
      ).get(segmentId, runId, correction.hash) as unknown as SavedCorrection | undefined;
      if (duplicateRow) return this.correctionPackage(duplicateRow, false, true);

      // 不是同一更正的并发提交：只有片段当前头能成为下一版，其余拿到当前版本。
      if (!segment || segment.head_run_id !== runId) {
        const headId = segment?.head_run_id ?? segmentId;
        const headRow = this.getRun(headId);
        const head = decodeRun(headRow);
        const latest = this.db.prepare(
          'SELECT id, reviewer, correction_hash, created_at FROM corrections WHERE segment_id = ? ORDER BY rowid DESC LIMIT 1',
        ).get(segmentId) as { id: string; reviewer: string; correction_hash: string; created_at: string } | undefined;
        throw new StaleCorrection({
          segment: segmentId,
          submittedBase: runId,
          current: { ...identity(headRow), report: head.report },
          latestCorrection: latest ?? null,
        });
      }

      const revId = revisionRunId(segmentId, runId, correction.hash);
      const corrId = correctionRecordId(segmentId, runId, correction.hash);
      const candidate = applyCorrectionCandidate(baseStrip, correction, revId);
      const correctedStrip = readStrip(candidate, setup);
      const built = buildRevision({
        setup, baseStrip, baseReport, baseInspection, correctedStrip, correction,
      });

      const inputPayload = JSON.stringify(correctedStrip);
      const inputHash = digest(inputPayload);
      const reportPayload = JSON.stringify(built.report);
      const reportHash = digest(reportPayload);
      const payload = JSON.stringify(correction);
      const impactPayload = JSON.stringify({
        computationRange: built.computationRange,
        regionRange: built.regionRange,
      });
      const correspondencePayload = JSON.stringify(built.correspondence);

      if (this.findRun(revId)) throw new Conflict('修订标识冲突，请重试更正');
      this.db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(revId, setup.id, baseRow.setup_hash, inputPayload, inputHash, reportPayload, reportHash, pipeline);
      this.db.prepare(`
        INSERT INTO corrections
          (id, segment_id, base_run_id, run_id, correction_hash, reviewer, payload, impact, correspondence, report_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(corrId, segmentId, runId, revId, correction.hash, correction.reviewer,
        payload, impactPayload, correspondencePayload, reportHash);
      this.db.prepare('UPDATE segments SET head_run_id = ? WHERE id = ?').run(revId, segmentId);

      const row = this.db.prepare('SELECT * FROM corrections WHERE id = ?').get(corrId) as unknown as SavedCorrection;
      return this.correctionPackage(row, true, false);
    });
  }

  listCorrections(runValue: unknown) {
    const runId = identifier(runValue, 'run');
    const segmentId = this.resolveSegmentId(runId);
    const segmentRow = this.db.prepare('SELECT * FROM segments WHERE id = ?').get(segmentId) as unknown as SavedSegment | undefined;
    const rows = this.db.prepare(
      'SELECT * FROM corrections WHERE segment_id = ? ORDER BY rowid ASC',
    ).all(segmentId) as unknown as SavedCorrection[];
    return {
      segment: {
        id: segmentId,
        baseRun: segmentRow?.base_run_id ?? segmentId,
        headRun: segmentRow?.head_run_id ?? segmentId,
      },
      items: rows.map(row => {
        const correction = JSON.parse(row.payload) as NormalizedCorrection;
        const impact = JSON.parse(row.impact) as { computationRange: ComputationRange };
        return {
          id: row.id,
          runId: row.run_id,
          baseRunId: row.base_run_id,
          reviewer: row.reviewer,
          correctionHash: row.correction_hash,
          reportHash: row.report_hash,
          createdAt: row.created_at,
          ops: correction.ops.map(op => ({
            kind: op.kind,
            camera: op.camera,
            tick: op.kind === 'remove' ? op.tick : op.row.tick,
          })),
          computationRange: impact.computationRange
            ? { rects: impact.computationRange.rects, fraction: impact.computationRange.fraction, recomputedCells: impact.computationRange.recomputedCells }
            : null,
        };
      }),
    };
  }

  correctionDetail(correctionValue: unknown): CorrectionPackage {
    const id = identifier(correctionValue, 'correction.id');
    const row = this.db.prepare('SELECT * FROM corrections WHERE id = ?').get(id) as unknown as SavedCorrection | undefined;
    if (!row) throw new Missing('找不到更正记录 ' + id);
    return this.correctionPackage(row, false, false);
  }

  lineage(runValue: unknown) {
    const listing = this.listCorrections(runValue);
    return {
      ...listing,
      base: identity(this.getRun(listing.segment.baseRun)),
      head: identity(this.getRun(listing.segment.headRun)),
    };
  }

  list(setupValue: unknown, cursorValue: unknown, limitValue: unknown) {
    const setup = this.getSetup(setupValue);
    decodeSetup(setup);
    const cursor = cursorValue === undefined ? '' : identifier(cursorValue, 'cursor');
    const limit = integer(limitValue, 'limit', 1, 100);
    const rows = this.db.prepare(`
      SELECT id, setup_id, setup_hash, input_hash, report_hash, pipeline FROM runs
      WHERE setup_id = ? AND id > ? ORDER BY id LIMIT ?
    `).all(setup.id, cursor, limit + 1) as unknown as SavedRun[];
    const visible = rows.slice(0, limit);
    for (const row of visible) {
      if (row.setup_hash !== setup.hash) throw new IntegrityFailure('目录存在未对应的标定');
    }
    return { items: visible.map(identity), next: rows.length > limit ? visible.at(-1)!.id : null };
  }

  close() {
    this.db.close();
  }
}

export function portNumber(value: string) {
  if (!/^\d+$/.test(value)) throw new InputError('PORT', '端口格式错误');
  return integer(Number(value), 'PORT', 0, 65535);
}
