import { EventEmitter } from "node:events";
import { resolveMachinePointId } from "../solver/optimizer.js";
import type {
  ClusterSnapshot,
  HostMemorySample,
  MachineState,
  MoveTelemetryEvent,
  PointState,
  VmmProcessMemory,
  WorkerState,
} from "../types.js";
import type { ClusterAdapter, ClusterEventNotice } from "./adapter.js";

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

export interface SimulatorOptions {
  workerCount?: number;
  workerMemoryGiB?: number;
  workerCpus?: number;
  machinesPerPoint?: number;
  /** Optional list of machine IDs that will simulate `machine-called-off` once. */
  callOffOnceIds?: string[];
  /** Delay per migration round in ms (0 for ultra-fast unit tests, >0 for live UI demos). */
  moveRoundDelayMs?: number;
}

interface SimPointSpec {
  id: string;
  name: string;
  baseSharedBytes: number;
  machineMemoryBytes: number;
  privateDirtyBytes: number;
}

const DEFAULT_POINT_SPECS: SimPointSpec[] = [
  {
    id: "pnt_pg17_warm_01",
    name: "postgres-17-warm-pool",
    baseSharedBytes: 4200 * MIB,
    machineMemoryBytes: 2 * GIB,
    privateDirtyBytes: 450 * MIB,
  },
  {
    id: "pnt_node24_ai_02",
    name: "agent-sandbox-node24",
    baseSharedBytes: 3600 * MIB,
    machineMemoryBytes: 2 * GIB,
    privateDirtyBytes: 400 * MIB,
  },
  {
    id: "pnt_py313_ml_03",
    name: "python-pytorch-warm",
    baseSharedBytes: 5200 * MIB,
    machineMemoryBytes: 2 * GIB,
    privateDirtyBytes: 550 * MIB,
  },
];

export class SimulatedClusterAdapter implements ClusterAdapter {
  private readonly workers = new Map<string, WorkerState>();
  private readonly machines = new Map<string, MachineState>();
  private readonly points = new Map<string, PointState>();
  private readonly pointBaseBytes = new Map<string, number>();
  private readonly privateDirtyBytes = new Map<string, number>();
  private readonly callOffPending = new Set<string>();
  private readonly emitter = new EventEmitter();
  private readonly moveRoundDelayMs: number;
  private eventSeq = 1;

  constructor(options: SimulatorOptions = {}) {
    const workerCount = options.workerCount ?? 2;
    const workerMemBytes = (options.workerMemoryGiB ?? 32) * GIB;
    const workerCpus = options.workerCpus ?? 16;
    const machinesPerPoint = options.machinesPerPoint ?? 12; // 36 total by default
    this.moveRoundDelayMs = options.moveRoundDelayMs ?? 20;

    for (const id of options.callOffOnceIds ?? []) {
      this.callOffPending.add(id);
    }

    for (let i = 1; i <= workerCount; i++) {
      const name = `worker-${i}`;
      this.workers.set(name, {
        name,
        health: "alive",
        membership: "serving",
        placement: "included",
        architecture: "x86-64",
        cpus: workerCpus,
        memoryTotalBytes: workerMemBytes,
        memoryInUseBytes: 0,
        memoryReclaimableBytes: 512 * MIB,
        memoryGivenBytes: 0,
        memoryPutAwayBytes: 0,
        putAwayRoomBytes: 16 * GIB,
        overcommit: 2,
        diskBytes: 200 * GIB,
        diskUsedBytes: 20 * GIB,
        diskCachedBytes: 4 * GIB,
        addresses: [`10.0.1.${10 + i}`],
      });
    }

    const workerNames = Array.from(this.workers.keys());

    // Create 3 Points and intentionally scatter clones round-robin like Virtax's least-given placer
    for (let pIdx = 0; pIdx < DEFAULT_POINT_SPECS.length; pIdx++) {
      const spec = DEFAULT_POINT_SPECS[pIdx]!;
      const originMachineId = `mch_tmpl_${pIdx + 1}`;
      this.points.set(spec.id, {
        id: spec.id,
        name: spec.name,
        ofMachineId: originMachineId,
        ready: true,
        architecture: "x86-64",
        memoryBytes: spec.machineMemoryBytes,
        pinnedOn: [...workerNames], // Initially pinned everywhere
        labels: { "vx-pack.role": "template" },
      });
      this.pointBaseBytes.set(spec.id, spec.baseSharedBytes);

      for (let k = 0; k < machinesPerPoint; k++) {
        const mIdx = pIdx * machinesPerPoint + k + 1;
        // Scatter round-robin across workers, with a realistic slight tilt on worker-1 to push swap
        const targetWorker =
          k % workerCount === 0
            ? workerNames[0]!
            : workerNames[(k + pIdx) % workerNames.length]!;
        const machineId = `mch_${spec.id.slice(4, 8)}_${String(mIdx).padStart(2, "0")}`;
        this.machines.set(machineId, {
          id: machineId,
          name: `${spec.name}-${k + 1}`,
          phase: "running",
          wanted: "running",
          on: targetWorker,
          architecture: "x86-64",
          cpus: 1,
          memoryBytes: spec.machineMemoryBytes,
          pointId: spec.id,
          labels: { "vx-pack.point": spec.id },
        });
        this.privateDirtyBytes.set(machineId, spec.privateDirtyBytes);
      }
    }

    // Add extra realistic workload on worker-1 to induce initial swap pressure if 2 workers
    if (workerCount >= 2 && machinesPerPoint >= 10) {
      for (let extra = 0; extra < 4; extra++) {
        const pid = DEFAULT_POINT_SPECS[2]!.id;
        const mId = `mch_burst_${extra + 1}`;
        this.machines.set(mId, {
          id: mId,
          name: `burst-ml-${extra + 1}`,
          phase: "running",
          wanted: "running",
          on: workerNames[0]!,
          architecture: "x86-64",
          cpus: 1,
          memoryBytes: DEFAULT_POINT_SPECS[2]!.machineMemoryBytes,
          pointId: pid,
          labels: { "vx-pack.point": pid },
        });
        this.privateDirtyBytes.set(mId, DEFAULT_POINT_SPECS[2]!.privateDirtyBytes);
      }
    }

    this.recomputeWorkerMemoryPhysics();
  }

