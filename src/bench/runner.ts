import { buildPlacementPlan } from "../solver/optimizer.js";
import { PackReconciler } from "../daemon/reconciler.js";
import type { ClusterAdapter } from "../virtax/adapter.js";
import { SimulatedClusterAdapter } from "../virtax/simulator.js";
import { DEFAULT_PACK_CONFIG, type ClusterMetricsSummary, type PackConfig } from "../types.js";

export interface BenchmarkResult {
  timestamp: string;
  mode: "simulator" | "live";
  machinesCount: number;
  workersCount: number;
  before: ClusterMetricsSummary;
  after: ClusterMetricsSummary;
  ramReclaimedBytes: number;
  ramReclaimedPct: number;
  swapReclaimedBytes: number;
  fragmentationReductionPct: number;
  cowRatioBefore: number;
  cowRatioAfter: number;
  pinsApplied: number;
  movesAttempted: number;
  movesSucceeded: number;
  movesFailed: number;
  heldStillP50Ms: number;
  heldStillP95Ms: number;
  totalDurationMs: number;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx]!;
}

export async function runBenchmark(options: {
  adapter?: ClusterAdapter;
  mode?: "simulator" | "live";
  machinesPerPoint?: number;
  config?: Partial<PackConfig>;
} = {}): Promise<BenchmarkResult> {
  const mode = options.mode ?? (options.adapter ? "live" : "simulator");
  const adapter =
    options.adapter ??
    new SimulatedClusterAdapter({
      workerCount: 2,
      workerMemoryGiB: 32,
      workerCpus: 16,
      machinesPerPoint: options.machinesPerPoint ?? 12,
      moveRoundDelayMs: 2,
    });

  const config = { ...DEFAULT_PACK_CONFIG, ...options.config };
  const reconciler = new PackReconciler(adapter, { config, dryRun: false });

  const startMs = Date.now();
  const initialSnap = await adapter.getSnapshot();
  const initialPlan = buildPlacementPlan(initialSnap, config);

  const report = await reconciler.reconcileOnce(false);
  if (mode === "live") {
    await new Promise((r) => setTimeout(r, 5000));
  }
  const finalSnap = await adapter.getSnapshot();
  const finalPlan = buildPlacementPlan(finalSnap, config);
  const totalDurationMs = Date.now() - startMs;

  const before = initialPlan.before;
  const after = finalPlan.before;
  const ramReclaimedBytes = Math.max(0, before.totalMemoryInUseBytes - after.totalMemoryInUseBytes);
  const ramReclaimedPct =
    before.totalMemoryInUseBytes > 0
      ? Number(((ramReclaimedBytes / before.totalMemoryInUseBytes) * 100).toFixed(1))
      : 0;
  const swapReclaimedBytes = Math.max(
    0,
    before.totalMemoryPutAwayBytes - after.totalMemoryPutAwayBytes,
  );
  const fragmentationReductionPct =
    before.totalDuplicatedBaseBytes > 0
      ? Number(
          (
            ((before.totalDuplicatedBaseBytes - after.totalDuplicatedBaseBytes) /
              before.totalDuplicatedBaseBytes) *
            100
          ).toFixed(1),
        )
      : 0;

  if (!options.adapter) {
    await adapter.close();
  }

  return {
    timestamp: new Date().toISOString(),
    mode,
    machinesCount: finalSnap.machines.length,
    workersCount: finalSnap.workers.length,
    before,
    after,
    ramReclaimedBytes,
    ramReclaimedPct,
    swapReclaimedBytes,
    fragmentationReductionPct,
    cowRatioBefore: before.cowSharingRatio,
    cowRatioAfter: after.cowSharingRatio,
    pinsApplied: report.pinsApplied,
    movesAttempted: report.movesAttempted,
    movesSucceeded: report.movesSucceeded,
    movesFailed: report.movesFailed,
    heldStillP50Ms: percentile(report.heldStillSamplesMs, 50),
    heldStillP95Ms: percentile(report.heldStillSamplesMs, 95),
    totalDurationMs,
  };
}

export function formatBenchmarkTable(res: BenchmarkResult): string {
  const gib = (b: number) => `${(b / 1024 ** 3).toFixed(2)} GiB`;
  const lines = [
    `vx-pack benchmark (${res.mode}) — ${res.machinesCount} machines across ${res.workersCount} workers`,
    `---------------------------------------------------------------------`,
    `Physical RAM in use : ${gib(res.before.totalMemoryInUseBytes)} -> ${gib(res.after.totalMemoryInUseBytes)} (reclaimed ${gib(res.ramReclaimedBytes)}, -${res.ramReclaimedPct}%)`,
    `Host swap (PutAway) : ${gib(res.before.totalMemoryPutAwayBytes)} -> ${gib(res.after.totalMemoryPutAwayBytes)} (reclaimed ${gib(res.swapReclaimedBytes)})`,
    `Duplicated CoW Base : ${gib(res.before.totalDuplicatedBaseBytes)} -> ${gib(res.after.totalDuplicatedBaseBytes)} (-${res.fragmentationReductionPct}% fragmentation)`,
    `CoW Sharing Ratio   : ${res.cowRatioBefore.toFixed(2)}x -> ${res.cowRatioAfter.toFixed(2)}x (RSS / Physical)`,
    `Moves / Pins        : ${res.movesSucceeded}/${res.movesAttempted} moves ok (${res.movesFailed} failed) | ${res.pinsApplied} Point pin(s)`,
    `Live-Move Pause     : p50=${res.heldStillP50Ms}ms | p95=${res.heldStillP95Ms}ms | wall=${res.totalDurationMs}ms`,
    `---------------------------------------------------------------------`,
  ];
  return lines.join("\n");
}
