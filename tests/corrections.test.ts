import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { InspectionStore, StaleCorrection } from '../src/store.js';
import { createInspectionServer } from '../src/http.js';
import { readSetup } from '../src/setup.js';
import { readStrip } from '../src/strip.js';
import { inspect } from '../src/inspect.js';
import { buildRevision } from '../src/revise.js';
import { applyCorrectionCandidate, readCorrection } from '../src/correction.js';
import { sample } from './fixtures.js';
import {
  bridgeSetup, bridgeSetupInput, bridgeBaseInput, bridgeBaseStrip, bridgeTruth,
  bridgeRow, bridgeAddRow, addBridgeCorrection, removeBridgeCorrection, alternativeCorrection,
} from './bridge-fixture.js';

test('incremental add of a missing bridge line matches full recompute and states compute/region ranges', () => {
  const setup = bridgeSetup();
  const baseStrip = bridgeBaseStrip(setup);
  const base = inspect(setup, baseStrip);
  const request = addBridgeCorrection();
  const correction = readCorrection(request, setup, baseStrip);
  const corrected = readStrip(applyCorrectionCandidate(baseStrip, correction, 'rev-engine-add'), setup);
  const built = buildRevision({
    setup, baseStrip, baseReport: base.report, baseInspection: base, correctedStrip: corrected, correction,
  });
  const full = inspect(setup, corrected);
  assert.equal(JSON.stringify(built.report), JSON.stringify(full.report), '增量报告必须与全量计算逐项一致');

  assert.deepEqual(built.computationRange.rects, [{ left: 0, top: 3, right: 24, bottom: 4 }]);
  assert.equal(built.computationRange.recomputedCells, 24);
  assert.equal(built.computationRange.gridCells, 168);
  assert.ok(Math.abs(built.computationRange.fraction - 24 / 168) < 1e-12);
  assert.deepEqual(built.computationRange.margins, { backgroundX: 3, kernelX: 0, kernelY: 0 });
  assert.equal(built.computationRange.stages.find(s => s.stage === 'background')!.cells, 24);

  assert.equal(built.correspondence.summary.merge, 1);
  const group = built.correspondence.filters[0].merge[0];
  assert.ok(group);
  assert.deepEqual(group.before.map(r => r.id), ['Line-34', 'Line-106']);
  assert.deepEqual(group.after.map(r => r.id), ['Line-34']);
  const edges = Object.fromEntries(group.edges.map(edge => [edge.before, edge]));
  assert.equal(edges['Line-34'].sharedPixels, 2);
  assert.equal(edges['Line-106'].sharedPixels, 2);
  assert.ok(edges['Line-34'].witnesses.some(w => w.x === 10 && w.y === 2));
  assert.ok(edges['Line-106'].witnesses.some(w => w.x === 10 && w.y === 4));

  // 局部光学只重算 y=3，但区域范围追到合并后长区域的实际连通边界 y=1..6。
  const regionRange = built.regionRange[0];
  assert.equal(regionRange.tracedToBoundary, true);
  assert.deepEqual(regionRange.bounds, { left: 10, top: 1, right: 11, bottom: 6 });
  assert.deepEqual(regionRange.beforeRegionIds.sort(), ['Line-106', 'Line-34']);
  assert.deepEqual(regionRange.afterRegionIds, ['Line-34']);
});