  private recomputeWorkerMemoryPhysics(): void {
    for (const w of this.workers.values()) {
      const hosted = Array.from(this.machines.values()).filter(
        (m) => m.on === w.name && (m.phase === "running" || m.phase === "paused"),
      );

      let given = 0;
      let privSum = 0;
      const distinctPoints = new Set<string>();

      for (const m of hosted) {
        given += m.memoryBytes;
        privSum += this.privateDirtyBytes.get(m.id) ?? Math.round(m.memoryBytes * 0.2);
        const pid = resolveMachinePointId(m);
        if (pid) distinctPoints.add(pid);
      }

      let sharedSum = 0;
      for (const pid of distinctPoints) {
        sharedSum += this.pointBaseBytes.get(pid) ?? 512 * MIB;
      }

      // Include realistic baseline host + kernel overhead (1.2 GiB)
      const hostOverhead = 1200 * MIB;
      const totalUsed = hostOverhead + sharedSum + privSum;

      // Simulate Virtax memoryPutAway swap once worker exceeds 80% physical RAM
      const softCap = Math.round(w.memoryTotalBytes * 0.8);
      if (totalUsed > softCap) {
        w.memoryPutAwayBytes = totalUsed - softCap;
        w.memoryInUseBytes = totalUsed;
      } else {
        w.memoryPutAwayBytes = 0;
        w.memoryInUseBytes = totalUsed;
      }
      w.memoryGivenBytes = given;
    }
  }

  public async getSnapshot(): Promise<ClusterSnapshot> {
    this.recomputeWorkerMemoryPhysics();
    const agentTelemetry: Record<string, HostMemorySample> = {};

    for (const w of this.workers.values()) {
      const hosted = Array.from(this.machines.values()).filter(
        (m) => m.on === w.name && m.phase === "running",
      );
      const pointCounts = new Map<string, number>();
      for (const m of hosted) {
        const pid = resolveMachinePointId(m);
        if (pid) pointCounts.set(pid, (pointCounts.get(pid) ?? 0) + 1);
      }

      const procs: Record<string, VmmProcessMemory> = {};
      let totalVmmRssBytes = 0;
      let totalVmmPssBytes = 0;

      for (const m of hosted) {
        const pid = resolveMachinePointId(m);
        const shared = pid ? (this.pointBaseBytes.get(pid) ?? 256 * MIB) : 0;
        const count = pid ? (pointCounts.get(pid) ?? 1) : 1;
        const priv = this.privateDirtyBytes.get(m.id) ?? 128 * MIB;
        const rss = shared + priv;
        const pss = Math.round(shared / Math.max(1, count)) + priv;
        totalVmmRssBytes += rss;
        totalVmmPssBytes += pss;
        procs[m.id] = {
          pid: 10000 + Math.abs(m.id.split("").reduce((a, c) => a + c.charCodeAt(0), 0)),
          machineId: m.id,
          rssBytes: rss,
          pssBytes: pss,
          sharedCleanBytes: shared,
          sharedDirtyBytes: 0,
          privateCleanBytes: 16 * MIB,
          privateDirtyBytes: Math.max(0, priv - 16 * MIB),
          swapBytes: w.memoryPutAwayBytes > 0 ? Math.round(w.memoryPutAwayBytes / hosted.length) : 0,
          swapPssBytes: 0,
        };
      }

      agentTelemetry[w.name] = {
        workerName: w.name,
        sampledAt: new Date().toISOString(),
        memTotalBytes: w.memoryTotalBytes,
        memAvailableBytes: Math.max(0, w.memoryTotalBytes - w.memoryInUseBytes),
        swapTotalBytes: w.putAwayRoomBytes,
        swapFreeBytes: Math.max(0, w.putAwayRoomBytes - w.memoryPutAwayBytes),
        totalVmmRssBytes,
        totalVmmPssBytes,
        cowSavingsBytes: Math.max(0, totalVmmRssBytes - totalVmmPssBytes),
        cowRatio:
          totalVmmPssBytes > 0
            ? Number((totalVmmRssBytes / totalVmmPssBytes).toFixed(3))
            : 1,
        machines: procs,
      };
    }

    return {
      timestamp: new Date().toISOString(),
      workers: Array.from(this.workers.values()).map((w) => ({ ...w })),
      machines: Array.from(this.machines.values()).map((m) => ({
        ...m,
        labels: { ...m.labels },
      })),
      points: Array.from(this.points.values()).map((p) => ({
        ...p,
        pinnedOn: [...p.pinnedOn],
        labels: { ...p.labels },
      })),
      agentTelemetry,
    };
  }

