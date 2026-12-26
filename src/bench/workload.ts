import { connect, MiB, type Client, type OciMachine, type OciPoint } from "virtax";
import { PackReconciler } from "../daemon/reconciler.js";
import { RealVirtaxAdapter } from "../virtax/real-adapter.js";
import { DEFAULT_PACK_CONFIG, type HostMemorySample, type PackConfig } from "../types.js";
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
  cleanupOnly?: boolean;
  config?: Partial<PackConfig>;
}

export interface ProbeSummary {
  requestsSent: number;
  requestsOk: number;
  droppedRequests: number;
  p95LatencyMs: number;
}

export interface KernelSummary {
  inMemoryBeforeBytes: number;
  inMemoryAfterBytes: number;
  reclaimedBytes: number;
  reclaimedPct: number;
  layersBefore: number;
  layersAfter: number;
}

export interface LiveWorkloadReport {
  benchmark: BenchmarkResult;
  probe: ProbeSummary;
  createdPoints: string[];
  createdMachines: string[];
  kernelBefore: Record<string, HostMemorySample["kernelStats"]>;
  kernelAfter: Record<string, HostMemorySample["kernelStats"]>;
  kernelSummary: KernelSummary;
}

const BENCH_LABEL = { "vx-pack.bench": "true" };

async function probeMachineHttp(
  client: Client,
  machine: OciMachine,
  timeoutMs = 3000,
  path = "/healthz",
): Promise<{ ok: boolean; ms: number }> {
  const t0 = performance.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const stream = await client.machine.tunnel(machine, 8080, { signal: ac.signal });
    await stream.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);

    const readResp = (async () => {
      let text = "";
      for await (const chunk of stream.output) {
        text += Buffer.from(chunk).toString("utf8");
        if (text.includes("warm:") || text.includes("ok:") || text.length > 512) break;
      }
      return text;
    })();

    const timeoutPromise = new Promise<string>((resolve) =>
      ac.signal.addEventListener("abort", () => resolve(""), { once: true }),
    );
    const text = await Promise.race([readResp, timeoutPromise]);
    await stream.close().catch(() => {});
    const ok = text.includes("warm:") || text.includes("ok:") || text.includes("200 OK");
    return { ok, ms: performance.now() - t0 };
  } catch {
    return { ok: false, ms: performance.now() - t0 };
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
}

