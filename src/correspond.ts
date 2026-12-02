import type { TruthMark } from './contract.js';
import type { Report } from './inspect.js';
import { intersection } from './regions.js';
import type { Region } from './regions.js';

const witnessLimit = 16;

export interface WitnessCell {
  x: number;
  y: number;
}

export interface RegionRef {
  id: string;
  bounds: Region['bounds'];
  pixels: number;
  strongPixels: number;
  peak: Region['peak'];
}

export interface EvidenceEdge {
  before: string;
  after: string;
  sharedPixels: number;
  beforePixels: number;
  afterPixels: number;
  /** 交并比（按区域像素集合）。 */
  overlap: number;
  /** 旧区域像素中有多少落在该新区域内。 */
  beforeCoverage: number;
  afterCoverage: number;
  witnesses: WitnessCell[];
}

export type GroupKind = 'unchanged' | 'resized' | 'split' | 'merge' | 'complex' | 'removed' | 'added';

export interface CorrespondenceGroup {
  id: string;
  filter: string;
  kind: GroupKind;
  before: RegionRef[];
  after: RegionRef[];
  edges: EvidenceEdge[];
  sharedPixels: number;
  /** 旧区域中未被任何新区域覆盖的格数（分裂时即断掉的桥/分支证据）。 */
  beforeOnlyPixels: number;
  /** 新区域中没有任何旧区域对应的格数（补线长出的部分）。 */
  afterOnlyPixels: number;
  beforeOnlyWitnesses: WitnessCell[];
  afterOnlyWitnesses: WitnessCell[];
}

export interface TruthCandidate {
  region: string;
  sharedPixels: number;
  overlap: number;
}

export interface TruthSide {
  status: 'matched' | 'missed' | 'unobservable';
  region: string | null;
  overlap: number | null;
  candidates: TruthCandidate[];
}

export interface TruthChange {
  mark: string;
  filter: string;
  minimumOverlap: number;
  before: TruthSide | null;
  after: TruthSide | null;
  reassigned: boolean;
}

export interface FilterCorrespondence {
  filter: string;
  groups: CorrespondenceGroup[];
  split: CorrespondenceGroup[];
  merge: CorrespondenceGroup[];
  unchanged: CorrespondenceGroup[];
  removed: CorrespondenceGroup[];
  added: CorrespondenceGroup[];
  resized: CorrespondenceGroup[];
  complex: CorrespondenceGroup[];
}

export interface Correspondence {
  filters: FilterCorrespondence[];
  truth: TruthChange[];
  summary: {
    split: number;
    merge: number;
    unchanged: number;
    resized: number;
    removed: number;
    added: number;
    complex: number;
    truthReassigned: number;
  };
}

function ref(region: Region): RegionRef {
  return {
    id: region.id,
    bounds: region.bounds,
    pixels: region.pixels,
    strongPixels: region.strongPixels,
    peak: region.peak,
  };
}

function candidateOverlaps(mark: TruthMark, regions: Region[]): TruthCandidate[] {
  const size = (mark.x[1] - mark.x[0]) * (mark.y[1] - mark.y[0]);
  const candidates: TruthCandidate[] = [];
  regions.forEach((region, index) => {
    const sharedPixels = intersection(region, mark);
    if (sharedPixels === 0) return;
    const overlap = sharedPixels / (size + region.pixels - sharedPixels);
    candidates.push({ region: region.id, sharedPixels, overlap: Number(overlap.toFixed(12)) });
    void index;
  });
  candidates.sort((a, b) => b.overlap - a.overlap || b.sharedPixels - a.sharedPixels || a.region.localeCompare(b.region));
  return candidates.slice(0, 8);
}

interface EdgeAccum {
  shared: number;
  witnesses: WitnessCell[];
}

