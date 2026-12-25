import { connect, MiB, type Client, type OciMachine, type OciPoint } from "virtax";
import { PackReconciler } from "../daemon/reconciler.js";
import { RealVirtaxAdapter } from "../virtax/real-adapter.js";
import { DEFAULT_PACK_CONFIG, type PackConfig } from "../types.js";
import { runBenchmark, type BenchmarkResult } from "./runner.js";

export interface WorkloadOptions {
  endpoint?: string;
  apiKey?: string;
  agentPort?: number;
  templates?: number;
  clonesPerTemplate?: number;
  memoryMiB?: number;
  warmMiB?: number;
  probeIntervalMs?: number;
  cleanup?: boolean;
  config?: Partial<PackConfig>;
}

export interface ProbeSummary {
  requestsSent: number;
  requestsOk: number;
  droppedRequests: number;
  p95LatencyMs: number;
}

export interface LiveWorkloadReport {
  benchmark: BenchmarkResult;
  probe: ProbeSummary;
  createdPoints: string[];
  createdMachines: string[];
}

const BENCH_LABEL = { "vx-pack.bench": "true" };

async function probeMachineHttp(client: Client, machine: OciMachine): Promise<{ ok: boolean; ms: number }> {
  const t0 = performance.now();
  try {
    const stream = await client.machine.tunnel(machine, 8080);
    await stream.write("GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
    let text = "";
    for await (const chunk of stream.output) {
      text += Buffer.from(chunk).toString("utf8");
      if (text.includes("200 OK") || text.length > 512) break;
    }
    await stream.close().catch(() => {});
    const ok = text.includes("200 OK");
    return { ok, ms: performance.now() - t0 };
  } catch {
    return { ok: false, ms: performance.now() - t0 };
  }
}

export async function cleanupWorkloadResources(options: {
  endpoint?: string;
  apiKey?: string;
} = {}): Promise<{ removedMachines: number; removedPoints: number; removedDisks: number; removedNetworks: number }> {
  const client = await connect({ endpoint: options.endpoint, apiKey: options.apiKey });
  try {
    const machines = await client.machine.list({ labels: BENCH_LABEL });
    let removedMachines = 0;
    for (const m of machines) {
      if (m.phase === "running" || m.phase === "paused") {
        await client.machine.stop(m, { wait: true }).catch(() => {});
      }
      await client.machine.remove(m, { disks: "all" }).catch(async () => {
        await client.machine.remove(m).catch(() => {});
      });
      removedMachines++;
    }

    const points = await client.point.list({ labels: BENCH_LABEL });
    let removedPoints = 0;
    for (const p of points) {
      await client.point.remove(p).catch(() => {});
      removedPoints++;
    }

    const disks = await client.disk.list({ labels: BENCH_LABEL });
    let removedDisks = 0;
    for (const d of disks) {
      await client.disk.remove(d).catch(() => {});
      removedDisks++;
    }

    const nets = await client.network.list({ labels: BENCH_LABEL });
    let removedNetworks = 0;
    for (const n of nets) {
      await client.network.remove(n).catch(() => {});
      removedNetworks++;
    }

    return { removedMachines, removedPoints, removedDisks, removedNetworks };
  } finally {
    await client.close();
  }
}

/**
 * Spawns warm-RAM OCI template VMs, captures Points, launches scattered clones across the cluster,
 * probes HTTP health continuously during `vx-pack` live migrations, and measures CoW RAM savings + 0-drop failover.
 */
export async function runLiveWorkload(options: WorkloadOptions = {}): Promise<LiveWorkloadReport> {
  const templates = options.templates ?? 3;
  const clonesPerTemplate = options.clonesPerTemplate ?? 6;
  const memoryMiB = options.memoryMiB ?? 512;
  const warmMiB = options.warmMiB ?? 192;
  const probeIntervalMs = options.probeIntervalMs ?? 250;

  if (options.cleanup) {
    await cleanupWorkloadResources({ endpoint: options.endpoint, apiKey: options.apiKey });
  }

  const client = await connect({ endpoint: options.endpoint, apiKey: options.apiKey });
  const adapter = await RealVirtaxAdapter.connect({
    endpoint: options.endpoint,
    apiKey: options.apiKey,
    agentPort: options.agentPort,
  });

  const createdPoints: string[] = [];
  const createdMachines: string[] = [];

  try {
    const net = await client.network.create({
      name: `vxpack-bench-${Date.now()}`,
      labels: BENCH_LABEL,
    });

    const baseImage = await client.image.oci("docker.io/library/python:3.12-alpine", {
      architecture: "x86-64",
      name: "vxpack-py312-base",
      labels: BENCH_LABEL,
    });

    // Inline Python server: touches `warmMiB` of anonymous pages in RAM so CoW kernel module tracks real faulted pages
    const pyScript = [
      `import http.server, os`,
      `buf = bytearray(${warmMiB} * 1024 * 1024)`,
      `for i in range(0, len(buf), 4096): buf[i] = (i // 4096) & 0xff`,
      `class H(http.server.BaseHTTPRequestHandler):`,
      `  def do_GET(self):`,
      `    self.send_response(200); self.end_headers(); self.wfile.write(b'ok:' + str(len(buf)).encode())`,
      `  def log_message(self, *a): pass`,
      `http.server.ThreadingHTTPServer(('0.0.0.0', 8080), H).serve_forever()`,
    ].join("\n");

    const points: OciPoint[] = [];
    for (let t = 0; t < templates; t++) {
      const tmplDisk = await client.disk.copy(baseImage.disk, {
        name: `vxpack-tmpl-disk-${t + 1}`,
        labels: BENCH_LABEL,
      }, { wait: true });

      const tmplMachine = await client.machine.create(
        {
          name: `vxpack-tmpl-${t + 1}`,
          from: { ...baseImage, disk: tmplDisk.id },
          cpus: 1,
          memory: MiB(memoryMiB),
          devices: [client.machine.device.net({ network: net, name: "eth0" })],
          command: ["python3", "-c", pyScript],
          labels: { ...BENCH_LABEL, "vx-pack.template": String(t + 1) },
        },
        { wait: true },
      );

      if (!("arrived" in tmplMachine) || tmplMachine.arrived.kind !== "oci") {
        throw new Error(`template machine ${t + 1} failed to start`);
      }

      const ociTmpl = tmplMachine.arrived;
      // Allow Python warm-up loop to fault in all `warmMiB` pages before capture
      await new Promise((r) => setTimeout(r, 2500));

      const point = await client.machine.capture(
        ociTmpl,
        {
          name: `vxpack-pnt-${t + 1}`,
          labels: { ...BENCH_LABEL, "vx-pack.template": String(t + 1) },
        },
        { wait: true },
      );
      points.push(point);
      createdPoints.push(point.id);

      // Stop & remove template machine now that its Point is safely captured in pool
      await client.machine.stop(ociTmpl, { wait: true }).catch(() => {});
      await client.machine.remove(ociTmpl, { disks: "boot" }).catch(() => {});
    }

    // Spawn clones WITHOUT `on:` so stock Virtax spreads them round-robin across workers
    const probeTargets: OciMachine[] = [];
    for (let t = 0; t < points.length; t++) {
      const pt = points[t]!;
      for (let c = 0; c < clonesPerTemplate; c++) {
        const resume = await client.image.point(pt);
        const arrival = await client.machine.create(
          {
            name: `vxpack-clone-${t + 1}-${c + 1}`,
            from: resume,
            devices: [client.machine.device.net({ network: net, name: "eth0" })],
            labels: {
              ...BENCH_LABEL,
              "vx-pack.point": pt.id,
            },
          },
          { wait: true },
        );
        if ("arrived" in arrival && arrival.arrived.kind === "oci") {
          createdMachines.push(arrival.arrived.id);
          if (c === 0) probeTargets.push(arrival.arrived);
        }
      }
    }

    // Start continuous background HTTP probe during live migration
    let probing = true;
    const latencies: number[] = [];
    let requestsSent = 0;
    let requestsOk = 0;
    let droppedRequests = 0;

    const probeLoop = (async () => {
      let idx = 0;
      while (probing && probeTargets.length > 0) {
        const target = probeTargets[idx % probeTargets.length]!;
        idx++;
        requestsSent++;
        const res = await probeMachineHttp(client, target);
        if (res.ok) {
          requestsOk++;
          latencies.push(res.ms);
        } else {
          droppedRequests++;
        }
        await new Promise((r) => setTimeout(r, probeIntervalMs));
      }
    })();

    // Execute vx-pack consolidation + selective Point pinning across live workers
    const config = { ...DEFAULT_PACK_CONFIG, ...options.config };
    const benchmark = await runBenchmark({
      adapter,
      mode: "live",
      config,
    });

    probing = false;
    await probeLoop;

    latencies.sort((a, b) => a - b);
    const p95Idx = Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95));

    return {
      benchmark,
      probe: {
        requestsSent,
        requestsOk,
        droppedRequests,
        p95LatencyMs: latencies.length > 0 ? Number(latencies[p95Idx]!.toFixed(1)) : 0,
      },
      createdPoints,
      createdMachines,
    };
  } finally {
    await adapter.close();
    await client.close();
  }
}

