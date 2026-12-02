import type { NormalizedCorrection } from './correction.js';
import type { Setup, Strip } from './contract.js';
import { calibrate } from './calibration.js';
import { cloneField } from './field.js';
import type { Field, ViewField } from './field.js';
import {
  projectionPlans, writeProjection,
} from './projection.js';
import type { Registered } from './projection.js';
import {
  cloneViewField, patchConsensus, patchViewField,
} from './fusion.js';
import { patchResidual } from './background.js';
import { patchResponse } from './response.js';
import { labelRegions } from './regions.js';
import { intersection } from './regions.js';
import type { Region } from './regions.js';
import { measure } from './metrics.js';
import { assembleReport } from './inspect.js';
import type { Inspection, Report, Stage } from './inspect.js';
import { computeComputationRange } from './impact.js';
import type { ComputationRange, RegionRangeItem } from './impact.js';
import { buildCorrespondence } from './correspond.js';
import type { Correspondence } from './correspond.js';
import { mergeRects } from './rects.js';
import type { Rect } from './rects.js';

export interface RevisionBuild {
  report: Report;
  computationRange: ComputationRange;
  regionRange: RegionRangeItem[];
  correspondence: Correspondence;
}

export interface BuildRevisionArgs {
  setup: Setup;
  baseStrip: Strip;
  baseReport: Report;
  baseInspection: Inspection;
  correctedStrip: Strip;
  correction: NormalizedCorrection;
}

/**
 * 更正的正常路径：只在传播闭包矩形内重算光学算子，
 * 但响应区域始终在完整网格上做四连通标注与真值分配，
 * 因此分裂/合并/远端强种子消失都会被追到实际连通边界。
 * 产出的 Report 与对更正后全部材料独立执行 inspect 的结果逐项一致。
 */