function correspondFilter(beforeRegions: Region[], afterRegions: Region[], width: number, rows: number, filter: string) {
  const owner = new Int32Array(width * rows).fill(-1);
  afterRegions.forEach((region, index) => {
    for (const span of region.spans) {
      owner.fill(index, span.row * width + span.start, span.row * width + span.end);
    }
  });

  const edgeMap = new Map<string, EdgeAccum>();
  const edgeKey = (b: number, a: number) => b + ':' + a;
  const beforeOnly: { count: number; witnesses: WitnessCell[] }[] = beforeRegions.map(() => ({ count: 0, witnesses: [] }));

  beforeRegions.forEach((region, b) => {
    for (const span of region.spans) {
      for (let x = span.start; x < span.end; x++) {
        const y = span.row;
        const a = owner[y * width + x];
        if (a < 0) {
          beforeOnly[b].count++;
          if (beforeOnly[b].witnesses.length < witnessLimit) beforeOnly[b].witnesses.push({ x, y });
          continue;
        }
        const key = edgeKey(b, a);
        let accum = edgeMap.get(key);
        if (!accum) {
          accum = { shared: 0, witnesses: [] };
          edgeMap.set(key, accum);
        }
        accum.shared++;
        if (accum.witnesses.length < witnessLimit) accum.witnesses.push({ x, y });
      }
    }
  });

  const afterOnlyByRegion: { count: number; witnesses: WitnessCell[] }[] = afterRegions.map(() => ({ count: 0, witnesses: [] }));
  const beforeOwner = new Int32Array(width * rows).fill(-1);
  beforeRegions.forEach((region, b) => {
    for (const span of region.spans) {
      beforeOwner.fill(b, span.row * width + span.start, span.row * width + span.end);
    }
  });
  afterRegions.forEach((region, a) => {
    for (const span of region.spans) {
      for (let x = span.start; x < span.end; x++) {
        if (beforeOwner[span.row * width + x] < 0) {
          afterOnlyByRegion[a].count++;
          if (afterOnlyByRegion[a].witnesses.length < witnessLimit) {
            afterOnlyByRegion[a].witnesses.push({ x, y: span.row });
          }
        }
      }
    }
  });

  const B = beforeRegions.length;
  const A = afterRegions.length;
  const parent = Array.from({ length: B + A }, (_, i) => i);
  const find = (node: number): number => {
    let root = node;
    while (parent[root] !== root) root = parent[root];
    while (parent[node] !== node) {
      const next = parent[node];
      parent[node] = root;
      node = next;
    }
    return root;
  };
  const union = (x: number, y: number) => {
    const rx = find(x);
    const ry = find(y);
    if (rx !== ry) parent[ry] = rx;
  };
  for (const key of edgeMap.keys()) {
    const [b, a] = key.split(':').map(Number);
    union(b, B + a);
  }

  const groupNodes = new Map<number, { before: number[]; after: number[] }>();
  for (let b = 0; b < B; b++) {
    const root = find(b);
    const group = groupNodes.get(root) ?? { before: [], after: [] };
    group.before.push(b);
    groupNodes.set(root, group);
  }
  for (let a = 0; a < A; a++) {
    const root = find(B + a);
    const group = groupNodes.get(root) ?? { before: [], after: [] };
    group.after.push(a);
    groupNodes.set(root, group);
  }

  const groups: CorrespondenceGroup[] = [];
  let groupSerial = 0;
  for (const { before: bs, after: as } of groupNodes.values()) {
    const edges: EvidenceEdge[] = [];
    let sharedPixels = 0;
    let beforeOnlyPixels = 0;
    let afterOnlyPixels = 0;
    const beforeOnlyWitnesses: WitnessCell[] = [];
    const afterOnlyWitnesses: WitnessCell[] = [];
    for (const b of bs) {
      beforeOnlyPixels += beforeOnly[b].count;
      for (const witness of beforeOnly[b].witnesses) {
        if (beforeOnlyWitnesses.length < witnessLimit) beforeOnlyWitnesses.push(witness);
      }
    }
    for (const a of as) {
      afterOnlyPixels += afterOnlyByRegion[a].count;
      for (const witness of afterOnlyByRegion[a].witnesses) {
        if (afterOnlyWitnesses.length < witnessLimit) afterOnlyWitnesses.push(witness);
      }
    }
    for (const b of bs) {
      for (const a of as) {
        const accum = edgeMap.get(b + ':' + a);
        if (!accum) continue;
        const oldRegion = beforeRegions[b];
        const newRegion = afterRegions[a];
        const unionPixels = oldRegion.pixels + newRegion.pixels - accum.shared;
        edges.push({
          before: oldRegion.id,
          after: newRegion.id,
          sharedPixels: accum.shared,
          beforePixels: oldRegion.pixels,
          afterPixels: newRegion.pixels,
          overlap: accum.shared / unionPixels,
          beforeCoverage: accum.shared / oldRegion.pixels,
          afterCoverage: accum.shared / newRegion.pixels,
          witnesses: accum.witnesses,
        });
        sharedPixels += accum.shared;
      }
    }
    let kind: GroupKind;
    if (bs.length === 0) kind = 'added';
    else if (as.length === 0) kind = 'removed';
    else if (bs.length === 1 && as.length === 1) {
      const edge = edges[0];
      const exact = edge && edge.sharedPixels === beforeRegions[bs[0]].pixels &&
        edge.sharedPixels === afterRegions[as[0]].pixels;
      kind = exact ? 'unchanged' : 'resized';
    } else if (bs.length === 1) kind = 'split';
    else if (as.length === 1) kind = 'merge';
    else kind = 'complex';
    groups.push({
      id: filter + '-group-' + (++groupSerial),
      filter,
      kind,
      before: bs.map(b => ref(beforeRegions[b])),
      after: as.map(a => ref(afterRegions[a])),
      edges: edges.sort((x, y) => y.sharedPixels - x.sharedPixels),
      sharedPixels,
      beforeOnlyPixels,
      afterOnlyPixels,
      beforeOnlyWitnesses,
      afterOnlyWitnesses,
    });
  }
  groups.sort((x, y) => x.id.localeCompare(y.id));
  return groups;
}

