import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { startAgentServer } from "../src/agent/server.js";
import { PackReconciler } from "../src/daemon/reconciler.js";
import { startDashboardServer } from "../src/ui/dashboard.js";
import { SimulatedClusterAdapter } from "../src/virtax/simulator.js";

test("agent HTTP endpoints serve /healthz, /telemetry, and /metrics cleanly", async () => {
  const tmpProc = await mkdtemp(path.join(os.tmpdir(), "vxpack-agent-"));
  try {
    await writeFile(
      path.join(tmpProc, "meminfo"),
      "MemTotal: 16777216 kB\nMemAvailable: 8388608 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n",
    );
    await mkdir(path.join(tmpProc, "42"));
    await writeFile(
      path.join(tmpProc, "42", "cmdline"),
      "/usr/bin/virtax-vmm\0--orders\0/run/virtax/mch_test01/orders\0",
    );
    await writeFile(
      path.join(tmpProc, "42", "smaps_rollup"),
      "Rss: 500000 kB\nPss: 250000 kB\nShared_Clean: 400000 kB\nPrivate_Dirty: 100000 kB\n",
    );

    const agent = await startAgentServer({
      port: 0,
      host: "127.0.0.1",
      workerName: "worker-test",
      procRoot: tmpProc,
    });
    try {
      const h = await fetch(`http://127.0.0.1:${agent.port}/healthz`).then((r) => r.json());
      assert.equal((h as { ok: boolean }).ok, true);

      const t = await fetch(`http://127.0.0.1:${agent.port}/telemetry`).then((r) => r.json());
      assert.equal((t as { workerName: string }).workerName, "worker-test");

      const m = await fetch(`http://127.0.0.1:${agent.port}/metrics`).then((r) => r.text());
      assert.match(m, /vxpack_worker_cow_ratio\{worker="worker-test"\} 2/);
    } finally {
      await agent.close();
    }
  } finally {
    await rm(tmpProc, { recursive: true, force: true });
  }
});

test("dashboard HTTP endpoints serve UI, /api/state, /api/place, and /api/reconcile", async () => {
  const adapter = new SimulatedClusterAdapter({
    workerCount: 2,
    workerMemoryGiB: 32,
    machinesPerPoint: 8,
    moveRoundDelayMs: 0,
  });
  const reconciler = new PackReconciler(adapter, { dryRun: true });
  await reconciler.reconcileOnce(true);

  const ui = await startDashboardServer(reconciler, { port: 0, host: "127.0.0.1" });
  try {
    const html = await fetch(`http://127.0.0.1:${ui.port}/`).then((r) => r.text());
    assert.match(html, /vx-pack/);
    assert.match(html, /Proactive Placement Plugin/);

    const placeRes = await fetch(`http://127.0.0.1:${ui.port}/api/place`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pointId: "pnt_pg17_warm_01", memoryBytes: 2 * 1024 ** 3 }),
    });
    assert.equal(placeRes.status, 200);
    const decision = (await placeRes.json()) as { worker: string; cowHit: boolean };
    assert.ok(decision.worker.startsWith("worker-"));
    assert.equal(decision.cowHit, true);

    const recRes = await fetch(`http://127.0.0.1:${ui.port}/api/reconcile?dryRun=false`, {
      method: "POST",
    });
    assert.equal(recRes.status, 200);
    const rep = (await recRes.json()) as { movesFailed: number; movesSucceeded: number };
    assert.equal(rep.movesFailed, 0);
    assert.ok(rep.movesSucceeded > 0);
  } finally {
    await ui.close();
    await reconciler.stop();
  }
});
