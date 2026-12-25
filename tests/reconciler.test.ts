import assert from "node:assert/strict";
import { test } from "node:test";
import { runBenchmark } from "../src/bench/runner.js";
import { PackReconciler } from "../src/daemon/reconciler.js";
import { buildPlacementPlan } from "../src/solver/optimizer.js";
import { SimulatedClusterAdapter } from "../src/virtax/simulator.js";
import { DEFAULT_PACK_CONFIG } from "../src/types.js";

test("PackReconciler eliminates fragmentation and host swap across 40 VMs on 2 simulated workers", async () => {
  const adapter = new SimulatedClusterAdapter({
    workerCount: 2,
    workerMemoryGiB: 32,
    workerCpus: 16,
    machinesPerPoint: 12,
    moveRoundDelayMs: 0,
  });

  const reconciler = new PackReconciler(adapter, { dryRun: false });
  const initialSnap = await adapter.getSnapshot();
  const initialPlan = buildPlacementPlan(initialSnap, DEFAULT_PACK_CONFIG);
  assert.ok(initialPlan.before.totalMemoryPutAwayBytes > 0, "expected initial swap pressure");
  assert.ok(initialPlan.before.totalDuplicatedBaseBytes > 0, "expected initial CoW fragmentation");

  const report = await reconciler.reconcileOnce(false);
  assert.ok(report.movesAttempted > 0);
  assert.equal(report.movesFailed, 0);
  assert.equal(report.pinsApplied, 3);

  const afterSnap = await adapter.getSnapshot();
  const afterPlan = buildPlacementPlan(afterSnap, DEFAULT_PACK_CONFIG);
  assert.equal(afterPlan.before.totalDuplicatedBaseBytes, 0);
  assert.equal(afterPlan.before.totalMemoryPutAwayBytes, 0);
  assert.ok(
    afterPlan.before.totalMemoryInUseBytes < initialPlan.before.totalMemoryInUseBytes,
    "expected physical RAM usage to drop after CoW consolidation",
  );

  await reconciler.stop();
});

test("PackReconciler handles machine-called-off gracefully with backoff and continues remaining moves", async () => {
  const adapter = new SimulatedClusterAdapter({
    workerCount: 2,
    workerMemoryGiB: 32,
    machinesPerPoint: 6,
    callOffOnceIds: ["mch_pg17_02"],
    moveRoundDelayMs: 0,
  });

  const reconciler = new PackReconciler(adapter, { dryRun: false });
  const report = await reconciler.reconcileOnce(false);
  assert.ok(report.movesAttempted > 1);
  assert.equal(report.movesFailed, 1);
  assert.ok(report.movesSucceeded >= 1);
  await reconciler.stop();
});

test("runBenchmark produces consistent metrics and positive RAM reclamation", async () => {
  const res = await runBenchmark({ machinesPerPoint: 12 });
  assert.equal(res.mode, "simulator");
  assert.equal(res.workersCount, 2);
  assert.equal(res.machinesCount, 40);
  assert.ok(res.ramReclaimedBytes > 0);
  assert.equal(res.fragmentationReductionPct, 100);
  assert.equal(res.movesFailed, 0);
});