export function buildCorrespondence(before: Report, after: Report, truth: readonly TruthMark[]): Correspondence {
  const width = before.grid.width;
  const rows = before.grid.rows;
  const filters: FilterCorrespondence[] = before.responses.map(beforeGroup => {
    const afterGroup = after.responses.find(item => item.name === beforeGroup.name);
    const afterRegions = afterGroup?.regions ?? [];
    const groups = correspondFilter(beforeGroup.regions, afterRegions, width, rows, beforeGroup.name);
    const bucket = (kind: GroupKind) => groups.filter(group => group.kind === kind);
    return {
      filter: beforeGroup.name,
      groups,
      split: bucket('split'),
      merge: bucket('merge'),
      unchanged: bucket('unchanged'),
      removed: bucket('removed'),
      added: bucket('added'),
      resized: bucket('resized'),
      complex: bucket('complex'),
    };
  });

  const afterMarks = new Map<string, Report['responses'][number]['measurement']['marks'][number]>();
  for (const group of after.responses) {
    for (const mark of group.measurement.marks) afterMarks.set(mark.mark, mark);
  }
  const beforeMarks = new Map<string, Report['responses'][number]['measurement']['marks'][number]>();
  for (const group of before.responses) {
    for (const mark of group.measurement.marks) beforeMarks.set(mark.mark, mark);
  }
  const regionIndex = new Map<string, { before: Region[]; after: Region[] }>();
  for (const group of before.responses) regionIndex.set(group.name, {
    before: group.regions as Region[],
    after: after.responses.find(item => item.name === group.name)?.regions as Region[] ?? [],
  });

  const truthChanges: TruthChange[] = truth.map(mark => {
    const oldMark = beforeMarks.get(mark.id) ?? null;
    const newMark = afterMarks.get(mark.id) ?? null;
    const regions = regionIndex.get(mark.filter);
    const side = (markResult: typeof oldMark, sideRegions: Region[]): TruthSide | null => {
      if (!markResult) return null;
      return {
        status: markResult.status,
        region: markResult.region,
        overlap: markResult.overlap,
        candidates: candidateOverlaps(mark, sideRegions),
      };
    };
    const beforeSide = side(oldMark, regions?.before ?? []);
    const afterSide = side(newMark, regions?.after ?? []);
    const reassigned = (beforeSide?.region ?? null) !== (afterSide?.region ?? null) ||
      (beforeSide?.status ?? null) !== (afterSide?.status ?? null);
    return { mark: mark.id, filter: mark.filter, minimumOverlap: mark.minimumOverlap, before: beforeSide, after: afterSide, reassigned };
  });

  const summary = {
    split: filters.reduce((n, f) => n + f.split.length, 0),
    merge: filters.reduce((n, f) => n + f.merge.length, 0),
    unchanged: filters.reduce((n, f) => n + f.unchanged.length, 0),
    resized: filters.reduce((n, f) => n + f.resized.length, 0),
    removed: filters.reduce((n, f) => n + f.removed.length, 0),
    added: filters.reduce((n, f) => n + f.added.length, 0),
    complex: filters.reduce((n, f) => n + f.complex.length, 0),
    truthReassigned: truthChanges.filter(change => change.reassigned).length,
  };
  return { filters, truth: truthChanges, summary };
}