test('withdrawing the weak bridge splits the long region with pixel evidence; re-adding merges again', () => {
  const setup = bridgeSetup();
  const root = bridgeBaseStrip(setup);
  const rootInspection = inspect(setup, root);

  const add = readCorrection(addBridgeCorrection(), setup, root);
  const mergedStrip = readStrip(applyCorrectionCandidate(root, add, 'rev-m'), setup);
  const mergedInspection = inspect(setup, mergedStrip);

  const remove = readCorrection(removeBridgeCorrection(), setup, mergedStrip);
  const splitStrip = readStrip(applyCorrectionCandidate(mergedStrip, remove, 'rev-s'), setup);
  const splitBuilt = buildRevision({
    setup, baseStrip: mergedStrip, baseReport: mergedInspection.report,
    baseInspection: mergedInspection, correctedStrip: splitStrip, correction: remove,
  });
  assert.equal(JSON.stringify(splitBuilt.report), JSON.stringify(inspect(setup, splitStrip).report));
  assert.equal(splitBuilt.correspondence.summary.split, 1);
  const splitGroup = splitBuilt.correspondence.filters[0].split[0];
  assert.ok(splitGroup);
  assert.deepEqual(splitGroup.before.map(r => r.id), ['Line-34']);
  assert.deepEqual(splitGroup.after.map(r => r.id), ['Line-34', 'Line-106']);
  assert.equal(splitGroup.beforeOnlyPixels, 1);
  assert.deepEqual(splitGroup.beforeOnlyWitnesses, [{ x: 10, y: 3 }]);
  assert.deepEqual(splitGroup.after.map(r => [r.pixels, r.strongPixels]), [[2, 2], [2, 2]]);
  const splitEdges = Object.fromEntries(splitGroup.edges.map(e => [e.after, e]));
  assert.equal(splitEdges['Line-34'].sharedPixels, 2);
  assert.equal(splitEdges['Line-106'].sharedPixels, 2);

  // 补回连接：从分裂版再次补桥，重新得到合并区域且与全量一致。
  const splitInspection = inspect(setup, splitStrip);
  const readd = readCorrection(addBridgeCorrection('reviewer-a'), setup, splitStrip);
  const readdStrip = readStrip(applyCorrectionCandidate(splitStrip, readd, 'rev-r'), setup);
  const readdBuilt = buildRevision({
    setup, baseStrip: splitStrip, baseReport: splitInspection.report,
    baseInspection: splitInspection, correctedStrip: readdStrip, correction: readd,
  });
  assert.equal(JSON.stringify(readdBuilt.report), JSON.stringify(inspect(setup, readdStrip).report));
  assert.equal(readdBuilt.correspondence.summary.merge, 1);
  assert.deepEqual(readdBuilt.report.responses[0].regions.map(r => r.id), ['Line-34']);
});

test('withdrawing a support line can remove an entire region while an unrelated region stays unchanged', () => {
  const setup = bridgeSetup();
  const root = bridgeBaseStrip(setup);
  const baseInspection = inspect(setup, root);
  // 下段 Line-106 由 y=4、y=5 两个强格组成（minimumPixels=2）；撤回 y=4 的原始行后，
  // 仅剩 y=5 一个强格，达不到最小像素数，整个旧区域消失；上段 Line-34 不受影响。
  const removeLower = readCorrection(
    { reviewer: 't', ops: [{ kind: 'remove', camera: 'Direct', tick: 140 }] },
    setup, root,
  );
  const corrected = readStrip(applyCorrectionCandidate(root, removeLower, 'rev-remove-lower'), setup);
  const built = buildRevision({
    setup, baseStrip: root, baseReport: baseInspection.report,
    baseInspection: baseInspection, correctedStrip: corrected, correction: removeLower,
  });
  assert.equal(JSON.stringify(built.report), JSON.stringify(inspect(setup, corrected).report));
  assert.deepEqual(built.report.responses[0].regions.map(r => r.id), ['Line-34']);
  const correspondence = built.correspondence.filters[0];
  assert.equal(built.correspondence.summary.removed, 1);
  assert.equal(built.correspondence.summary.unchanged, 1);
  const removedGroup = correspondence.removed[0];
  assert.ok(removedGroup);
  assert.deepEqual(removedGroup.before.map(r => r.id), ['Line-106']);
  assert.equal(removedGroup.after.length, 0);
  assert.equal(removedGroup.beforeOnlyPixels, 2);
  assert.deepEqual(removedGroup.beforeOnlyWitnesses, [{ x: 10, y: 4 }, { x: 10, y: 5 }]);
  const unchangedGroup = correspondence.unchanged[0];
  assert.deepEqual(unchangedGroup.before.map(r => r.id), ['Line-34']);
  assert.deepEqual(unchangedGroup.after.map(r => r.id), ['Line-34']);
  assert.equal(unchangedGroup.edges[0].sharedPixels, 2);
  // 区域范围追到消失区域的完整旧边界；未受影响的上段不纳入区域范围（在 unchanged 桶中单独交付）。
  const range = built.regionRange[0];
  assert.ok(range.beforeRegionIds.includes('Line-106'));
  assert.deepEqual(range.afterRegionIds, []);
  assert.deepEqual(range.bounds, { left: 10, top: 4, right: 11, bottom: 6 });
});

