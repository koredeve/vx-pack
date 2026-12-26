import {
  connect,
  id as vxId,
  type Client,
  type Disk,
  type Machine,
  type Node,
  type Point,
} from "virtax";
import type {
  ClusterSnapshot,
  HostMemorySample,
  MachineState,
  MoveTelemetryEvent,
  PointState,
  WorkerState,
} from "../types.js";
import type { ClusterAdapter, ClusterEventNotice } from "./adapter.js";

export interface RealAdapterOptions {
  endpoint?: string;
  apiKey?: string;
  agentPort?: number;
  /** Optional explicit map of worker name -> agent URL (e.g. http://10.0.0.2:9108) */
  agentUrls?: Record<string, string>;
}

/** Host part of a worker address for the agent URL: strips scheme/port, brackets IPv6. */
export function agentHostOf(addr: string): string {
  const s = addr.trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  const bracketed = /^\[([^\]]+)\]/.exec(s);
  if (bracketed) return `[${bracketed[1]}]`;
  const colons = (s.match(/:/g) ?? []).length;
  if (colons > 1) return `[${s}]`; // raw IPv6
  return colons === 1 ? s.slice(0, s.indexOf(":")) : s;
}

export class RealVirtaxAdapter implements ClusterAdapter {
  private readonly client: Client;
  private readonly agentPort: number;
  private readonly agentUrls: Record<string, string>;
  private readonly diskPointCache = new Map<string, string>();

  private constructor(
    client: Client,
    agentPort: number,
    agentUrls: Record<string, string>,
  ) {
    this.client = client;
    this.agentPort = agentPort;
    this.agentUrls = agentUrls;
  }

  public static async connect(options: RealAdapterOptions = {}): Promise<RealVirtaxAdapter> {
    const client = await connect({
      endpoint: options.endpoint,
      apiKey: options.apiKey,
    });
    return new RealVirtaxAdapter(
      client,
      options.agentPort ?? 9108,
      options.agentUrls ?? {},
    );
  }

  private mapWorker(n: Node): WorkerState {
    return {
      name: n.name,
      health: n.health ?? "alive",
      membership: n.membership ?? "serving",
      placement: n.placement ?? "included",
      architecture: n.has?.architecture ?? n.architecture ?? "x86-64",
      cpus: n.cpus ?? n.usage?.cpu ?? 0,
      memoryTotalBytes: n.memoryTotal ?? n.usage?.memoryTotal ?? 0,
      memoryInUseBytes: n.memoryInUse ?? n.usage?.memory ?? 0,
      memoryReclaimableBytes: n.memoryReclaimable ?? 0,
      memoryGivenBytes: n.memoryGiven ?? 0,
      memoryPutAwayBytes: n.memoryPutAway ?? 0,
      putAwayRoomBytes: n.putAwayRoom ?? 0,
      overcommit: n.overcommit ?? 2,
      diskBytes: n.disk ?? 0,
      diskUsedBytes: n.diskUsed ?? 0,
      diskCachedBytes: n.diskCached ?? 0,
      addresses: [...new Set([n.at, ...(n.addresses ?? [])].filter((v): v is string => Boolean(v)))],
    };
  }

  private mapPoint(p: Point): PointState {
    return {
      id: p.id,
      name: p.name,
      ofMachineId: p.of,
      ready: p.ready,
      failed: p.failed,
      architecture: p.needs.architecture,
      memoryBytes: p.shape.memory,
      pinnedOn: [...(p.pinned?.to ?? p.pinned?.on ?? [])],
      labels: { ...(p.labels ?? {}) },
    };
  }

  private mapMachine(m: Machine, disksById: Map<string, Disk>): MachineState {
    const bootBlock = m.devices.find((d) => d.kind === "block" && d.boot);
    const bootDiskId = bootBlock?.kind === "block" ? bootBlock.disk : undefined;

    let pointId = m.labels?.["vx-pack.point"] ?? m.labels?.["point"];
    if (!pointId && bootDiskId) {
      pointId = this.diskPointCache.get(bootDiskId);
      if (!pointId) {
        const disk = disksById.get(bootDiskId);
        if (disk?.from && "point" in disk.from) {
          pointId = disk.from.point;
          this.diskPointCache.set(bootDiskId, pointId);
        }
      }
    }

    return {
      id: m.id,
      name: m.name,
      phase: m.phase,
      wanted: m.wanted,
      on: m.on,
      architecture: m.needs.architecture,
      cpus: m.cpus,
      memoryBytes: m.memory,
      pointId,
      bootDiskId,
      labels: { ...(m.labels ?? {}) },
      movingTo: m.moving,
      arrivingFrom: m.arriving?.from,
      calledOff: m.calledOff
        ? {
            doing: m.calledOff.doing,
            why: m.calledOff.why,
            at: m.calledOff.at.toISOString(),
          }
        : undefined,
    };
  }

