import {
  DEFAULT_PACK_CONFIG,
  type ClusterMetricsSummary,
  type ClusterSnapshot,
  type MachineState,
  type MoveAction,
  type PackConfig,
  type PinAction,
  type PlacementPlan,
  type PointState,
  type WorkerState,
} from "../types.js";

export class CooldownTracker {
  private readonly lastMovedAt = new Map<string, number>();
  private readonly callOffState = new Map<string, { failures: number; untilMs: number }>();

  public recordMoveSuccess(machineId: string, nowMs = Date.now()): void {
    this.lastMovedAt.set(machineId, nowMs);
    this.callOffState.delete(machineId);
  }

  public recordMoveCalledOff(
    machineId: string,
    config: PackConfig,
    nowMs = Date.now(),
  ): number {
    const prev = this.callOffState.get(machineId)?.failures ?? 0;
    const failures = prev + 1;
    const backoff = Math.min(
      config.callOffBackoffMaxMs,
      config.callOffBackoffBaseMs * 2 ** (failures - 1),
    );
    this.callOffState.set(machineId, { failures, untilMs: nowMs + backoff });
    return backoff;
  }

  public isBlocked(
    machineId: string,
    config: PackConfig,
    nowMs = Date.now(),
  ): { blocked: boolean; reason?: string } {
    const callOff = this.callOffState.get(machineId);
    if (callOff && nowMs < callOff.untilMs) {
      const remSec = Math.ceil((callOff.untilMs - nowMs) / 1000);
      return {
        blocked: true,
        reason: `call-off exponential backoff active (${remSec}s remaining, failures=${callOff.failures})`,
      };
    }

    const last = this.lastMovedAt.get(machineId);
    if (last !== undefined && nowMs - last < config.cooldownMs) {
      const remSec = Math.ceil((config.cooldownMs - (nowMs - last)) / 1000);
      return { blocked: true, reason: `cooldown active (${remSec}s remaining)` };
    }

    return { blocked: false };
  }
}

export function resolveMachinePointId(machine: MachineState): string | undefined {
  return (
    machine.pointId ??
    machine.labels["vx-pack.point"] ??
    machine.labels["point"] ??
    undefined
  );
}

interface WorkingWorker {
  state: WorkerState;
  memoryInUseBytes: number;
  memoryGivenBytes: number;
  memoryPutAwayBytes: number;
  machines: MachineState[];
  pointCounts: Map<string, number>;
}

function getOvercommitFactor(overcommit: WorkerState["overcommit"]): number {
  return overcommit === "disabled" ? 1 : overcommit;
}

function isWorkerEligible(worker: WorkerState, arch: MachineState["architecture"]): boolean {
  return (
    worker.health === "alive" &&
    worker.membership === "serving" &&
    worker.placement === "included" &&
    worker.architecture === arch &&
    worker.memoryTotalBytes > 0
  );
}

export function estimatePointBaseBytes(
  pointId: string,
  snapshot: ClusterSnapshot,
  config: PackConfig,
): number {
  const sharedSamples: number[] = [];
  for (const sample of Object.values(snapshot.agentTelemetry)) {
    for (const [mchId, proc] of Object.entries(sample.machines)) {
      const machine = snapshot.machines.find((m) => m.id === mchId);
      if (
        machine &&
        resolveMachinePointId(machine) === pointId &&
        proc.sharedCleanBytes >= 64 * 1024 * 1024
      ) {
        sharedSamples.push(proc.sharedCleanBytes);
      }
    }
  }
  if (sharedSamples.length === 0) {
    // Live virtax-vmm processes can expose vmm_<hex> fallback IDs; attribute them
    // safely when a worker runs machines from only this Point.
    const runningByWorker = new Map<string, Set<string>>();
    for (const m of snapshot.machines) {
      if (m.phase !== "running") continue;
      const pid = resolveMachinePointId(m);
      if (!pid) continue;
      const set = runningByWorker.get(m.on) ?? new Set<string>();
      set.add(pid);
      runningByWorker.set(m.on, set);
    }
    for (const sample of Object.values(snapshot.agentTelemetry)) {
      const workerPoints = runningByWorker.get(sample.workerName);
      if (!workerPoints || workerPoints.size !== 1 || !workerPoints.has(pointId)) continue;
      for (const [mchId, proc] of Object.entries(sample.machines)) {
        if (!mchId.startsWith("mch_") && proc.sharedCleanBytes >= 64 * 1024 * 1024) {
          sharedSamples.push(proc.sharedCleanBytes);
        }
      }
    }
  }
  if (sharedSamples.length > 0) {
    sharedSamples.sort((a, b) => a - b);
    return sharedSamples[Math.floor(sharedSamples.length / 2)]!;
  }

  const point = snapshot.points.find((p) => p.id === pointId);
  if (point) {
    return Math.round(point.memoryBytes * config.defaultPointBaseFraction);
  }

  const anyMachine = snapshot.machines.find((m) => resolveMachinePointId(m) === pointId);
  return anyMachine
    ? Math.round(anyMachine.memoryBytes * config.defaultPointBaseFraction)
    : 256 * 1024 * 1024;
}