export async function cleanupWorkloadResources(options: {
  endpoint?: string;
  apiKey?: string;
} = {}): Promise<{ removedMachines: number; removedPoints: number; removedDisks: number; removedNetworks: number }> {
  const client = await connect({ endpoint: options.endpoint, apiKey: options.apiKey });
  try {
    const machines = await client.machine.list({ labels: BENCH_LABEL });
    await Promise.all(
      machines.map(async (m) => {
        if (m.phase === "running" || m.phase === "paused") {
          await client.machine.stop(m, { wait: true }).catch(() => {});
        }
        await client.machine.remove(m, { disks: "all" }).catch(async () => {
          await client.machine.remove(m).catch(() => {});
        });
      }),
    );
    const removedMachines = machines.length;

    const points = await client.point.list({ labels: BENCH_LABEL });
    await Promise.all(
      points.map(async (p) => {
        await client.point.unpin(p).catch(() => {});
        await client.point.remove(p).catch(() => {});
      }),
    );
    const removedPoints = points.length;

    const disks = await client.disk.list({ labels: BENCH_LABEL });
    await Promise.all(disks.map((d) => client.disk.remove(d).catch(() => {})));
    const removedDisks = disks.length;

    const nets = await client.network.list({ labels: BENCH_LABEL });
    await Promise.all(nets.map((n) => client.network.remove(n).catch(() => {})));
    const removedNetworks = nets.length;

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
  const clonesPerTemplate = options.clonesPerTemplate ?? 4;
  const memoryMiB = options.memoryMiB ?? 1536;
  const warmMiB = options.warmMiB ?? 768;
  const probeIntervalMs = options.probeIntervalMs ?? 250;

  if (options.cleanup || options.cleanupOnly) {
    await cleanupWorkloadResources({ endpoint: options.endpoint, apiKey: options.apiKey });
    if (options.cleanupOnly) {
      throw new Error("cleanup-only requested; resources removed");
    }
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

    const points: OciPoint[] = [];
    for (let t = 0; t < templates; t++) {
      // C-speed anonymous page allocation in Python: faults all `warmMiB` pages in ~150ms BEFORE Point capture
      const pyScript = [
        `import http.server`,
        `buf = bytes([${0x41 + t}]) * (${warmMiB} * 1024 * 1024)`,
        `class H(http.server.BaseHTTPRequestHandler):`,
        `  def do_GET(self):`,
        `    if self.path == '/warm':`,
        `      body = b'warm:' + str(sum(buf[::4096])).encode()`,
        `    else:`,
        `      body = b'ok:' + str(len(buf)).encode()`,
        `    self.send_response(200)`,
        `    self.send_header('Content-Length', str(len(body)))`,
        `    self.end_headers()`,
        `    self.wfile.write(body)`,
        `  def log_message(self, *a): pass`,
        `http.server.ThreadingHTTPServer(('0.0.0.0', 8080), H).serve_forever()`,
      ].join("\n");

      const tmplDisk = await client.disk.copy(
        baseImage.disk,
        {
          name: `vxpack-tmpl-disk-${t + 1}`,
          labels: BENCH_LABEL,
        },
        { wait: true },
      );

      const tmplMachine = await client.machine.create(
        {
          name: `vxpack-tmpl-${t + 1}`,
          from: { ...baseImage, disk: tmplDisk.id },
          cpus: 1,
          memory: MiB(memoryMiB),
          stopSignal: "KILL",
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

      // Poll HTTP /healthz before capture to guarantee all `warmMiB` pages are faulted in RAM
      let ready = false;
      for (let attempt = 0; attempt < 25; attempt++) {
        const res = await probeMachineHttp(client, ociTmpl, 2000);
        if (res.ok) {
          ready = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 800));
      }
      if (!ready) {
        throw new Error(`template machine ${t + 1} did not respond on :8080 before capture`);
      }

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

      await client.machine.stop(ociTmpl, { wait: true }).catch(() => {});
      await client.machine.remove(ociTmpl, { disks: "boot" }).catch(() => {});
    }

    // Spawn clones WITHOUT `on:` so stock Virtax spreads them round-robin across workers
    const allClones: OciMachine[] = [];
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
          allClones.push(arrival.arrived);
          if (c === 0) probeTargets.push(arrival.arrived);
        }
      }
    }

    // Touch shared Point pages read-only in batches of 4 so every clone finishes faulting CoW pages cleanly
    for (let i = 0; i < allClones.length; i += 4) {
      const batch = allClones.slice(i, i + 4);
      const warmResults = await Promise.all(
        batch.map((m) => probeMachineHttp(client, m, 30_000, "/warm")),
      );
      const failedWarm = warmResults.filter((r) => !r.ok).length;
      if (failedWarm > 0) {
        throw new Error(`${failedWarm}/${batch.length} clones failed /warm page fault`);
      }
    }

    // Wait for worker metrics to settle after clone warmup and capture pre-consolidation kernelStats
    await new Promise((r) => setTimeout(r, 4000));
    const snapBefore = await adapter.getSnapshot();
    const kernelBefore: Record<string, HostMemorySample["kernelStats"]> = {};
    for (const [w, s] of Object.entries(snapBefore.agentTelemetry)) {
      kernelBefore[w] = s.kernelStats;
    }

    // Continuous background HTTP probe across clones during live migration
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
        const res = await probeMachineHttp(client, target, 3000);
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
    const config: Partial<PackConfig> = {
      ...DEFAULT_PACK_CONFIG,
      heldStillAtMostMs: 1500,
      maxConcurrentMoves: 1,
      ...options.config,
    };
    const benchmark = await runBenchmark({
      adapter,
      mode: "live",
      config,
    });

    probing = false;
    await probeLoop;

    const snapAfter = await adapter.getSnapshot();
    const kernelAfter: Record<string, HostMemorySample["kernelStats"]> = {};
    for (const [w, s] of Object.entries(snapAfter.agentTelemetry)) {
      kernelAfter[w] = s.kernelStats;
    }

    latencies.sort((a, b) => a - b);
    const p95Idx = Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95));

    const sumKernel = (map: Record<string, HostMemorySample["kernelStats"]>) => {
      let inMemoryBytes = 0;
      let layers = 0;
      for (const k of Object.values(map)) {
        inMemoryBytes += k?.inMemoryBytes ?? 0;
        layers += k?.layers ?? 0;
      }
      return { inMemoryBytes, layers };
    };
    const kbTot = sumKernel(kernelBefore);
    const kaTot = sumKernel(kernelAfter);
    const kernelReclaimedBytes = Math.max(0, kbTot.inMemoryBytes - kaTot.inMemoryBytes);
    const kernelReclaimedPct =
      kbTot.inMemoryBytes > 0
        ? Number(((kernelReclaimedBytes / kbTot.inMemoryBytes) * 100).toFixed(1))
        : 0;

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
      kernelBefore,
      kernelAfter,
      kernelSummary: {
        inMemoryBeforeBytes: kbTot.inMemoryBytes,
        inMemoryAfterBytes: kaTot.inMemoryBytes,
        reclaimedBytes: kernelReclaimedBytes,
        reclaimedPct: kernelReclaimedPct,
        layersBefore: kbTot.layers,
        layersAfter: kaTot.layers,
      },
    };
  } finally {
    await adapter.close();
    await client.close();
  }
}

