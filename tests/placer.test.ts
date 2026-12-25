import assert from "node:assert/strict";
import { test } from "node:test";
import { choosePlacement } from "../src/solver/placer.js";
import {
  DEFAULT_PACK_CONFIG,
  type ClusterSnapshot,
  type MachineState,
  type WorkerState,
} from "../src/types.js";

const GIB = 1024 ** 3;

function makeWorker(overrides: Partial<WorkerState> & { name: string }): WorkerState {
  return {
    health: "alive",
    membership: "serving",
    placement: "included",
    architecture: "x86-64",
    cpus: 16,
    memoryTotalBytes: 32 * GIB,
    memoryInUseBytes: 10 * GIB,
    memoryReclaimableBytes: 0,
    memoryGivenBytes: 8 * GIB,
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

function makeMachine(id: string, on: string, pointId: string): MachineState {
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
  };
}

test("choosePlacement prefers worker with warm sibling clones (CoW hit) even if slightly busier", () => {
  const snap: ClusterSnapshot = {
    timestamp: new Date().toISOString(),
    workers: [
      makeWorker({ name: "worker-1", memoryInUseBytes: 14 * GIB }),
      makeWorker({ name: "worker-2", memoryInUseBytes: 8 * GIB }),
    ],
    points: [
      {
        id: "pnt_pg",
        ofMachineId: "mch_0",
        ready: true,
        architecture: "x86-64",
        memoryBytes: 2 * GIB,
        pinnedOn: ["worker-1"],
        labels: {},
      },
    ],
    machines: [
      makeMachine("mch_1", "worker-1", "pnt_pg"),
      makeMachine("mch_2", "worker-1", "pnt_pg"),
    ],
    agentTelemetry: {},
  };

  const decision = choosePlacement(snap, {
    pointId: "pnt_pg",
    memoryBytes: 2 * GIB,
    architecture: "x86-64",
  });

  assert.ok(decision);
  assert.equal(decision.worker, "worker-1");
  assert.equal(decision.cowHit, true);
  assert.equal(decision.pinnedHit, true);
});

test("choosePlacement rejects ineligible workers and returns null when none fit", () => {
  const snap: ClusterSnapshot = {
    timestamp: new Date().toISOString(),
    workers: [
      makeWorker({ name: "worker-arm", architecture: "arm64" }),
      makeWorker({ name: "worker-full", memoryInUseBytes: 30 * GIB, memoryGivenBytes: 63 * GIB }),
    ],
    points: [],
    machines: [],
    agentTelemetry: {},
  };

  const decision = choosePlacement(
    snap,
    { pointId: "pnt_x", memoryBytes: 2 * GIB, architecture: "x86-64" },
    DEFAULT_PACK_CONFIG,
  );
  assert.equal(decision, null);
});