function estimatePrivateDirtyBytes(
  machine: MachineState,
  snapshot: ClusterSnapshot,
  config: PackConfig,
): number {
  const sample = snapshot.agentTelemetry[machine.on];
  const proc = sample?.machines[machine.id];
  if (proc && proc.privateDirtyBytes + proc.privateCleanBytes > 0) {
    return proc.privateDirtyBytes + proc.privateCleanBytes;
  }
  return Math.round(machine.memoryBytes * config.defaultPrivateDirtyFraction);
}

export function summarizeCluster(
  workers: WorkingWorker[],
  pointBaseMap: Map<string, number>,
  privateDirtyMap: Map<string, number>,
): ClusterMetricsSummary {
  let totalPhysicalMemoryBytes = 0;
  let totalMemoryInUseBytes = 0;
  let totalMemoryPutAwayBytes = 0;
  let runningMachineCount = 0;
  let totalVirtualRss = 0;

  const pointWorkerSpread = new Map<string, number>();
  const perWorker: ClusterMetricsSummary["perWorker"] = {};

  for (const w of workers) {
    totalPhysicalMemoryBytes += w.state.memoryTotalBytes;
    totalMemoryInUseBytes += w.memoryInUseBytes;
    totalMemoryPutAwayBytes += w.memoryPutAwayBytes;
    runningMachineCount += w.machines.length;

    const pointCountsObj: Record<string, number> = {};
    for (const [pid, count] of w.pointCounts.entries()) {
      if (count <= 0) continue;
      pointCountsObj[pid] = count;
      pointWorkerSpread.set(pid, (pointWorkerSpread.get(pid) ?? 0) + 1);
      const base = pointBaseMap.get(pid) ?? 0;
      totalVirtualRss += base * count;
    }

    for (const m of w.machines) {
      totalVirtualRss += privateDirtyMap.get(m.id) ?? 0;
    }

    perWorker[w.state.name] = {
      memoryInUseBytes: w.memoryInUseBytes,
      memoryTotalBytes: w.state.memoryTotalBytes,
      utilization:
        w.state.memoryTotalBytes > 0 ? w.memoryInUseBytes / w.state.memoryTotalBytes : 0,
      memoryPutAwayBytes: w.memoryPutAwayBytes,
      memoryGivenBytes: w.memoryGivenBytes,
      machineCount: w.machines.length,
      distinctPoints: Object.keys(pointCountsObj).length,
      pointCounts: pointCountsObj,
    };
  }

  let totalDuplicatedBaseBytes = 0;
  let totalUniqueBaseBytes = 0;
  for (const [pid, workerCount] of pointWorkerSpread.entries()) {
    const base = pointBaseMap.get(pid) ?? 0;
    totalUniqueBaseBytes += base;
    if (workerCount > 1) {
      totalDuplicatedBaseBytes += (workerCount - 1) * base;
    }
  }

  const estimatedCowSavingsBytes = Math.max(0, totalVirtualRss - totalMemoryInUseBytes);
  const cowSharingRatio =
    totalMemoryInUseBytes > 0
      ? Number((totalVirtualRss / totalMemoryInUseBytes).toFixed(2))
      : 1;

  const fragmentationScore =
    totalUniqueBaseBytes > 0
      ? Number((totalDuplicatedBaseBytes / totalUniqueBaseBytes).toFixed(3))
      : 0;

  return {
    workerCount: workers.length,
    runningMachineCount,
    totalPhysicalMemoryBytes,
    totalMemoryInUseBytes,
    totalMemoryPutAwayBytes,
    totalDuplicatedBaseBytes,
    fragmentationScore,
    estimatedCowSavingsBytes,
    cowSharingRatio,
    perWorker,
  };
}

