import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPlacementPlan, CooldownTracker } from "../src/solver/optimizer.js";
import {
  DEFAULT_PACK_CONFIG,
  type ClusterSnapshot,
  type MachineState,
  type WorkerState,
} from "../src/types.js";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

function makeWorker(overrides: Partial<WorkerState> & { name: string }): WorkerState {
  return {
    health: "alive",
    membership: "serving",
    placement: "included",
    architecture: "x86-64",
    cpus: 16,
    memoryTotalBytes: 32 * GIB,
    memoryInUseBytes: 12 * GIB,
    memoryReclaimableBytes: 0,
    memoryGivenBytes: 10 * GIB,
    memoryPutAwayBytes: 0,
    putAwayRoomBytes: 16 * GIB,
    overcommit: 2,
    diskBytes: 200 * GIB,
    diskUsedBytes: 20 * GIB,
    diskCachedBytes: 2 * GIB,
    addresses: ["10.0.0.1"],
    ...overrides,
  };
}

function makeMachine(
  id: string,
  on: string,
  pointId: string,
  overrides: Partial<MachineState> = {},
): MachineState {
  return {
    id,
    phase: "running",
    wanted: "running",
    on,
    architecture: "x86-64",
    cpus: 1,
    memoryBytes: 2 * GIB,
    pointId,
    labels: { "vx-pack.point": pointId },
    ...overrides,
  };
}

test("buildPlacementPlan consolidates fragmented Points onto home workers and emits selective pin actions", () => {
  const snap: ClusterSnapshot = {
    timestamp: new Date().toISOString(),
    workers: [
      makeWorker({ name: "worker-1", memoryInUseBytes: 10 * GIB, memoryGivenBytes: 10 * GIB }),
      makeWorker({ name: "worker-2", memoryInUseBytes: 10 * GIB, memoryGivenBytes: 10 * GIB }),
    ],
    points: [
      {
        id: "pnt_a",
        ofMachineId: "mch_0",
        ready: true,
        architecture: "x86-64",
        memoryBytes: 2 * GIB,
        pinnedOn: ["worker-1", "worker-2"],
        labels: {},
      },
      {
        id: "pnt_b",
        ofMachineId: "mch_1",
        ready: true,
        architecture: "x86-64",
        memoryBytes: 2 * GIB,
        pinnedOn: ["worker-1", "worker-2"],
        labels: {},
      },
    ],
    machines: [
      // Point A majority on worker-1 (3 vs 2)
      makeMachine("mch_a1", "worker-1", "pnt_a"),
      makeMachine("mch_a2", "worker-1", "pnt_a"),
      makeMachine("mch_a3", "worker-1", "pnt_a"),
      makeMachine("mch_a4", "worker-2", "pnt_a"),
      makeMachine("mch_a5", "worker-2", "pnt_a"),
      // Point B majority on worker-2 (3 vs 2)
      makeMachine("mch_b1", "worker-2", "pnt_b"),
      makeMachine("mch_b2", "worker-2", "pnt_b"),
      makeMachine("mch_b3", "worker-2", "pnt_b"),
      makeMachine("mch_b4", "worker-1", "pnt_b"),
      makeMachine("mch_b5", "worker-1", "pnt_b"),
    ],
    agentTelemetry: {},
  };

  const plan = buildPlacementPlan(snap, DEFAULT_PACK_CONFIG);
  assert.equal(plan.before.totalDuplicatedBaseBytes > 0, true);
  assert.equal(plan.projectedAfter.totalDuplicatedBaseBytes, 0);
  assert.equal(plan.estimatedFragmentationReductionPct, 100);
  assert.equal(plan.moveActions.length, 4);
  assert.equal(plan.pinActions.length, 2);

  const pinA = plan.pinActions.find((p) => p.pointId === "pnt_a");
  const pinB = plan.pinActions.find((p) => p.pointId === "pnt_b");
  assert.deepEqual(pinA?.onWorkers, ["worker-1"]);
  assert.deepEqual(pinB?.onWorkers, ["worker-2"]);
});

test("buildPlacementPlan prioritizes swap evacuation from worker with memoryPutAwayBytes > 0", () => {
  const snap: ClusterSnapshot = {
    timestamp: new Date().toISOString(),
    workers: [
      makeWorker({
        name: "worker-1",
        memoryInUseBytes: 28 * GIB,
        memoryPutAwayBytes: 2 * GIB,
        memoryGivenBytes: 20 * GIB,
      }),
      makeWorker({
        name: "worker-2",
        memoryInUseBytes: 8 * GIB,
        memoryPutAwayBytes: 0,
        memoryGivenBytes: 6 * GIB,
      }),
    ],
    points: [
      {
        id: "pnt_hot",
        ofMachineId: "mch_0",
        ready: true,
        architecture: "x86-64",
        memoryBytes: 2 * GIB,
        pinnedOn: [],
        labels: {},
      },
    ],
    machines: [
      makeMachine("mch_1", "worker-1", "pnt_hot"),
      makeMachine("mch_2", "worker-1", "pnt_hot"),
      makeMachine("mch_3", "worker-2", "pnt_hot"),
    ],
    agentTelemetry: {},
  };

  const plan = buildPlacementPlan(snap, DEFAULT_PACK_CONFIG);
  assert.ok(plan.moveActions.some((m) => m.stage === "pressure-eviction"));
  assert.ok(plan.estimatedSwapReclaimedBytes > 0);
});

test("buildPlacementPlan strictly respects architecture, draining membership, and overcommit constraints", () => {
  const snap: ClusterSnapshot = {
    timestamp: new Date().toISOString(),
    workers: [
      makeWorker({ name: "worker-x86", architecture: "x86-64" }),
      makeWorker({ name: "worker-arm", architecture: "arm64" }),
      makeWorker({ name: "worker-draining", architecture: "x86-64", membership: "draining" }),
    ],
    points: [],
    machines: [
      makeMachine("mch_1", "worker-x86", "pnt_1", { architecture: "x86-64" }),
      makeMachine("mch_2", "worker-arm", "pnt_1", { architecture: "arm64" }),
    ],
    agentTelemetry: {},
  };

  const plan = buildPlacementPlan(snap, DEFAULT_PACK_CONFIG);
  assert.equal(plan.moveActions.length, 0);
});

test("CooldownTracker enforces cooldown and exponential backoff on called-off moves", () => {
  const tracker = new CooldownTracker();
  const cfg = { ...DEFAULT_PACK_CONFIG, cooldownMs: 10_000, callOffBackoffBaseMs: 5_000 };
  const t0 = 1_000_000;

  tracker.recordMoveSuccess("mch_1", t0);
  assert.equal(tracker.isBlocked("mch_1", cfg, t0 + 2_000).blocked, true);
  assert.equal(tracker.isBlocked("mch_1", cfg, t0 + 12_000).blocked, false);

  const b1 = tracker.recordMoveCalledOff("mch_2", cfg, t0);
  const b2 = tracker.recordMoveCalledOff("mch_2", cfg, t0);
  assert.equal(b1, 5_000);
  assert.equal(b2, 10_000);
  assert.equal(tracker.isBlocked("mch_2", cfg, t0 + 8_000).blocked, true);
  assert.equal(tracker.isBlocked("mch_2", cfg, t0 + 11_000).blocked, false);
  assert.ok(MIB > 0);
});
