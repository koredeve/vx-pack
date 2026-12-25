import type {
  ClusterSnapshot,
  HostMemorySample,
  MoveTelemetryEvent,
} from "../types.js";

export interface ClusterEventNotice {
  at: number;
  what: string;
  machineId?: string;
  pointId?: string;
  nodeName?: string;
  why?: string;
}

export interface ClusterAdapter {
  getSnapshot(): Promise<ClusterSnapshot>;
  pinPoint(pointId: string, onWorkers: string[]): Promise<void>;
  unpinPoint(pointId: string): Promise<void>;
  moveMachine(
    machineId: string,
    toWorker: string,
    heldStillAtMostMs: number,
    onProgress?: (ev: MoveTelemetryEvent) => void,
  ): Promise<{ ok: boolean; heldStillMs?: number; why?: string }>;
  watchEvents(
    onEvent: (event: ClusterEventNotice) => void,
    signal: AbortSignal,
  ): Promise<void>;
  getAgentTelemetry?(workerName: string): Promise<HostMemorySample | undefined>;
  close(): Promise<void>;
}
