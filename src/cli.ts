#!/usr/bin/env node
import { writeFile } from "node:fs/promises";
import { startAgentServer } from "./agent/server.js";
import { formatBenchmarkTable, runBenchmark } from "./bench/runner.js";
import { cleanupWorkloadResources, formatWorkloadReport, runLiveWorkload } from "./bench/workload.js";
import { PackReconciler } from "./daemon/reconciler.js";
import { buildPlacementPlan } from "./solver/optimizer.js";
import { choosePlacement } from "./solver/placer.js";
import { startDashboardServer } from "./ui/dashboard.js";
import type { ClusterAdapter } from "./virtax/adapter.js";
import { RealVirtaxAdapter } from "./virtax/real-adapter.js";
import { SimulatedClusterAdapter } from "./virtax/simulator.js";
import { DEFAULT_PACK_CONFIG, type Architecture } from "./types.js";

function parseArgs(argv: string[]): {
  cmd: string;
  flags: Record<string, string | boolean>;
} {
  const cmd = argv[0] ?? "help";
  const flags: Record<string, string | boolean> = {};
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return { cmd, flags };
}

function fmtGiB(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}

async function makeAdapter(flags: Record<string, string | boolean>): Promise<ClusterAdapter> {
  if (flags.sim) {
    const machinesPerPoint =
      typeof flags.machines === "string"
        ? Math.max(2, Math.floor(Number(flags.machines) / 3))
        : 12;
    return new SimulatedClusterAdapter({
      workerCount: 2,
      workerMemoryGiB: 32,
      workerCpus: 16,
      machinesPerPoint,
      moveRoundDelayMs: flags.fast ? 2 : 35,
    });
  }

  const endpoint =
    typeof flags.api === "string" ? flags.api : process.env.VIRTAX_API;
  const apiKey =
    typeof flags.key === "string" ? flags.key : process.env.VIRTAX_API_KEY;
  const agentPort =
    typeof flags["agent-port"] === "string" ? Number(flags["agent-port"]) : 9108;

  return RealVirtaxAdapter.connect({ endpoint, apiKey, agentPort });
}

function printUsage(): void {
  console.log(`vx-pack — CoW-Memory Affinity Placement & Live Defragmenter for Virtax

Usage:
  vx-pack status   [--sim | --api <url>] [--json]
  vx-pack place    [--point <pnt_id>] [--memory-mib 2048] [--arch x86-64] [--sim | --api <url>] [--json]
  vx-pack plan     [--sim | --api <url>] [--json]
  vx-pack apply    [--sim | --api <url>] [--held-still-ms 1500] [--json]
  vx-pack daemon   [--sim | --api <url>] [--host 127.0.0.1] [--port 8090] [--dry-run] [--interval-ms 15000]
  vx-pack agent    [--port 9108] [--worker <name>] [--proc <path>] [--host-service]
  vx-pack bench    [--sim | --api <url>] [--machines 36] [--out report.json] [--json]
  vx-pack workload [--api <url>] [--templates 3] [--clones-per-template 4] [--memory-mib 1536] [--warm-mib 768] [--cleanup] [--cleanup-only] [--json]
`);
}