function canWorkerAcceptMachine(
  target: WorkingWorker,
  machine: MachineState,
  pointId: string | undefined,
  pointBaseBytes: number,
  privateDirtyBytes: number,
  watermark: number,
): { ok: boolean; deltaInUseBytes: number } {
  if (!isWorkerEligible(target.state, machine.architecture)) {
    return { ok: false, deltaInUseBytes: 0 };
  }

  const overcommitLimit =
    target.state.memoryTotalBytes * getOvercommitFactor(target.state.overcommit);
  if (target.memoryGivenBytes + machine.memoryBytes > overcommitLimit) {
    return { ok: false, deltaInUseBytes: 0 };
  }

  const alreadyHasPoint = pointId ? (target.pointCounts.get(pointId) ?? 0) > 0 : false;
  const deltaInUseBytes = privateDirtyBytes + (alreadyHasPoint || !pointId ? 0 : pointBaseBytes);
  const projectedInUse = target.memoryInUseBytes + deltaInUseBytes;

  if (projectedInUse > target.state.memoryTotalBytes * watermark) {
    return { ok: false, deltaInUseBytes };
  }

  return { ok: true, deltaInUseBytes };
}

function applySimulatedMove(
  from: WorkingWorker,
  to: WorkingWorker,
  machine: MachineState,
  pointId: string | undefined,
  pointBaseBytes: number,
  privateDirtyBytes: number,
): { savedFromBytes: number; addedToBytes: number } {
  from.machines = from.machines.filter((m) => m.id !== machine.id);
  from.memoryGivenBytes = Math.max(0, from.memoryGivenBytes - machine.memoryBytes);

  let savedFromBytes = privateDirtyBytes;
  if (pointId) {
    const prevFromCount = from.pointCounts.get(pointId) ?? 0;
    const nextFromCount = Math.max(0, prevFromCount - 1);
    if (nextFromCount === 0) {
      from.pointCounts.delete(pointId);
      savedFromBytes += pointBaseBytes;
    } else {
      from.pointCounts.set(pointId, nextFromCount);
    }
  }
  from.memoryInUseBytes = Math.max(0, from.memoryInUseBytes - savedFromBytes);
  if (from.memoryPutAwayBytes > 0) {
    from.memoryPutAwayBytes = Math.max(0, from.memoryPutAwayBytes - savedFromBytes);
  }

  const alreadyHasPoint = pointId ? (to.pointCounts.get(pointId) ?? 0) > 0 : false;
  const addedToBytes = privateDirtyBytes + (alreadyHasPoint || !pointId ? 0 : pointBaseBytes);

  to.machines.push({ ...machine, on: to.state.name });
  to.memoryGivenBytes += machine.memoryBytes;
  to.memoryInUseBytes += addedToBytes;
  if (pointId) {
    to.pointCounts.set(pointId, (to.pointCounts.get(pointId) ?? 0) + 1);
  }

  return { savedFromBytes, addedToBytes };
}

/**
 * Pure deterministic CoW-affinity solver:
 * - Stage A: Evacuate workers experiencing swap (`memoryPutAway > 0`) or exceeding `highWatermark`.
 * - Stage B: Consolidate fragmented Point clones onto home workers to eliminate duplicate CoW pages.
 * - Stage C: Recommend `points.pin(pointId, { on })` to align future Virtax placements.
 */