test('impact envelope spans camera offset footprint, background neighborhood and convolution radii', () => {
  const input = bridgeSetupInput();
  input.cameras[0].yOffset = 2;
  input.background.radius = 2;
  input.filters[0].horizontal = [0.25, 0.5, 0.25];
  input.filters[0].vertical = [0.25, 0.5, 0.25];
  const setup = readSetup(input);
  const baseline = Array.from({ length: 24 }, () => 1100);
  const hot = Array.from({ length: 24 }, (_, x) => (x === 10 ? 1500 : 1100));
  const base = readStrip({
    id: 'PropBase', setup: 'Bridge', firstTick: 100, rows: 8,
    scans: [{
      camera: 'Direct', exposure: 1,
      rows: [
        { tick: 100, counts: baseline, hidden: [] },
        { tick: 110, counts: hot, hidden: [] },
        { tick: 120, counts: baseline, hidden: [] },
        { tick: 140, counts: hot, hidden: [] },
        { tick: 150, counts: baseline, hidden: [] },
        { tick: 160, counts: baseline, hidden: [] },
        { tick: 170, counts: baseline, hidden: [] },
      ],
    }],
    truth: [],
  }, setup);
  const baseInspection = inspect(setup, base);

  const addRequest = {
    reviewer: 't',
    ops: [{ kind: 'add' as const, camera: 'Direct', row: { tick: 130, counts: Array.from({ length: 24 }, (_, x) => (x === 10 ? 1250 : 1100)), hidden: [] } }],
  };
  const add = readCorrection(addRequest, setup, base);
  const added = readStrip(applyCorrectionCandidate(base, add, 'rev-prop-add'), setup);
  const addBuilt = buildRevision({
    setup, baseStrip: base, baseReport: baseInspection.report, baseInspection: baseInspection,
    correctedStrip: added, correction: add,
  });
  assert.equal(JSON.stringify(addBuilt.report), JSON.stringify(inspect(setup, added).report));
  // tick130 + yOffset2 的足迹 [132,142) 同时压到网格行 3 与相邻行 4。
  assert.deepEqual(addBuilt.computationRange.changedLines[0].core, { left: 0, top: 3, right: 24, bottom: 5 });
  // 背景横向半径 2（x 已全宽）与垂直核半径 1 继续向外传播到 y=2..5。
  assert.deepEqual(addBuilt.computationRange.bounds, { left: 0, top: 2, right: 24, bottom: 6 });
  assert.equal(addBuilt.computationRange.recomputedCells, 24 * 4);

  const addedInspection = inspect(setup, added);
  const remove = readCorrection({ reviewer: 't', ops: [{ kind: 'remove', camera: 'Direct', tick: 130 }] }, setup, added);
  const removed = readStrip(applyCorrectionCandidate(added, remove, 'rev-prop-remove'), setup);
  const removeBuilt = buildRevision({
    setup, baseStrip: added, baseReport: addedInspection.report, baseInspection: addedInspection,
    correctedStrip: removed, correction: remove,
  });
  assert.equal(JSON.stringify(removeBuilt.report), JSON.stringify(inspect(setup, removed).report));

  const replace = readCorrection({
    reviewer: 't',
    ops: [{ kind: 'replace', camera: 'Direct', row: { tick: 110, counts: Array.from({ length: 24 }, (_, x) => (x === 10 ? 1600 : 1100)), hidden: [] } }],
  }, setup, base);
  const replaced = readStrip(applyCorrectionCandidate(base, replace, 'rev-prop-replace'), setup);
  const replaceBuilt = buildRevision({
    setup, baseStrip: base, baseReport: baseInspection.report, baseInspection: baseInspection,
    correctedStrip: replaced, correction: replace,
  });
  assert.equal(JSON.stringify(replaceBuilt.report), JSON.stringify(inspect(setup, replaced).report));
});

