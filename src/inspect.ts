import {
  bounds, finite, identifier, integer, maxRows, object, sequence, strict, unique, InputError,
} from './contract.js';
import type { Camera, CameraScan, SensorRow, Setup, Strip, TruthMark } from './contract.js';
import { calibrate } from './calibration.js';
import { registerScan } from './projection.js';
import type { RegistrationGeometry } from './projection.js';
import { fuse } from './fusion.js';
import type { Fused } from './fusion.js';
import { residual } from './background.js';
import { response } from './response.js';
import { labelRegions } from './regions.js';
import type { Region } from './regions.js';
import { measure } from './metrics.js';
import type { Metrics } from './metrics.js';
import { point, summarize, Reason } from './field.js';
import type { Field } from './field.js';
import type { CalibratedScan } from './calibration.js';

const largestTick = 1_000_000_000_000;

function readRow(input: unknown, field: string, camera: Camera): SensorRow {
  const data = object(input, field);
  strict(data, field, ['tick', 'counts', 'hidden']);
  const width = camera.columns.length;
  const hidden = unique(
    sequence(data.hidden ?? [], field + '.hidden', 0, width, (v, f) => integer(v, f, 0, width - 1)),
    index => index,
    field + '.hidden',
  ).sort((a, b) => a - b);
  return {
    tick: integer(data.tick, field + '.tick', -largestTick, largestTick),
    counts: sequence(data.counts, field + '.counts', width, width, (v, f) => integer(v, f, 0, 65535)),
    hidden,
  };
}

function readScan(input: unknown, field: string, setup: Setup): CameraScan {
  const data = object(input, field);
  strict(data, field, ['camera', 'exposure', 'rows']);
  const cameraId = identifier(data.camera, field + '.camera');
  const camera = setup.cameras.find(value => value.id === cameraId);
  if (!camera) {
    throw new InputError(field + '.camera', '相机没有标定');
  }
  const rows = unique(
    sequence(data.rows, field + '.rows', 0, maxRows * 2, (v, f) => readRow(v, f, camera)),
    row => row.tick,
    field + '.rows',
  ).sort((a, b) => a.tick - b.tick);
  return {
    camera: cameraId,
    exposure: finite(data.exposure, field + '.exposure', 0.01, 100),
    rows,
  };
}

function readTruth(input: unknown, field: string, setup: Setup, rows: number): TruthMark {
  const data = object(input, field);
  strict(data, field, ['id', 'filter', 'x', 'y', 'minimumOverlap']);
  const filter = identifier(data.filter, field + '.filter');
  if (!setup.filters.some(value => value.name === filter)) {
    throw new InputError(field + '.filter', '没有这一响应类型');
  }
  return {
    id: identifier(data.id, field + '.id'),
    filter,
    x: bounds(data.x, field + '.x', 0, setup.width),
    y: bounds(data.y, field + '.y', 0, rows),
    minimumOverlap: finite(data.minimumOverlap, field + '.minimumOverlap', 0.01, 1),
  };
}

export function setupReference(input: unknown): string {
  return identifier(object(input, 'strip').setup, 'strip.setup');
}

export function readStrip(input: unknown, setup: Setup): Strip {
  const data = object(input, 'strip');
  strict(data, 'strip', ['id', 'setup', 'firstTick', 'rows', 'scans', 'truth']);
  if (data.setup !== setup.id) {
    throw new InputError('strip.setup', '片段与标定不匹配');
  }
  const rows = integer(data.rows, 'strip.rows', 1, setup.maximumRows);
  const firstTick = integer(data.firstTick, 'strip.firstTick', -largestTick, largestTick);
  if (firstTick + rows * setup.stride > largestTick) {
    throw new InputError('strip.rows', '最后一个网格边界超出编码计数范围');
  }
  const scans = unique(
    sequence(data.scans, 'strip.scans', 1, setup.cameras.length, (value, field) => readScan(value, field, setup)),
    scan => scan.camera,
    'strip.scans',
  ).sort((a, b) => a.camera.localeCompare(b.camera, 'en'));
  const truth = unique(
    sequence(data.truth ?? [], 'strip.truth', 0, 256, (value, field) => readTruth(value, field, setup, rows)),
    mark => mark.id,
    'strip.truth',
  ).sort((a, b) => a.id.localeCompare(b.id, 'en'));
  return { id: identifier(data.id, 'strip.id'), setup: setup.id, firstTick, rows, scans, truth };
}

export interface Stage {
  field: Field;
  unit: 'intensity' | 'residual';
  score?: Float64Array;
  peers?: Uint8Array;
}

export interface CameraReportEntry {
  id: string;
  calibration: CalibratedScan['stats'];
  registration: RegistrationGeometry;
}

export interface ResponseEntry {
  name: string;
  direction: Setup['filters'][number]['direction'];
  regions: Region[];
  measurement: Metrics;
}

export interface ReportArtifacts {
  cameraEntries: CameraReportEntry[];
  fusion: Fused;
  difference: { base: Field; value: Field; peerCounts: Uint8Array };
  responseEntries: ResponseEntry[];
  stages: Map<string, Stage>;
}