  public async pinPoint(pointId: string, onWorkers: string[]): Promise<void> {
    const p = this.points.get(pointId);
    if (!p) throw new Error(`no-such-point: ${pointId}`);
    p.pinnedOn = [...onWorkers];
    this.emitEvent({ at: this.eventSeq++, what: "point-ready", pointId });
  }

  public async unpinPoint(pointId: string): Promise<void> {
    const p = this.points.get(pointId);
    if (!p) throw new Error(`no-such-point: ${pointId}`);
    p.pinnedOn = [];
  }

  public async moveMachine(
    machineId: string,
    toWorker: string,
    heldStillAtMostMs: number,
    onProgress?: (ev: MoveTelemetryEvent) => void,
  ): Promise<{ ok: boolean; heldStillMs?: number; why?: string }> {
    const machine = this.machines.get(machineId);
    if (!machine) return { ok: false, why: `no-such-machine: ${machineId}` };
    const target = this.workers.get(toWorker);
    if (!target || target.health !== "alive") {
      return { ok: false, why: `worker ${toWorker} unavailable` };
    }

    const fromWorker = machine.on;
    if (fromWorker === toWorker) return { ok: true, heldStillMs: 0 };

    machine.movingTo = toWorker;
    const priv = this.privateDirtyBytes.get(machineId) ?? 128 * MIB;

    const emitMove = (
      step: MoveTelemetryEvent["step"],
      extra: Partial<MoveTelemetryEvent> = {},
    ) => {
      onProgress?.({
        timestamp: new Date().toISOString(),
        machineId,
        fromWorker,
        toWorker,
        step,
        ...extra,
      });
    };

    const sleep = (ms: number) =>
      ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();

    emitMove("preparing");
    await sleep(this.moveRoundDelayMs);

    if (this.callOffPending.has(machineId)) {
      this.callOffPending.delete(machineId);
      machine.movingTo = undefined;
      const why = `held still exceeded ${heldStillAtMostMs}ms under dirty-page burst`;
      machine.calledOff = { doing: "move", why, at: new Date().toISOString() };
      emitMove("failed", { why });
      this.emitEvent({
        at: this.eventSeq++,
        what: "machine-called-off",
        machineId,
        why,
      });
      return { ok: false, why };
    }

    const rounds = [Math.round(priv * 0.75), Math.round(priv * 0.18), Math.round(priv * 0.02)];
    for (let r = 0; r < rounds.length; r++) {
      emitMove("copying-memory", { round: r, remainingBytes: rounds[r] });
      await sleep(this.moveRoundDelayMs);
    }

    const heldStillMs = Math.min(heldStillAtMostMs, 18 + (machineId.length % 15));
    emitMove("switching-over", { heldStillMs });
    await sleep(this.moveRoundDelayMs);

    machine.on = toWorker;
    machine.movingTo = undefined;
    machine.calledOff = undefined;
    this.recomputeWorkerMemoryPhysics();

    emitMove("done", { heldStillMs });
    this.emitEvent({
      at: this.eventSeq++,
      what: "machine-moved",
      machineId,
      nodeName: toWorker,
    });

    return { ok: true, heldStillMs };
  }

  public async watchEvents(
    onEvent: (event: ClusterEventNotice) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const handler = (ev: ClusterEventNotice) => onEvent(ev);
    this.emitter.on("event", handler);
    await new Promise<void>((resolve) => {
      if (signal.aborted) {
        this.emitter.off("event", handler);
        resolve();
        return;
      }
      signal.addEventListener(
        "abort",
        () => {
          this.emitter.off("event", handler);
          resolve();
        },
        { once: true },
      );
    });
  }

  private emitEvent(ev: ClusterEventNotice): void {
    this.emitter.emit("event", ev);
  }

  public async close(): Promise<void> {
    this.emitter.removeAllListeners();
  }
}