test('dual-camera fixture corrections (off-grid add and scratch-line withdraw) match full recompute', () => {
  const { setup, strip } = sample();
  const baseInspection = inspect(setup, strip);

  const add = readCorrection({
    reviewer: 't',
    ops: [{ kind: 'add', camera: 'Direct', row: { tick: 145, counts: Array(16).fill(1100), hidden: [] } }],
  }, setup, strip);
  const added = readStrip(applyCorrectionCandidate(strip, add, 'rev-fix-add'), setup);
  const addBuilt = buildRevision({
    setup, baseStrip: strip, baseReport: baseInspection.report, baseInspection: baseInspection,
    correctedStrip: added, correction: add,
  });
  assert.equal(JSON.stringify(addBuilt.report), JSON.stringify(inspect(setup, added).report));

  // 撤回 Direct 在 tick120（y=2）携带亮划痕的原始行。
  const remove = readCorrection({ reviewer: 't', ops: [{ kind: 'remove', camera: 'Direct', tick: 120 }] }, setup, strip);
  const removed = readStrip(applyCorrectionCandidate(strip, remove, 'rev-fix-remove'), setup);
  const removeBuilt = buildRevision({
    setup, baseStrip: strip, baseReport: baseInspection.report, baseInspection: baseInspection,
    correctedStrip: removed, correction: remove,
  });
  assert.equal(JSON.stringify(removeBuilt.report), JSON.stringify(inspect(setup, removed).report));
});

test('truth competition at identical coordinates is re-allocated and carried through correspondence', () => {
  const setup = bridgeSetup();
  const root = bridgeBaseStrip(setup, 'BridgeTruth', bridgeTruth());
  const baseInspection = inspect(setup, root);
  const marks = Object.fromEntries(baseInspection.report.responses[0].measurement.marks.map(m => [m.mark, m]));
  // 两条标注竞争同一组区域：增广路径把跨段 LongSpan 让给下段，UpperTight 占住上段。
  assert.equal(marks.LongSpan.region, 'Line-106');
  assert.equal(marks.UpperTight.region, 'Line-34');

  const add = readCorrection(addBridgeCorrection(), setup, root);
  const merged = readStrip(applyCorrectionCandidate(root, add, 'rev-truth-m'), setup);
  const built = buildRevision({
    setup, baseStrip: root, baseReport: baseInspection.report, baseInspection: baseInspection,
    correctedStrip: merged, correction: add,
  });
  assert.equal(JSON.stringify(built.report), JSON.stringify(inspect(setup, merged).report));
  const longChange = built.correspondence.truth.find(item => item.mark === 'LongSpan')!;
  assert.equal(longChange.before?.region, 'Line-106');
  assert.equal(longChange.before?.candidates.length, 2);
  assert.equal(longChange.after?.region, 'Line-34');
  assert.equal(longChange.after?.overlap, 1);
  assert.equal(longChange.after?.candidates.length, 1);
  const upperChange = built.correspondence.truth.find(item => item.mark === 'UpperTight')!;
  assert.equal(upperChange.before?.region, 'Line-34');
  assert.equal(upperChange.after?.status, 'missed');
  assert.equal(built.correspondence.summary.truthReassigned, 2);
});

test('one correction mixing add, remove and replace applies atomically and matches full recompute', () => {
  const store = new InspectionStore(':memory:');
  store.register(bridgeSetupInput());
  store.insert(bridgeBaseInput('BridgeMixed'));
  const mixed = {
    reviewer: 'mixed-reviewer',
    note: '同一次更正里补桥、撤掉无关顶行、替换上段读数',
    ops: [
      { kind: 'add' as const, camera: 'Direct', row: bridgeAddRow() },
      { kind: 'remove' as const, camera: 'Direct', tick: 100 },
      { kind: 'replace' as const, camera: 'Direct', row: bridgeRow(1, { 10: 1600 }) },
    ],
  };
  const packageResult = store.submitCorrection('BridgeMixed', mixed);
  assert.equal(packageResult.created, true);
  assert.equal(packageResult.duplicate, false);
  // 补桥仍把上下两段连成一个区域；替换更强的上段读数不改变拓扑。
  assert.deepEqual(packageResult.report.responses[0].regions.map(r => r.id), ['Line-34']);
  assert.equal(packageResult.correspondence.summary.merge, 1);
  // 该修订的报告与更正后全部材料的独立全量计算指纹一致。
  assert.equal(store.replay(packageResult.revision.id).reportHash, packageResult.revision.reportHash);
  // 目录中只有这一版更正；重复整批提交不生版。
  const retry = store.submitCorrection('BridgeMixed', mixed);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.revision.id, packageResult.revision.id);
  assert.equal(store.listCorrections('BridgeMixed').items.length, 1);
  store.close();
});

