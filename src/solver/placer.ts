import { id as vxId, type Client, type CreateResumed, type EfiResume, type OciResume, type OciMachine, type EfiMachine } from "virtax";
import { resolveMachinePointId } from "./optimizer.js";
import {
  DEFAULT_PACK_CONFIG,
  type Architecture,
  type ClusterSnapshot,
  type PackConfig,
  type WorkerState,
} from "../types.js";

export interface PlacementRequest {
  pointId?: string;
  memoryBytes: number;
  cpus?: number;
  architecture?: Architecture;
  excludeWorkers?: string[];
}

export interface PlacementCandidateScore {
  worker: string;
  eligible: boolean;
  score: number;
  cowHit: boolean;
  pinnedHit: boolean;
  cloneCount: number;
  projectedUtilization: number;
  rejectReason?: string;
}

export interface PlacementDecision {
  worker: string;
  cowHit: boolean;
  pinnedHit: boolean;
  estimatedDeltaBytes: number;
  reason: string;
  candidates: PlacementCandidateScore[];
}

function overcommitFactor(w: WorkerState): number {
  return w.overcommit === "disabled" ? 1 : w.overcommit;
}

function estimateBaseShared(
  pointId: string,
  snapshot: ClusterSnapshot,
  config: PackConfig,
): number {
  const samples: number[] = [];
  for (const sample of Object.values(snapshot.agentTelemetry)) {
    for (const [mchId, proc] of Object.entries(sample.machines)) {
      const m = snapshot.machines.find((x) => x.id === mchId);
      if (m && resolveMachinePointId(m) === pointId && proc.sharedCleanBytes > 0) {
        samples.push(proc.sharedCleanBytes);
      }
    }
  }
  if (samples.length > 0) {
    samples.sort((a, b) => a - b);
    return samples[Math.floor(samples.length / 2)]!;
  }
  const pt = snapshot.points.find((p) => p.id === pointId);
  const mem = pt?.memoryBytes ?? 2 * 1024 ** 3;
  return Math.round(mem * config.defaultPointBaseFraction);
}

/**
 * Proactive CoW-affinity placement chooser for new machines or Point forks.
 * Returns the optimal worker (`on`) or `null` if no worker satisfies hard constraints.
 */