function seamProfile(
  direct: Field, oblique: Field, consensus: Field,
) {
  const columns = [];
  for (let x = 0; x < consensus.width; x++) {
    let directOnly = 0;
    let obliqueOnly = 0;
    let agreed = 0;
    let disputed = 0;
    let unavailable = 0;
    let changes = 0;
    let mask = 0;
    let activeRun = 0;
    let longestGap = 0;
    for (let y = 0; y < consensus.rows; y++) {
      const i = y * consensus.width + x;
      if (!consensus.available[i]) {
        activeRun++;
        longestGap = Math.max(longestGap, activeRun);
        if (consensus.reason[i] & Reason.Disagreement) disputed++;
        else unavailable++;
        mask = 0;
      } else {
        activeRun = 0;
        if (direct.available[i] && oblique.available[i]) agreed++;
        else if (direct.available[i]) directOnly++;
        else obliqueOnly++;
        if (mask && mask !== consensus.cameras[i]) changes++;
        mask = consensus.cameras[i];
      }
    }
    columns.push({ x, directOnly, obliqueOnly, agreed, disputed, unavailable, changes, longestGap });
  }
  return columns;
}

/** 与 inspect 全量路径共用的报告装配，保证增量修订的报告与独立全量计算序列化一致。 */
export function assembleReport(setup: Setup, strip: Strip, artifacts: ReportArtifacts) {
  const { fusion, difference, responseEntries, stages } = artifacts;
  return {
    setup: setup.id,
    strip: strip.id,
    grid: { width: setup.width, rows: strip.rows, firstTick: strip.firstTick, stride: setup.stride },
    cameraBits: setup.cameras.map((camera, index) => ({ id: camera.id, view: camera.view, bit: 1 << index })),
    cameras: artifacts.cameraEntries,
    opticalAgreement: {
      paired: fusion.paired,
      disputed: fusion.conflicting,
      columns: seamProfile(fusion.views.direct, fusion.views.oblique, fusion.consensus),
    },
    stages: [...stages].map(([name, entry]) => ({ name, ...summarize(entry.field) })),
    responses: responseEntries,
  };
}

export function inspect(setup: Setup, strip: Strip) {
  if (setup.id !== strip.setup) throw new InputError('strip.setup', '片段与标定不匹配');
  const calibrated = setup.cameras.flatMap((camera, index) => {
    const scan = strip.scans.find(item => item.camera === camera.id);
    if (!scan) return [];
    const counts = calibrate(camera, scan);
    const aligned = registerScan(counts, setup, strip, 1 << index);
    return [{ counts, aligned }];
  });
  const fusionResult = fuse(calibrated.map(item => item.aligned), setup, strip);
  const difference = residual(fusionResult.consensus, setup.background);
  const stages = new Map<string, Stage>();
  for (const { aligned } of calibrated) {
    stages.set('camera:' + aligned.id, { field: aligned.field, unit: 'intensity' });
  }
  stages.set('direct', { field: fusionResult.views.direct, unit: 'intensity' });
  stages.set('oblique', { field: fusionResult.views.oblique, unit: 'intensity' });
  stages.set('consensus', { field: fusionResult.consensus, unit: 'intensity' });
  stages.set('background', { field: difference.base, unit: 'intensity', peers: difference.peerCounts });
  stages.set('residual', { field: difference.value, unit: 'residual', peers: difference.peerCounts });
  const responseEntries: ResponseEntry[] = setup.filters.map(filter => {
    const result = response(difference.value, filter);
    stages.set('response:' + filter.name, { field: result.field, unit: 'residual', score: result.standardized });
    const regions = labelRegions(result);
    return {
      name: filter.name,
      direction: filter.direction,
      regions,
      measurement: measure(result, regions, strip.truth),
    };
  });
  const cameraEntries: CameraReportEntry[] = calibrated.map(({ counts, aligned }) => ({
    id: aligned.id,
    calibration: counts.stats,
    registration: aligned.geometry,
  }));
  const report = assembleReport(setup, strip, {
    cameraEntries, fusion: fusionResult, difference, responseEntries, stages,
  });
  return { report, stages };
}

export type Inspection = ReturnType<typeof inspect>;
export type Report = Inspection['report'];

export interface Window {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function readWindow(raw: unknown, shape: { width: number; rows: number }): Window {
  const data = object(raw, 'window');
  strict(data, 'window', ['left', 'top', 'width', 'height']);
  const left = integer(data.left, 'window.left', 0, shape.width - 1);
  const top = integer(data.top, 'window.top', 0, shape.rows - 1);
  const width = integer(data.width, 'window.width', 1, shape.width - left);
  const height = integer(data.height, 'window.height', 1, shape.rows - top);
  if (width * height > 4096) throw new InputError('window', '单次最多查看 4096 个像素');
  return { left, top, width, height };
}

export function tile(result: Inspection, name: string, rawWindow: unknown) {
  const stage = result.stages.get(name);
  if (!stage) throw new InputError('stage', '没有这一计算阶段');
  const { field } = stage;
  const window = readWindow(rawWindow, field);
  const rows = [];
  for (let y = window.top; y < window.top + window.height; y++) {
    const cells = [];
    for (let x = window.left; x < window.left + window.width; x++) {
      const i = y * field.width + x;
      cells.push({
        ...point(field, x, y),
        tick: result.report.grid.firstTick + y * result.report.grid.stride,
        score: field.available[i] ? stage.score?.[i] ?? null : null,
        backgroundPeers: stage.peers?.[i] ?? null,
      });
    }
    rows.push(cells);
  }
  return { stage: name, unit: stage.unit, window, rows };
}