test('correction chain is atomic, deduplicated, and uses optimistic head conflict across handles', t => {
  const rootDir = mkdtempSync(join(tmpdir(), 'film-correction-'));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const dbPath = join(rootDir, 'corrections.db');
  const store = new InspectionStore(dbPath);
  const other = new InspectionStore(dbPath);
  store.register(bridgeSetupInput());
  const base = store.insert(bridgeBaseInput());
  assert.equal(base.created, true);

  const add = store.submitCorrection('BridgeBase', addBridgeCorrection());
  assert.equal(add.created, true);
  assert.equal(add.duplicate, false);
  assert.equal(add.report.responses[0].regions.length, 1);
  assert.equal(add.correspondence.summary.merge, 1);
  const mergedId = add.revision.id;
  assert.match(mergedId, /^rev-[0-9a-f]{24}$/);
  assert.equal(store.lineage('BridgeBase').items.length, 1);

  // 同一更正重复提交（同句柄与另一连接句柄）都取回同一修订，不再生版。
  const retry = store.submitCorrection('BridgeBase', addBridgeCorrection());
  assert.equal(retry.duplicate, true);
  assert.equal(retry.created, false);
  assert.equal(retry.revision.id, mergedId);
  assert.equal(retry.revision.reportHash, add.revision.reportHash);
  const retryOther = other.submitCorrection('BridgeBase', addBridgeCorrection('reviewer-a'));
  assert.equal(retryOther.duplicate, true);
  assert.equal(retryOther.revision.id, mergedId);
  assert.equal(store.listCorrections('BridgeBase').items.length, 1);

  // 两名复核员从同一报告提出不同更正：后来者得到 409 语义的 StaleCorrection 与当前版本。
  let stale: unknown;
  try {
    store.submitCorrection('BridgeBase', alternativeCorrection());
  } catch (error) {
    stale = error;
  }
  assert.ok(stale instanceof StaleCorrection);
  const staleError = stale as StaleCorrection;
  assert.equal(staleError.payload.submittedBase, 'BridgeBase');
  assert.equal((staleError.payload.current as { id: string }).id, mergedId);
  assert.equal(
    (staleError.payload.current as { report: { responses: { regions: unknown[] }[] } }).report.responses[0].regions.length,
    1,
  );
  assert.equal(store.listCorrections('BridgeBase').items.length, 1);
  assert.equal(store.lineage('BridgeBase').segment.headRun, mergedId);

  // 一次更正含非法操作时整体回滚：合法撤桥 + 不存在 tick 同批提交，头与目录都不变。
  const mixedBad = {
    reviewer: 'x',
    ops: [removeBridgeCorrection().ops[0], { kind: 'remove', camera: 'Direct', tick: 999 }],
  };
  assert.throws(() => store.submitCorrection(mergedId, mixedBad), /要撤回的原始行不存在/);
  assert.equal(store.lineage('BridgeBase').head.id, mergedId);
  assert.equal(store.listCorrections('BridgeBase').items.length, 1);
  // 对当前头重复补同一 tick 也被输入校验拒绝，不产生版本。
  assert.throws(
    () => store.submitCorrection(mergedId, { reviewer: 'x', ops: [{ kind: 'add', camera: 'Direct', row: bridgeAddRow() }] }),
    /已有同编码计数的原始行/,
  );
  assert.equal(store.listCorrections('BridgeBase').items.length, 1);

  // 复核员基于拿到的当前版本撤回桥线 -> 分裂修订；指纹重放通过。
  const split = store.submitCorrection(mergedId, removeBridgeCorrection());
  assert.equal(split.created, true);
  assert.equal(split.correspondence.summary.split, 1);
  assert.deepEqual(split.report.responses[0].regions.map(r => r.id), ['Line-34', 'Line-106']);
  assert.equal(store.replay(split.revision.id).reportHash, split.revision.reportHash);

  // 已交接的原始报告始终保留，并能按自己的指纹重放。
  assert.equal(store.report('BridgeBase').reportHash, base.reportHash);
  assert.equal(store.replay('BridgeBase').reportHash, base.reportHash);
  assert.equal(store.replay(mergedId).reportHash, add.revision.reportHash);

  // 从分裂版补回连接：载荷与首次补桥相同，但基线不同，因此生成新修订（内容区域与首次合并一致）。
  const readd = store.submitCorrection(split.revision.id, addBridgeCorrection('reviewer-a'));
  assert.equal(readd.created, true);
  assert.notEqual(readd.revision.id, mergedId);
  assert.deepEqual(
    readd.report.responses.map(g => g.regions.map(r => r.id)),
    add.report.responses.map(g => g.regions.map(r => r.id)),
  );
  const readdRetry = store.submitCorrection(split.revision.id, addBridgeCorrection('reviewer-a'));
  assert.equal(readdRetry.duplicate, true);
  assert.equal(readdRetry.revision.id, readd.revision.id);

  // 跨句柄/重启后修订链、更正详情与各版指纹仍然可用。
  other.close();
  store.close();
  const resumed = new InspectionStore(dbPath);
  const lineage = resumed.lineage('BridgeBase');
  assert.equal(lineage.items.length, 3);
  assert.equal(lineage.head.id, readd.revision.id);
  const detail = resumed.correctionDetail(add.correction.id);
  assert.equal(detail.correspondence.summary.merge, 1);
  assert.equal(detail.computationRange.recomputedCells, 24);
  assert.equal(resumed.replay(readd.revision.id).reportHash, readd.revision.reportHash);
  assert.equal(resumed.replay(split.revision.id).reportHash, split.revision.reportHash);
  resumed.close();
});