export function choosePlacement(
  snapshot: ClusterSnapshot,
  req: PlacementRequest,
  config: PackConfig = DEFAULT_PACK_CONFIG,
): PlacementDecision | null {
  const arch: Architecture = req.architecture ?? "x86-64";
  const cpus = req.cpus ?? 1;
  const excluded = new Set(req.excludeWorkers ?? []);
  const point = req.pointId
    ? snapshot.points.find((p) => p.id === req.pointId)
    : undefined;

  const baseBytes = req.pointId
    ? estimateBaseShared(req.pointId, snapshot, config)
    : 0;
  const privBytes = Math.round(req.memoryBytes * config.defaultPrivateDirtyFraction);

  const candidates: PlacementCandidateScore[] = [];

  for (const w of snapshot.workers) {
    if (excluded.has(w.name)) {
      candidates.push({
        worker: w.name,
        eligible: false,
        score: -Infinity,
        cowHit: false,
        pinnedHit: false,
        cloneCount: 0,
        projectedUtilization: w.memoryTotalBytes > 0 ? w.memoryInUseBytes / w.memoryTotalBytes : 1,
        rejectReason: "excluded by request",
      });
      continue;
    }

    if (w.health !== "alive" || w.membership !== "serving" || w.placement !== "included") {
      candidates.push({
        worker: w.name,
        eligible: false,
        score: -Infinity,
        cowHit: false,
        pinnedHit: false,
        cloneCount: 0,
        projectedUtilization: w.memoryTotalBytes > 0 ? w.memoryInUseBytes / w.memoryTotalBytes : 1,
        rejectReason: `worker state (${w.health}/${w.membership}/${w.placement})`,
      });
      continue;
    }

    if (w.architecture !== arch) {
      candidates.push({
        worker: w.name,
        eligible: false,
        score: -Infinity,
        cowHit: false,
        pinnedHit: false,
        cloneCount: 0,
        projectedUtilization: w.memoryInUseBytes / Math.max(1, w.memoryTotalBytes),
        rejectReason: `architecture mismatch (has ${w.architecture}, needs ${arch})`,
      });
      continue;
    }

    if (w.cpus > 0 && cpus > w.cpus) {
      candidates.push({
        worker: w.name,
        eligible: false,
        score: -Infinity,
        cowHit: false,
        pinnedHit: false,
        cloneCount: 0,
        projectedUtilization: w.memoryInUseBytes / Math.max(1, w.memoryTotalBytes),
        rejectReason: `insufficient CPUs (${w.cpus} < ${cpus})`,
      });
      continue;
    }

    const overcommitCap = w.memoryTotalBytes * overcommitFactor(w);
    if (w.memoryGivenBytes + req.memoryBytes > overcommitCap) {
      candidates.push({
        worker: w.name,
        eligible: false,
        score: -Infinity,
        cowHit: false,
        pinnedHit: false,
        cloneCount: 0,
        projectedUtilization: w.memoryInUseBytes / Math.max(1, w.memoryTotalBytes),
        rejectReason: "overcommit memoryGiven cap exceeded",
      });
      continue;
    }

    const cloneCount = req.pointId
      ? snapshot.machines.filter(
          (m) =>
            m.on === w.name &&
            (m.phase === "running" || m.phase === "paused") &&
            resolveMachinePointId(m) === req.pointId,
        ).length
      : 0;
    const cowHit = cloneCount > 0;
    const pinnedHit = req.pointId ? (point?.pinnedOn.includes(w.name) ?? false) : false;

    const deltaBytes = privBytes + (!req.pointId || cowHit ? 0 : baseBytes);
    const projectedInUse = w.memoryInUseBytes + deltaBytes;
    const projectedUtil = projectedInUse / Math.max(1, w.memoryTotalBytes);

    if (projectedInUse > w.memoryTotalBytes * config.targetWatermark) {
      candidates.push({
        worker: w.name,
        eligible: false,
        score: -Infinity,
        cowHit,
        pinnedHit,
        cloneCount,
        projectedUtilization: Number(projectedUtil.toFixed(4)),
        rejectReason: `projected utilization ${(projectedUtil * 100).toFixed(1)}% exceeds targetWatermark ${(config.targetWatermark * 100).toFixed(0)}%`,
      });
      continue;
    }

    const swapPenalty = w.memoryPutAwayBytes > 0 ? -2000 : 0;
    const cowBonus = cowHit ? 1000 + Math.min(cloneCount, 20) * 15 : 0;
    const pinnedBonus = pinnedHit ? 250 : 0;
    const utilPenalty = projectedUtil * 100;

    const score = Number((swapPenalty + cowBonus + pinnedBonus - utilPenalty).toFixed(2));
    candidates.push({
      worker: w.name,
      eligible: true,
      score,
      cowHit,
      pinnedHit,
      cloneCount,
      projectedUtilization: Number(projectedUtil.toFixed(4)),
    });
  }

  const eligible = candidates
    .filter((c) => c.eligible)
    .sort((a, b) => b.score - a.score);

  const best = eligible[0];
  if (!best) return null;

  const deltaBytes = privBytes + (!req.pointId || best.cowHit ? 0 : baseBytes);
  const reasonParts: string[] = [];
  if (best.cowHit) {
    reasonParts.push(`CoW warm-page hit (${best.cloneCount} sibling clones on ${best.worker})`);
  } else if (req.pointId) {
    reasonParts.push(`cold Point placement (0 existing siblings, lowest utilization)`);
  } else {
    reasonParts.push(`standalone placement (lowest projected utilization)`);
  }
  if (best.pinnedHit) {
    reasonParts.push("Point locally pinned");
  }

  return {
    worker: best.worker,
    cowHit: best.cowHit,
    pinnedHit: best.pinnedHit,
    estimatedDeltaBytes: deltaBytes,
    reason: reasonParts.join("; "),
    candidates,
  };
}

/**
 * Convenience SDK wrapper: resolves the CoW-optimal worker for a Point resume
 * and calls `client.machine.create` pinned to `on: decision.worker`.
 */
export async function createPackedMachine(
  client: Client,
  snapshot: ClusterSnapshot,
  options: Omit<CreateResumed<OciResume>, "on"> & {
    memoryBytes?: number;
    architecture?: Architecture;
  },
  config: PackConfig = DEFAULT_PACK_CONFIG,
): Promise<{ machine: OciMachine | EfiMachine; decision: PlacementDecision | null }> {
  const pointId = options.from.point;
  const pt = snapshot.points.find((p) => p.id === pointId);
  const memoryBytes = options.memoryBytes ?? pt?.memoryBytes ?? 1024 ** 3;
  const decision = choosePlacement(
    snapshot,
    {
      pointId,
      memoryBytes,
      architecture: options.architecture ?? pt?.architecture ?? "x86-64",
    },
    config,
  );

  const labels = {
    ...(options.labels ?? {}),
    "vx-pack.point": pointId,
  };

  const machine = await client.machine.create({
    ...options,
    labels,
    on: decision?.worker,
  });

  return { machine, decision };
}

export { vxId };