  public async getAgentTelemetry(
    workerName: string,
    workerAddresses?: string[],
  ): Promise<HostMemorySample | undefined> {
    const explicit = this.agentUrls[workerName];
    const candidateHosts = explicit
      ? [explicit]
      : (workerAddresses ?? []).map((addr) => {
          return `http://${agentHostOf(addr)}:${this.agentPort}`;
        });

    for (const base of candidateHosts) {
      try {
        const res = await fetch(`${base.replace(/\/$/, "")}/telemetry`, {
          signal: AbortSignal.timeout(1500),
        });
        if (res.ok) {
          return (await res.json()) as HostMemorySample;
        }
      } catch {
        // Worker agent unreachable; fall back cleanly to cluster-reported metrics
      }
    }
    return undefined;
  }

  public async getSnapshot(): Promise<ClusterSnapshot> {
    const [nodes, machines, points, disks] = await Promise.all([
      this.client.node.list({ kind: "worker" }),
      this.client.machine.list(),
      this.client.point.list(),
      this.client.disk.list(),
    ]);

    const disksById = new Map<string, Disk>(disks.map((d) => [d.id, d]));
    const workers = nodes.map((n) => this.mapWorker(n));

    const agentTelemetry: Record<string, HostMemorySample> = {};
    await Promise.all(
      workers.map(async (w) => {
        const sample = await this.getAgentTelemetry(w.name, w.addresses);
        if (sample) agentTelemetry[w.name] = sample;
      }),
    );

    return {
      timestamp: new Date().toISOString(),
      workers,
      machines: machines.map((m) => this.mapMachine(m, disksById)),
      points: points.map((p) => this.mapPoint(p)),
      agentTelemetry,
    };
  }

  public async pinPoint(pointId: string, onWorkers: string[]): Promise<void> {
    await this.client.point.pin(vxId.point(pointId), { on: onWorkers });
  }

  public async unpinPoint(pointId: string): Promise<void> {
    await this.client.point.unpin(vxId.point(pointId));
  }

  public async moveMachine(
    machineId: string,
    toWorker: string,
    heldStillAtMostMs: number,
    onProgress?: (ev: MoveTelemetryEvent) => void,
  ): Promise<{ ok: boolean; heldStillMs?: number; why?: string }> {
    const mRef = vxId.machine(machineId);
    const current = await this.client.machine.get(mRef);
    const fromWorker = current.on;
    if (fromWorker === toWorker) return { ok: true, heldStillMs: 0 };

    await this.client.machine.move(mRef, {
      to: toWorker,
      heldStillAtMost: heldStillAtMostMs,
    });

    let observedHeldStill: number | undefined;
    let finalStep: string | undefined;
    let finalWhy: string | undefined;

    let sawEvents = false;
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        for await (const p of this.client.machine.moving(mRef)) {
          sawEvents = true;
          if (typeof p.heldStill === "number") observedHeldStill = p.heldStill;
          finalStep = p.step;
          if (p.why) finalWhy = p.why;
          onProgress?.({
            timestamp: new Date().toISOString(),
            machineId,
            fromWorker: p.from,
            toWorker: p.to,
            step: p.step,
            round: p.round,
            remainingBytes: p.remaining,
            heldStillMs: p.heldStill,
            why: p.why,
          });
        }
        break;
      } catch {
        // Retry briefly if moving() stream is not yet ready right after move();
        // once events arrive or a terminal step is seen, exit instead of re-reading.
        if (sawEvents || finalStep === "done" || finalStep === "failed") break;
        await new Promise((r) => setTimeout(r, 60));
      }
    }

    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const m = await this.client.machine.get(mRef);
      if (m.calledOff?.doing === "move") {
        return { ok: false, why: m.calledOff.why };
      }
      if (!m.moving && !m.arriving) {
        if (m.on === toWorker) {
          return { ok: true, heldStillMs: observedHeldStill };
        }
        return { ok: false, why: finalWhy ?? `machine stayed on ${m.on}` };
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    if (finalStep === "failed") {
      return { ok: false, why: finalWhy ?? "move failed" };
    }
    return { ok: false, why: finalWhy ?? "timed out waiting for machine arrival" };
  }

  public async watchEvents(
    onEvent: (event: ClusterEventNotice) => void,
    signal: AbortSignal,
  ): Promise<void> {
    for await (const ev of this.client.events.watch({ signal })) {
      const notice: ClusterEventNotice = {
        at: ev.at,
        what: ev.what,
        machineId: "machine" in ev ? ev.machine : undefined,
        pointId: "point" in ev ? ev.point : undefined,
        nodeName: "node" in ev ? ev.node : undefined,
        why: "why" in ev ? ev.why : undefined,
      };
      onEvent(notice);
    }
  }

  public async close(): Promise<void> {
    await this.client.close();
  }
}