export function buildPlacementPlan(
  snapshot: ClusterSnapshot,
  config: PackConfig = DEFAULT_PACK_CONFIG,
  tracker: CooldownTracker = new CooldownTracker(),
  nowMs = Date.now(),
): PlacementPlan {
  const workingWorkers: WorkingWorker[] = snapshot.workers.map((w) => {
    const hosted = snapshot.machines.filter(
      (m) => m.on === w.name && (m.phase === "running" || m.phase === "paused"),
    );
    const pointCounts = new Map<string, number>();
    for (const m of hosted) {
      const pid = resolveMachinePointId(m);
      if (pid) pointCounts.set(pid, (pointCounts.get(pid) ?? 0) + 1);
    }
    return {
      state: w,
      memoryInUseBytes: w.memoryInUseBytes,
      memoryGivenBytes: w.memoryGivenBytes,
      memoryPutAwayBytes: w.memoryPutAwayBytes,
      machines: hosted,
      pointCounts,
    };
  });

  const workerByName = new Map(workingWorkers.map((w) => [w.state.name, w]));

  const allPointIds = new Set<string>();
  for (const p of snapshot.points) allPointIds.add(p.id);
  for (const m of snapshot.machines) {
    const pid = resolveMachinePointId(m);
    if (pid) allPointIds.add(pid);
  }

  const pointBaseMap = new Map<string, number>();
  for (const pid of allPointIds) {
    pointBaseMap.set(pid, estimatePointBaseBytes(pid, snapshot, config));
  }

  const privateDirtyMap = new Map<string, number>();
  for (const m of snapshot.machines) {
    privateDirtyMap.set(m.id, estimatePrivateDirtyBytes(m, snapshot, config));
  }

  const before = summarizeCluster(workingWorkers, pointBaseMap, privateDirtyMap);

  const skipped: Array<{ machineId: string; reason: string }> = [];
  const moveActions: MoveAction[] = [];
  const movedThisPlan = new Set<string>();

  const isMovable = (m: MachineState): boolean => {
    if (movedThisPlan.has(m.id)) return false;
    if (m.phase !== "running") return false;
    if (m.movingTo || m.arrivingFrom) {
      skipped.push({ machineId: m.id, reason: "already moving or arriving" });
      return false;
    }
    const block = tracker.isBlocked(m.id, config, nowMs);
    if (block.blocked) {
      skipped.push({ machineId: m.id, reason: block.reason! });
      return false;
    }
    return true;
  };

  // --- Stage A: Swap / Pressure Evacuation ---
  const hotWorkers = workingWorkers
    .filter(
      (w) =>
        w.state.health === "alive" &&
        (w.memoryPutAwayBytes > 0 ||
          w.memoryInUseBytes > w.state.memoryTotalBytes * config.highWatermark),
    )
    .sort((a, b) => b.memoryPutAwayBytes - a.memoryPutAwayBytes || b.memoryInUseBytes - a.memoryInUseBytes);

  for (const hot of hotWorkers) {
    let guard = 0;
    while (
      (hot.memoryPutAwayBytes > 0 ||
        hot.memoryInUseBytes > hot.state.memoryTotalBytes * config.highWatermark) &&
      guard++ < 32
    ) {
      let bestChoice:
        | {
            machine: MachineState;
            target: WorkingWorker;
            pointId?: string;
            score: number;
            netSaved: number;
            priv: number;
          }
        | undefined;

      for (const m of hot.machines) {
        if (!isMovable(m)) continue;
        const pid = resolveMachinePointId(m);
        const base = pid ? (pointBaseMap.get(pid) ?? 0) : 0;
        const priv = privateDirtyMap.get(m.id) ?? 0;

        for (const candidate of workingWorkers) {
          if (candidate.state.name === hot.state.name) continue;
          if (
            candidate.memoryPutAwayBytes > 0 ||
            candidate.memoryInUseBytes > candidate.state.memoryTotalBytes * config.highWatermark
          ) {
            continue;
          }

          const check = canWorkerAcceptMachine(
            candidate,
            m,
            pid,
            base,
            priv,
            config.targetWatermark,
          );
          if (!check.ok) continue;

          const fromCount = pid ? (hot.pointCounts.get(pid) ?? 0) : 0;
          const toCount = pid ? (candidate.pointCounts.get(pid) ?? 0) : 0;
          const removesLastOnHot = pid !== undefined && fromCount === 1;
          const targetAlreadyHas = pid !== undefined && toCount > 0;
          const netSaved =
            (removesLastOnHot ? base : 0) - (!targetAlreadyHas && pid ? base : 0);

          // Higher score: matches Point on target + cleans last copy on hot + low utilization
          const util = candidate.memoryInUseBytes / candidate.state.memoryTotalBytes;
          const score =
            (targetAlreadyHas ? 1000 : 0) +
            (removesLastOnHot ? 500 : 0) +
            netSaved / (1024 * 1024) -
            util * 100;

          if (!bestChoice || score > bestChoice.score) {
            bestChoice = { machine: m, target: candidate, pointId: pid, score, netSaved, priv };
          }
        }
      }

      if (!bestChoice) break;
      const base = bestChoice.pointId ? (pointBaseMap.get(bestChoice.pointId) ?? 0) : 0;
      applySimulatedMove(
        hot,
        bestChoice.target,
        bestChoice.machine,
        bestChoice.pointId,
        base,
        bestChoice.priv,
      );
      movedThisPlan.add(bestChoice.machine.id);
      moveActions.push({
        machineId: bestChoice.machine.id,
        pointId: bestChoice.pointId,
        fromWorker: hot.state.name,
        toWorker: bestChoice.target.state.name,
        stage: "pressure-eviction",
        estimatedSavedBytes: Math.max(0, bestChoice.netSaved),
        estimatedPrivateDirtyBytes: bestChoice.priv,
        heldStillAtMostMs: config.heldStillAtMostMs,
        reason: `evacuate pressured worker ${hot.state.name} (swap/high-watermark) to ${bestChoice.target.state.name}`,
      });
    }
  }

  // --- Stage B: CoW-Affinity Consolidation ---
  // Sort Points by largest shared base footprint first (highest CoW savings per consolidated worker)
  const sortedPoints = Array.from(allPointIds).sort(
    (a, b) => (pointBaseMap.get(b) ?? 0) - (pointBaseMap.get(a) ?? 0),
  );

  for (const pid of sortedPoints) {
    const base = pointBaseMap.get(pid) ?? 0;
    if (base < config.minSavingsBytes) continue;

    // Identify workers hosting clones of this Point
    const hostWorkers = workingWorkers
      .filter((w) => (w.pointCounts.get(pid) ?? 0) > 0)
      .sort((a, b) => {
        const countDiff = (b.pointCounts.get(pid) ?? 0) - (a.pointCounts.get(pid) ?? 0);
        if (countDiff !== 0) return countDiff;
        const point = snapshot.points.find((p) => p.id === pid);
        const aPinned = point?.pinnedOn.includes(a.state.name) ? 1 : 0;
        const bPinned = point?.pinnedOn.includes(b.state.name) ? 1 : 0;
        if (bPinned !== aPinned) return bPinned - aPinned;
        return a.memoryInUseBytes / a.state.memoryTotalBytes - b.memoryInUseBytes / b.state.memoryTotalBytes;
      });

    if (hostWorkers.length <= 1) continue;

    // Evaluate all ordered pairs (source -> target) so if the primary majority worker
    // lacks memoryGiven/headroom, we still consolidate onto a cooler worker that can fit all clones.
    const tryConsolidatePair = (
      source: WorkingWorker,
      target: WorkingWorker,
    ): {
      planned: Array<{ machine: MachineState; target: WorkingWorker; priv: number }>;
      score: number;
    } | null => {
      const allOnSource = source.machines.filter((m) => resolveMachinePointId(m) === pid);
      const sourceClones = allOnSource.filter((m) => isMovable(m));
      if (allOnSource.length === 0 || sourceClones.length < allOnSource.length) return null;

      const tempTarget: WorkingWorker = {
        ...target,
        machines: [...target.machines],
        pointCounts: new Map(target.pointCounts),
      };
      const tempSource: WorkingWorker = {
        ...source,
        machines: [...source.machines],
        pointCounts: new Map(source.pointCounts),
      };

      const planned: Array<{ machine: MachineState; target: WorkingWorker; priv: number }> = [];
      for (const clone of sourceClones) {
        const priv = privateDirtyMap.get(clone.id) ?? 0;
        const check = canWorkerAcceptMachine(
          tempTarget,
          clone,
          pid,
          base,
          priv,
          config.targetWatermark,
        );
        if (!check.ok) return null;
        applySimulatedMove(tempSource, tempTarget, clone, pid, base, priv);
        planned.push({ machine: clone, target, priv });
      }

      // Prefer moving fewer VMs, keeping pinned workers, and balancing cluster utilization
      const isPinnedTarget = snapshot.points.find((p) => p.id === pid)?.pinnedOn.includes(target.state.name)
        ? 1
        : 0;
      const utilPenalty = (tempTarget.memoryInUseBytes / tempTarget.state.memoryTotalBytes) * 50;
      const score = 1000 - planned.length * 10 + isPinnedTarget * 5 - utilPenalty;
      return { planned, score };
    };

    // Repeatedly consolidate minority workers while >1 worker hosts `pid`
    const activeHosts = [...hostWorkers];
    while (activeHosts.length > 1) {
      let bestMoveSet: {
        source: WorkingWorker;
        planned: Array<{ machine: MachineState; target: WorkingWorker; priv: number }>;
        score: number;
      } | null = null;

      for (let s = 0; s < activeHosts.length; s++) {
        for (let t = 0; t < activeHosts.length; t++) {
          if (s === t) continue;
          const candidate = tryConsolidatePair(activeHosts[s]!, activeHosts[t]!);
          if (candidate && (!bestMoveSet || candidate.score > bestMoveSet.score)) {
            bestMoveSet = { source: activeHosts[s]!, ...candidate };
          }
        }
      }

      if (!bestMoveSet) break;

      for (let i = 0; i < bestMoveSet.planned.length; i++) {
        const item = bestMoveSet.planned[i]!;
        const isLastOffSource = i === bestMoveSet.planned.length - 1;
        applySimulatedMove(bestMoveSet.source, item.target, item.machine, pid, base, item.priv);
        movedThisPlan.add(item.machine.id);
        moveActions.push({
          machineId: item.machine.id,
          pointId: pid,
          fromWorker: bestMoveSet.source.state.name,
          toWorker: item.target.state.name,
          stage: "cow-consolidation",
          estimatedSavedBytes: isLastOffSource ? base : 0,
          estimatedPrivateDirtyBytes: item.priv,
          heldStillAtMostMs: config.heldStillAtMostMs,
          reason: `consolidate Point ${pid} onto ${item.target.state.name} to reclaim ${Math.round(base / (1024 * 1024))} MiB duplicate CoW base`,
        });
      }

      const rmIdx = activeHosts.indexOf(bestMoveSet.source);
      if (rmIdx >= 0) activeHosts.splice(rmIdx, 1);
    }
  }

  // --- Stage C: Selective Point Pinning ---
  const pinActions: PinAction[] = [];
  for (const point of snapshot.points) {
    if (!point.ready) continue;
    const hosts = workingWorkers
      .filter((w) => (w.pointCounts.get(point.id) ?? 0) > 0)
      .map((w) => w.state.name)
      .sort();

    if (hosts.length === 0) continue;
    const currentPinned = [...point.pinnedOn].sort();
    const matches =
      currentPinned.length === hosts.length &&
      currentPinned.every((v, idx) => v === hosts[idx]);

    if (!matches) {
      pinActions.push({
        pointId: point.id,
        onWorkers: hosts,
        reason: `pin ready Point ${point.id} selectively on home worker(s) [${hosts.join(", ")}]`,
      });
    }
  }

  // Unused helper suppression guard
  void workerByName;

  const projectedAfter = summarizeCluster(workingWorkers, pointBaseMap, privateDirtyMap);
  const estimatedRamSavedBytes = Math.max(
    0,
    before.totalMemoryInUseBytes - projectedAfter.totalMemoryInUseBytes,
  );
  const estimatedSwapReclaimedBytes = Math.max(
    0,
    before.totalMemoryPutAwayBytes - projectedAfter.totalMemoryPutAwayBytes,
  );
  const estimatedFragmentationReductionPct =
    before.totalDuplicatedBaseBytes > 0
      ? Number(
          (
            ((before.totalDuplicatedBaseBytes - projectedAfter.totalDuplicatedBaseBytes) /
              before.totalDuplicatedBaseBytes) *
            100
          ).toFixed(1),
        )
      : 0;

  return {
    timestamp: new Date(nowMs).toISOString(),
    before,
    projectedAfter,
    estimatedRamSavedBytes,
    estimatedSwapReclaimedBytes,
    estimatedFragmentationReductionPct,
    pinActions,
    moveActions,
    skipped,
  };
}

export type { PointState };
