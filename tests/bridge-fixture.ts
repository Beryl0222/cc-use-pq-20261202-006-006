import type { Setup, Strip, TruthMark } from '../src/contract.js';
import { readSetup } from '../src/setup.js';
import { readStrip } from '../src/strip.js';

/**
 * 合成“桥接线”场景：24×7 网格上，x=10 有上下两段强划痕（y=1..2 与 y=4..5），
 * 中间 y=3 是一条尚未补传的原始线。补传一条弱响应桥线（得分约 4，介于 weak=3
 * 与 strong=6 之间）会把两段连成一个长区域；撤回该线则重新分裂。
 */
export const BRIDGE = {
  setupId: 'Bridge',
  width: 24,
  rows: 7,
  firstTick: 100,
  stride: 10,
  camera: 'Direct',
  bridgeTick: 130,
  bridgeX: 10,
  baseCount: 1100,
  hotCount: 1500,
  weakCount: 1250,
};

export function bridgeSetupInput() {
  return {
    id: BRIDGE.setupId,
    width: BRIDGE.width,
    stride: BRIDGE.stride,
    maximumRows: 16,
    cameras: [{
      id: BRIDGE.camera,
      view: 'direct',
      columns: Array.from({ length: BRIDGE.width }, () => ({
        dark: 100, flat: 2100, variance: 1, enabled: true,
      })),
      xOffset: 0, xPitch: 1, yOffset: 0,
      floor: 10, ceiling: 5100, trust: 1,
    }],
    background: { radius: 3, minimumPeers: 3, varianceFloor: 1e-6, trimFraction: 0.24 },
    fusion: { disagreement: 0.08, maximumWeight: 1e6, minimumCoverage: 0.5 },
    filters: [{
      name: 'Line', direction: 'bright', horizontal: [1], vertical: [1],
      minimumSupport: 0.5, weak: 3, strong: 6, minimumPixels: 2,
    }],
  };
}

export function bridgeSetup(): Setup {
  return readSetup(bridgeSetupInput());
}

export function bridgeRow(y: number, overrides: Record<number, number> = {}) {
  return {
    tick: BRIDGE.firstTick + y * BRIDGE.stride,
    counts: Array.from({ length: BRIDGE.width }, (_, x) => overrides[x] ?? BRIDGE.baseCount),
    hidden: [] as number[],
  };
}

export function bridgeTruth(): TruthMark[] {
  return [
    { id: 'LongSpan', filter: 'Line', x: [10, 11], y: [1, 6], minimumOverlap: 0.4 },
    { id: 'UpperTight', filter: 'Line', x: [10, 11], y: [1, 3], minimumOverlap: 0.8 },
  ];
}

/** 基材料：上下两段强区域，缺少 y=3 的桥接线。 */
export function bridgeBaseInput(id = 'BridgeBase', truth: TruthMark[] = []) {
  return {
    id,
    setup: BRIDGE.setupId,
    firstTick: BRIDGE.firstTick,
    rows: BRIDGE.rows,
    scans: [{
      camera: BRIDGE.camera,
      exposure: 1,
      rows: [
        bridgeRow(0),
        bridgeRow(1, { [BRIDGE.bridgeX]: BRIDGE.hotCount }),
        bridgeRow(2, { [BRIDGE.bridgeX]: BRIDGE.hotCount }),
        bridgeRow(4, { [BRIDGE.bridgeX]: BRIDGE.hotCount }),
        bridgeRow(5, { [BRIDGE.bridgeX]: BRIDGE.hotCount }),
        bridgeRow(6),
      ],
    }],
    truth,
  };
}

/** 补传的弱响应桥线（y=3）。 */
export function bridgeAddRow() {
  return bridgeRow(3, { [BRIDGE.bridgeX]: BRIDGE.weakCount });
}

export function bridgeBaseStrip(setup: Setup = bridgeSetup(), id = 'BridgeBase', truth: TruthMark[] = []): Strip {
  return readStrip(bridgeBaseInput(id, truth), setup);
}

export function addBridgeCorrection(reviewer = 'reviewer-a', note: string | null = '补传漏掉的桥接线') {
  return {
    reviewer,
    ...(note ? { note } : {}),
    ops: [{ kind: 'add' as const, camera: BRIDGE.camera, row: bridgeAddRow() }],
  };
}

export function removeBridgeCorrection(reviewer = 'reviewer-b') {
  return {
    reviewer,
    ops: [{ kind: 'remove' as const, camera: BRIDGE.camera, tick: BRIDGE.bridgeTick }],
  };
}

/** 另一位复核员在同一旧报告上提出的不同更正（替换 y=1 的既有强线读数）。 */
export function alternativeCorrection(reviewer = 'reviewer-c') {
  return {
    reviewer,
    ops: [{
      kind: 'replace' as const,
      camera: BRIDGE.camera,
      row: bridgeRow(1, { [BRIDGE.bridgeX]: BRIDGE.hotCount }),
    }],
  };
}