async function main(): Promise<void> {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    printUsage();
    return;
  }

  if (cmd === "agent") {
    const port = typeof flags.port === "string" ? Number(flags.port) : 9108;
    const workerName = typeof flags.worker === "string" ? flags.worker : undefined;
    const procRoot = typeof flags.proc === "string" ? flags.proc : "/proc";
    const hostServiceMode = Boolean(flags["host-service"]);
    const srv = await startAgentServer({ port, workerName, procRoot, hostServiceMode });
    console.log(
      `vx-pack-agent listening on :${srv.port} (proc=${procRoot}, hostService=${srv.hostService})`,
    );
    await new Promise(() => {});
    return;
  }

  if (cmd === "workload") {
    const endpoint = typeof flags.api === "string" ? flags.api : process.env.VIRTAX_API;
    const apiKey = typeof flags.key === "string" ? flags.key : process.env.VIRTAX_API_KEY;
    const agentPort =
      typeof flags["agent-port"] === "string" ? Number(flags["agent-port"]) : 9108;
    if (flags["cleanup-only"]) {
      const cleaned = await cleanupWorkloadResources({ endpoint, apiKey });
      console.log(JSON.stringify(cleaned, null, 2));
      return;
    }
    const res = await runLiveWorkload({
      endpoint,
      apiKey,
      agentPort,
      templates: typeof flags.templates === "string" ? Number(flags.templates) : 3,
      clonesPerTemplate:
        typeof flags["clones-per-template"] === "string"
          ? Number(flags["clones-per-template"])
          : 4,
      memoryMiB: typeof flags["memory-mib"] === "string" ? Number(flags["memory-mib"]) : 1536,
      warmMiB: typeof flags["warm-mib"] === "string" ? Number(flags["warm-mib"]) : 768,
      cleanup: Boolean(flags.cleanup),
    });
    if (typeof flags.out === "string") {
      await writeFile(flags.out, JSON.stringify(res, null, 2));
    }
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(formatWorkloadReport(res));
    }
    return;
  }

  if (cmd === "bench") {
    const adapter = flags.sim ? undefined : await makeAdapter(flags);
    const machinesPerPoint =
      typeof flags.machines === "string"
        ? Math.max(2, Math.floor(Number(flags.machines) / 3))
        : 12;
    const res = await runBenchmark({
      adapter,
      mode: flags.sim ? "simulator" : "live",
      machinesPerPoint,
    });
    if (adapter) await adapter.close();

    if (typeof flags.out === "string") {
      await writeFile(flags.out, JSON.stringify(res, null, 2));
    }

    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(formatBenchmarkTable(res));
    }
    return;
  }

  const adapter = await makeAdapter(flags);

  try {
    if (cmd === "status") {
      const snap = await adapter.getSnapshot();
      const plan = buildPlacementPlan(snap, DEFAULT_PACK_CONFIG);
      if (flags.json) {
        console.log(JSON.stringify({ snapshot: snap, summary: plan.before }, null, 2));
        return;
      }
      console.log(
        `Cluster: ${snap.workers.length} workers | ${snap.machines.length} machines | ${snap.points.length} points`,
      );
      console.log(
        `Physical RAM in use: ${fmtGiB(plan.before.totalMemoryInUseBytes)} / ${fmtGiB(plan.before.totalPhysicalMemoryBytes)} | Swap/PutAway: ${fmtGiB(plan.before.totalMemoryPutAwayBytes)} | CoW Ratio: ${plan.before.cowSharingRatio}x | Frag: ${plan.before.fragmentationScore}`,
      );
      for (const w of snap.workers) {
        const ws = plan.before.perWorker[w.name];
        console.log(
          `  - ${w.name} [${w.architecture}, ${w.membership}]: ${fmtGiB(w.memoryInUseBytes)} / ${fmtGiB(w.memoryTotalBytes)} (${((ws?.utilization ?? 0) * 100).toFixed(1)}%), swap=${fmtGiB(w.memoryPutAwayBytes)}, VMs=${ws?.machineCount ?? 0}, points=${JSON.stringify(ws?.pointCounts ?? {})}`,
        );
      }
      return;
    }

    if (cmd === "place") {
      const snap = await adapter.getSnapshot();
      const pointId = typeof flags.point === "string" ? flags.point : undefined;
      const memoryBytes =
        (typeof flags["memory-mib"] === "string" ? Number(flags["memory-mib"]) : 2048) *
        1024 *
        1024;
      const architecture = (
        typeof flags.arch === "string" ? flags.arch : "x86-64"
      ) as Architecture;

      const decision = choosePlacement(snap, {
        pointId,
        memoryBytes,
        architecture,
      });

      if (!decision) {
        if (flags.json) console.log(JSON.stringify({ error: "no eligible worker" }));
        else console.error("No eligible worker satisfies placement constraints.");
        process.exitCode = 1;
        return;
      }

      if (flags.json) {
        console.log(JSON.stringify(decision, null, 2));
      } else {
        console.log(`Selected Worker : ${decision.worker}`);
        console.log(`CoW Warm Hit    : ${decision.cowHit} | Pinned: ${decision.pinnedHit}`);
        console.log(`Est. Delta RAM  : ${fmtGiB(decision.estimatedDeltaBytes)}`);
        console.log(`Reason          : ${decision.reason}`);
        for (const c of decision.candidates) {
          console.log(
            `  - ${c.worker}: ${c.eligible ? `score=${c.score} (clones=${c.cloneCount}, projUtil=${(c.projectedUtilization * 100).toFixed(1)}%)` : `REJECTED (${c.rejectReason})`}`,
          );
        }
      }
      return;
    }

    if (cmd === "plan" || cmd === "apply") {
      const dryRun = cmd === "plan";
      const heldStillAtMostMs =
        typeof flags["held-still-ms"] === "string"
          ? Number(flags["held-still-ms"])
          : DEFAULT_PACK_CONFIG.heldStillAtMostMs;
      const reconciler = new PackReconciler(adapter, {
        dryRun,
        config: { heldStillAtMostMs },
      });

      if (!flags.json && !dryRun) {
        reconciler.on("move-progress", (ev) => {
          const detail =
            ev.heldStillMs !== undefined
              ? `heldStill=${ev.heldStillMs}ms`
              : ev.remainingBytes !== undefined
                ? `round=${ev.round} rem=${(ev.remainingBytes / 1024 ** 2).toFixed(1)}MiB`
                : ev.why ?? "";
          console.log(
            `  [move] ${ev.machineId} (${ev.fromWorker} -> ${ev.toWorker}): ${ev.step} ${detail}`,
          );
        });
      }

      const report = await reconciler.reconcileOnce(dryRun);
      if (flags.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }

      console.log(
        `${dryRun ? "PLAN (dry-run)" : "APPLIED"}: moves=${report.plan.moveActions.length}, pins=${report.plan.pinActions.length}, estRamSaved=${fmtGiB(report.plan.estimatedRamSavedBytes)}, fragReduction=${report.plan.estimatedFragmentationReductionPct}%`,
      );
      for (const p of report.plan.pinActions) {
        console.log(`  [pin] ${p.pointId} -> [${p.onWorkers.join(", ")}] (${p.reason})`);
      }
      for (const m of report.plan.moveActions) {
        console.log(
          `  [move] ${m.machineId}: ${m.fromWorker} -> ${m.toWorker} [${m.stage}] (${m.reason})`,
        );
      }
      if (!dryRun) {
        console.log(
          `Result: ${report.movesSucceeded}/${report.movesAttempted} moves ok, ${report.pinsApplied} pins applied`,
        );
      }
      return;
    }

    if (cmd === "daemon") {
      const host = typeof flags.host === "string" ? flags.host : "127.0.0.1";
      const port = typeof flags.port === "string" ? Number(flags.port) : 8090;
      const dryRun = Boolean(flags["dry-run"]);
      const reconcileIntervalMs =
        typeof flags["interval-ms"] === "string" ? Number(flags["interval-ms"]) : 15_000;

      const reconciler = new PackReconciler(adapter, { dryRun, reconcileIntervalMs });
      reconciler.on("error", (err) => {
        console.error(
          "[vx-pack] background reconcile error:",
          err instanceof Error ? err.message : String(err),
        );
      });
      const ui = await startDashboardServer(reconciler, { port, host });
      reconciler.start();
      const displayHost = host === "0.0.0.0" ? "127.0.0.1" : host;
      console.log(`vx-pack daemon running: dashboard at http://${displayHost}:${ui.port}`);
      await new Promise(() => {});
      return;
    }

    printUsage();
    process.exitCode = 1;
  } finally {
    if (cmd !== "daemon") {
      await adapter.close();
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