test('HTTP correction routes return 201/200/409 and expose the range, correspondence and lineage', async t => {
  const db = new InspectionStore(':memory:');
  const server = createInspectionServer(db);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await once(server, 'close');
    db.close();
  });
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const post = (path: string, value: unknown) => fetch(baseUrl + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
  });
  const get = (path: string) => fetch(baseUrl + path);

  assert.equal((await post('/setups', bridgeSetupInput())).status, 201);
  assert.equal((await post('/runs', bridgeBaseInput())).status, 201);

  const created = await post('/runs/BridgeBase/corrections', addBridgeCorrection());
  assert.equal(created.status, 201);
  const pkg = await created.json() as {
    correction: { id: string }; revision: { id: string };
    correspondence: { summary: { merge: number } };
  };
  assert.equal(pkg.correspondence.summary.merge, 1);

  const repeated = await post('/runs/BridgeBase/corrections', addBridgeCorrection());
  assert.equal(repeated.status, 200);
  const dup = await repeated.json() as { duplicate: boolean; revision: { id: string } };
  assert.equal(dup.duplicate, true);
  assert.equal(dup.revision.id, pkg.revision.id);

  const stale = await post('/runs/BridgeBase/corrections', alternativeCorrection());
  assert.equal(stale.status, 409);
  const staleBody = await stale.json() as { code: string; current: { id: string; report: { responses: unknown[] } } };
  assert.equal(staleBody.code, 'stale-correction');
  assert.equal(staleBody.current.id, pkg.revision.id);
  assert.equal(staleBody.current.report.responses.length, 1);

  const invalid = await post('/runs/BridgeBase/corrections', { reviewer: 'x', ops: [] });
  assert.equal(invalid.status, 400);
  const wrongType = await post('/runs/BridgeBase/corrections', { reviewer: 'x', ops: [{ kind: 'nope' }] });
  assert.equal(wrongType.status, 400);

  const list = await (await get('/runs/BridgeBase/corrections')).json() as { items: unknown[]; segment: { headRun: string } };
  assert.equal(list.items.length, 1);
  assert.equal(list.segment.headRun, pkg.revision.id);

  const lineage = await (await get('/runs/BridgeBase/lineage')).json() as { head: { id: string }; items: unknown[] };
  assert.equal(lineage.head.id, pkg.revision.id);
  assert.equal(lineage.items.length, 1);

  const detail = await (await get('/corrections/' + pkg.correction.id)).json() as {
    computationRange: { rects: { top: number }[] };
    correspondence: { summary: { merge: number } };
  };
  assert.equal(detail.computationRange.rects[0].top, 3);
  assert.equal(detail.correspondence.summary.merge, 1);
  assert.equal((await get('/corrections/cor-does-not-exist')).status, 404);

  const replay = await get('/runs/' + pkg.revision.id + '/replay');
  assert.equal(replay.status, 200);
});
