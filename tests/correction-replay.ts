/**
 * 项目内合成回放（npm run corrections）：
 * 1. 重复提交同一更正 -> 不生成新版本，取回同一修订；
 * 2. 两名复核员从同一报告提出不同更正 -> 只有一个成为下一版，另一个收到 409 与当前版本；
 * 3. 撤回横跨两个区域的弱连接桥线 -> 长区域分裂，携带像素证据；
 * 4. 基于当前分裂版补回连接 -> 两个区域重新合并。
 * 每个修订都调用 /replay 由更正后全部材料独立重算并核对报告指纹。
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { InspectionStore } from '../src/store.js';
import { createInspectionServer } from '../src/http.js';
import {
  bridgeSetupInput, bridgeBaseInput,
  addBridgeCorrection, removeBridgeCorrection, alternativeCorrection,
} from './bridge-fixture.js';

const db = new InspectionStore(':memory:');
const server = createInspectionServer(db);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;

function post(path: string, value: unknown) {
  return fetch(baseUrl + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(value),
  });
}
function get(path: string) {
  return fetch(baseUrl + path);
}
async function json<T>(response: Response): Promise<T> {
  assert.ok(response.ok || response.status === 409, 'HTTP 失败，状态 ' + response.status);
  return response.json() as Promise<T>;
}

interface Package {
  created: boolean;
  duplicate: boolean;
  correction: { id: string; reviewer: string };
  revision: { id: string; parent: string; reportHash: string };
  report: { responses: { name: string; regions: { id: string; pixels: number }[] }[] };
  computationRange: { rects: { left: number; top: number; right: number; bottom: number }[]; recomputedCells: number; gridCells: number };
  correspondence: {
    summary: Record<string, number>;
    filters: { split: unknown[]; merge: unknown[] }[];
  };
}

const log = (line: string) => console.log('  ' + line);

try {
  assert.equal((await post('/setups', bridgeSetupInput())).status, 201);
  assert.equal((await post('/runs', bridgeBaseInput('BridgeBase'))).status, 201);
  const baseReport = await (await get('/runs/BridgeBase')).json() as { reportHash: string };
  log('原始报告 BridgeBase 已封存，指纹 ' + baseReport.reportHash.slice(0, 16) + '…，含两个独立强区域');

  // 节拍一：补传漏掉的桥线，生成合并修订。
  const addResponse = await post('/runs/BridgeBase/corrections', addBridgeCorrection('reviewer-a'));
  assert.equal(addResponse.status, 201);
  const merged = await json<Package>(addResponse);
  assert.equal(merged.created, true);
  assert.equal(merged.report.responses[0].regions.length, 1);
  assert.equal(merged.report.responses[0].regions[0].pixels, 5);
  assert.equal(merged.correspondence.summary.merge, 1);
  log('① 补桥成功：两个区域合并为 ' + merged.report.responses[0].regions[0].id +
    '（5 格）；局部计算 ' + merged.computationRange.recomputedCells + '/' + merged.computationRange.gridCells + ' 格，' +
    '计算范围 ' + JSON.stringify(merged.computationRange.rects));

  // 节拍二：完全相同的更正重复提交 -> 200 duplicate，同一修订。
  const repeatResponse = await post('/runs/BridgeBase/corrections', addBridgeCorrection('reviewer-a'));
  assert.equal(repeatResponse.status, 200);
  const repeated = await json<Package>(repeatResponse);
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.revision.id, merged.revision.id);
  log('② 重复提交同一更正：返回既有修订 ' + merged.revision.id + '，未生成新版本');

  // 节拍三：另一名复核员从同一原始报告提出不同更正 -> 409 + 当前版本。
  const staleResponse = await post('/runs/BridgeBase/corrections', alternativeCorrection('reviewer-c'));
  assert.equal(staleResponse.status, 409);
  const stale = await staleResponse.json() as {
    code: string; current: { id: string; report: Package['report'] };
  };
  assert.equal(stale.code, 'stale-correction');
  assert.equal(stale.current.id, merged.revision.id);
  assert.equal(stale.current.report.responses[0].regions.length, 1);
  log('③ 竞争更正过时：409 stale-correction，复核员-c 拿到当前版本 ' + stale.current.id + ' 后可继续');

  // 节拍四：复核员-b 基于当前合并版撤回桥线 -> 分裂，像素证据指向被撤的 (10,3)。
  const removeResponse = await post('/runs/' + merged.revision.id + '/corrections', removeBridgeCorrection('reviewer-b'));
  assert.equal(removeResponse.status, 201);
  const split = await json<Package & {
    correspondence: {
      filters: {
        split: {
          before: { id: string }[]; after: { id: string }[];
          beforeOnlyWitnesses: { x: number; y: number }[];
        }[];
      }[];
    };
  }>(removeResponse);
  assert.equal(split.correspondence.summary.split, 1);
  const splitGroup = split.correspondence.filters[0].split[0];
  assert.deepEqual(splitGroup.before.map(r => r.id), ['Line-34']);
  assert.deepEqual(splitGroup.after.map(r => r.id), ['Line-34', 'Line-106']);
  assert.deepEqual(splitGroup.beforeOnlyWitnesses, [{ x: 10, y: 3 }]);
  assert.deepEqual(split.report.responses[0].regions.map(r => r.id), ['Line-34', 'Line-106']);
  log('④ 撤桥成功：长区域分裂为 Line-34 与 Line-106；断连像素证据 {x:10,y:3}');

  // 节拍五：基于分裂版补回连接（相同载荷、不同基线）-> 新的合并修订。
  const readdResponse = await post('/runs/' + split.revision.id + '/corrections', addBridgeCorrection('reviewer-a'));
  assert.equal(readdResponse.status, 201);
  const readd = await json<Package>(readdResponse);
  assert.equal(readd.created, true);
  assert.notEqual(readd.revision.id, merged.revision.id);
  assert.equal(readd.correspondence.summary.merge, 1);
  assert.deepEqual(readd.report.responses[0].regions.map(r => r.id), ['Line-34']);
  log('⑤ 补回连接：从分裂版生成新修订 ' + readd.revision.id + '，两区域再次合并');

  // 每个修订都由独立全量重放核对指纹；原始报告指纹保持不变。
  for (const runId of ['BridgeBase', merged.revision.id, split.revision.id, readd.revision.id]) {
    const replayResponse = await get('/runs/' + runId + '/replay');
    assert.equal(replayResponse.status, 200, 'replay ' + runId);
    const replay = await replayResponse.json() as { reportHash: string };
    const expected = runId === 'BridgeBase'
      ? baseReport.reportHash
      : [merged, split, readd].find(pkg => pkg.revision.id === runId)!.revision.reportHash;
    assert.equal(replay.reportHash, expected, '指纹重放不一致: ' + runId);
  }
  const lineage = await (await get('/runs/BridgeBase/lineage')).json() as {
    head: { id: string }; items: { id: string }[];
  };
  assert.equal(lineage.head.id, readd.revision.id);
  assert.equal(lineage.items.length, 3);
  log('指纹重放全部通过；片段链保留原始报告与 3 条更正，当前头为 ' + lineage.head.id);

  console.log('\n合成回放全部通过：重复更正、过时更正、删桥分裂、补桥合并均可在项目内复现。');
} finally {
  server.close();
  await once(server, 'close');
  db.close();
}