export function formatWorkloadReport(res: LiveWorkloadReport): string {
  const b = res.benchmark;
  const gib = (x: number) => `${(x / 1024 ** 3).toFixed(2)} GiB`;
  return [
    `vx-pack live cluster workload report (${b.machinesCount} machines across ${b.workersCount} workers)`,
    `=====================================================================`,
    `Templates Captured  : ${res.createdPoints.length} | Clones Spawned: ${res.createdMachines.length}`,
    `Physical RAM in use : ${gib(b.before.totalMemoryInUseBytes)} -> ${gib(b.after.totalMemoryInUseBytes)} (reclaimed ${gib(b.ramReclaimedBytes)}, -${b.ramReclaimedPct}%)`,
    `Host swap (PutAway) : ${gib(b.before.totalMemoryPutAwayBytes)} -> ${gib(b.after.totalMemoryPutAwayBytes)}`,
    `Duplicated CoW Base : ${gib(b.before.totalDuplicatedBaseBytes)} -> ${gib(b.after.totalDuplicatedBaseBytes)} (-${b.fragmentationReductionPct}% frag)`,
    `CoW Sharing Ratio   : ${b.cowRatioBefore.toFixed(2)}x -> ${b.cowRatioAfter.toFixed(2)}x`,
    `Live-Move Pause     : p50=${b.heldStillP50Ms}ms | p95=${b.heldStillP95Ms}ms (${b.movesSucceeded}/${b.movesAttempted} moves ok)`,
    `Zero-Downtime Probe : ${res.probe.requestsOk}/${res.probe.requestsSent} HTTP OK | dropped=${res.probe.droppedRequests} | p95=${res.probe.p95LatencyMs}ms`,
    `=====================================================================`,
  ].join("\n");
}

export { PackReconciler };