export function formatWorkloadReport(res: LiveWorkloadReport): string {
  const b = res.benchmark;
  const gib = (x: number) => `${(x / 1024 ** 3).toFixed(2)} GiB`;
  const lines = [
    `vx-pack live cluster workload report (${b.machinesCount} machines across ${b.workersCount} workers)`,
    `=====================================================================`,
    `Templates Captured  : ${res.createdPoints.length} | Clones Spawned: ${res.createdMachines.length}`,
    `Physical RAM in use : ${gib(b.before.totalMemoryInUseBytes)} -> ${gib(b.after.totalMemoryInUseBytes)} (reclaimed ${gib(b.ramReclaimedBytes)}, -${b.ramReclaimedPct}%)`,
    `Host swap (PutAway) : ${gib(b.before.totalMemoryPutAwayBytes)} -> ${gib(b.after.totalMemoryPutAwayBytes)}`,
    `Duplicated CoW Base : ${gib(b.before.totalDuplicatedBaseBytes)} -> ${gib(b.after.totalDuplicatedBaseBytes)} (-${b.fragmentationReductionPct}% frag)`,
    `CoW Sharing Ratio   : ${b.cowRatioBefore.toFixed(2)}x -> ${b.cowRatioAfter.toFixed(2)}x`,
    `Live-Move Pause     : p50=${b.heldStillP50Ms}ms | p95=${b.heldStillP95Ms}ms (${b.movesSucceeded}/${b.movesAttempted} moves ok)`,
    `Zero-Downtime Probe : ${res.probe.requestsOk}/${res.probe.requestsSent} HTTP OK | dropped=${res.probe.droppedRequests} | p95=${res.probe.p95LatencyMs}ms`,
  ];
  if (res.kernelSummary && res.kernelSummary.inMemoryBeforeBytes > 0) {
    lines.push(
      `Kernel CoW Memory   : ${gib(res.kernelSummary.inMemoryBeforeBytes)} -> ${gib(res.kernelSummary.inMemoryAfterBytes)} (reclaimed ${gib(res.kernelSummary.reclaimedBytes)}, -${res.kernelSummary.reclaimedPct}% | layers ${res.kernelSummary.layersBefore} -> ${res.kernelSummary.layersAfter})`,
    );
  }
  for (const w of Object.keys(res.kernelBefore)) {
    const kb = res.kernelBefore[w];
    const ka = res.kernelAfter[w];
    if (kb && ka) {
      lines.push(
        `Kernel (${w})   : inMemory=${gib(kb.inMemoryBytes ?? 0)} -> ${gib(ka.inMemoryBytes ?? 0)} | layers=${kb.layers ?? 0}->${ka.layers ?? 0} | regions=${kb.regions ?? 0}->${ka.regions ?? 0}`,
      );
    }
  }
  lines.push(`=====================================================================`);
  return lines.join("\n");
}

export { PackReconciler };