export function buildRevision(args: BuildRevisionArgs): RevisionBuild {
  const { setup, baseStrip, baseReport, baseInspection, correctedStrip, correction } = args;
  const computationRange = computeComputationRange(setup, baseStrip, correction.ops);
  const coreRects = computationRange.stages.find(stage => stage.stage === 'projection')!.rects;

  // 1) 仅对被更正触及的相机重标定（原始解码）并在克隆投影场上局部重投影。
  const touchedCameras = new Set(correction.ops.map(op => op.camera));
  const patchedCameraFields = new Map<string, Field>();
  const cameraEntries = setup.cameras.map(camera => {
    const bit = 1 << setup.cameras.indexOf(camera);
    const baseStage = baseInspection.stages.get('camera:' + camera.id);
    const baseEntry = baseReport.cameras.find(item => item.id === camera.id);
    if (!touchedCameras.has(camera.id) || !baseStage) {
      return baseEntry ?? {
        id: camera.id,
        calibration: { input: 0, usable: 0, disabled: 0, hidden: 0, clippedLow: 0, clippedHigh: 0 },
        registration: { maximumHorizontalLoad: 0, maximumVerticalLoad: 0 },
      };
    }
    const scan = correctedStrip.scans.find(item => item.camera === camera.id);
    if (!scan) throw new Error('更正后的材料缺少相机扫描 ' + camera.id);
    const counts = calibrate(camera, scan);
    const plans = projectionPlans(counts, setup, correctedStrip);
    const field = cloneField(baseStage.field);
    const cameraCore = mergeRects(
      computationRange.changedLines
        .filter(line => line.camera === camera.id)
        .map(line => line.core),
    );
    writeProjection(field, counts, plans.xPlan, plans.yPlan, bit, cameraCore);
    patchedCameraFields.set(camera.id, field);
    return { id: camera.id, calibration: counts.stats, registration: plans.geometry };
  }).filter(entry => correctedStrip.scans.some(scan => scan.camera === entry.id));

  // 2) 构造全部相机的 Registered 视图（触及者用补丁场，其余复用旧重放场）。
  const registered: Registered[] = setup.cameras
    .filter(camera => correctedStrip.scans.some(scan => scan.camera === camera.id))
    .map(camera => {
      const field = patchedCameraFields.get(camera.id) ??
        baseInspection.stages.get('camera:' + camera.id)!.field;
      const geometry = baseReport.cameras.find(item => item.id === camera.id)!.registration;
      return { id: camera.id, view: camera.view, trust: camera.trust, field, geometry };
    });

  // 3) 局部融合：视图场与共识场只刷新核心矩形。
  const baseDirect = baseInspection.stages.get('direct')!.field as ViewField;
  const baseOblique = baseInspection.stages.get('oblique')!.field as ViewField;
  const patchedDirect = cloneViewField(baseDirect);
  const patchedOblique = cloneViewField(baseOblique);
  patchViewField(patchedDirect, registered.filter(sensor => sensor.view === 'direct'), setup, coreRects);
  patchViewField(patchedOblique, registered.filter(sensor => sensor.view === 'oblique'), setup, coreRects);
  const patchedConsensus = cloneField(baseInspection.stages.get('consensus')!.field);
  const counters = patchConsensus(patchedConsensus, patchedDirect, patchedOblique, setup, coreRects);
  const fusionArtifact = {
    views: { direct: patchedDirect, oblique: patchedOblique },
    consensus: patchedConsensus,
    conflicting: counters.conflicting,
    paired: counters.paired,
  };

  // 4) 局部背景估计与残差（横向 radius 传播矩形）。
  const backgroundRects = computationRange.stages.find(stage => stage.stage === 'background')!.rects;
  const patchedBase = cloneField(baseInspection.stages.get('background')!.field);
  const patchedValue = cloneField(baseInspection.stages.get('residual')!.field);
  const patchedPeers = (baseInspection.stages.get('residual')!.peers ??
    baseInspection.stages.get('background')!.peers)!.slice();
  patchResidual(patchedConsensus, patchedBase, patchedValue, patchedPeers, setup.background, backgroundRects);
  const differenceArtifact = { base: patchedBase, value: patchedValue, peerCounts: patchedPeers };

  // 5) 每个响应类型在核传播矩形内局部卷积，随后在完整网格上标注区域与真值分配。
  const stages = new Map<string, Stage>();
  for (const entry of cameraEntries) {
    stages.set('camera:' + entry.id, {
      field: patchedCameraFields.get(entry.id) ?? baseInspection.stages.get('camera:' + entry.id)!.field,
      unit: 'intensity',
    });
  }
  stages.set('direct', { field: patchedDirect, unit: 'intensity' });
  stages.set('oblique', { field: patchedOblique, unit: 'intensity' });
  stages.set('consensus', { field: patchedConsensus, unit: 'intensity' });
  stages.set('background', { field: patchedBase, unit: 'intensity', peers: patchedPeers });
  stages.set('residual', { field: patchedValue, unit: 'residual', peers: patchedPeers });

  const responseEntries = setup.filters.map(filter => {
    const responseRects = computationRange.stages.find(stage => stage.stage === 'response:' + filter.name)!.rects;
    const baseStage = baseInspection.stages.get('response:' + filter.name)!;
    const patchedResponse = patchResponse(
      { field: baseStage.field, standardized: baseStage.score!, filter },
      patchedValue, filter, responseRects,
    );
    stages.set('response:' + filter.name, {
      field: patchedResponse.field, unit: 'residual', score: patchedResponse.standardized,
    });
    const regions = labelRegions(patchedResponse);
    const measurement = measure(patchedResponse, regions, correctedStrip.truth);
    return { name: filter.name, direction: filter.direction, regions, measurement };
  });

  const report = assembleReport(setup, correctedStrip, {
    cameraEntries,
    fusion: fusionArtifact,
    difference: differenceArtifact,
    responseEntries,
    stages,
  });

  // 6) 像素证据对应关系与真值竞争更新。
  const correspondence = buildCorrespondence(baseReport, report, correctedStrip.truth);

  // 7) 区域范围：凡与计算包络有像素交叠的区域，都取其连通标注的完整边界。
  const regionRange: RegionRangeItem[] = setup.filters.map(filter => {
    const envelope = computationRange.rects;
    const beforeGroup = baseReport.responses.find(item => item.name === filter.name);
    const afterGroup = report.responses.find(item => item.name === filter.name)!;
    const affectedBefore = new Set<string>();
    const affectedAfter = new Set<string>();
    const boundsRects: Rect[] = [];
    const collect = (regions: Region[], side: Set<string>) => {
      for (const region of regions) {
        const touches = envelope.some(rect =>
          intersection(region, { x: [rect.left, rect.right], y: [rect.top, rect.bottom] }) > 0);
        const inChangedGroup = correspondence.filters
          .find(item => item.filter === filter.name)?.groups
          .some(group => group.kind !== 'unchanged' &&
            [...group.before, ...group.after].some(ref => ref.id === region.id));
        if (touches || inChangedGroup) {
          side.add(region.id);
          boundsRects.push({
            left: region.bounds.x[0], top: region.bounds.y[0],
            right: region.bounds.x[1], bottom: region.bounds.y[1],
          });
        }
      }
    };
    collect(beforeGroup?.regions ?? [], affectedBefore);
    collect(afterGroup.regions, affectedAfter);
    const rects = mergeRects(boundsRects);
    return {
      filter: filter.name,
      rects,
      bounds: rects.length ? {
        left: Math.min(...rects.map(r => r.left)),
        top: Math.min(...rects.map(r => r.top)),
        right: Math.max(...rects.map(r => r.right)),
        bottom: Math.max(...rects.map(r => r.bottom)),
      } : null,
      beforeRegionIds: [...affectedBefore],
      afterRegionIds: [...affectedAfter],
      tracedToBoundary: true,
    };
  });

  return { report, computationRange, regionRange, correspondence };
}
