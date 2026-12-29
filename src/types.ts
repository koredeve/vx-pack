export type NodeKind = "control" | "ingress" | "worker";
export type Membership = "serving" | "draining" | "drained";
export type Health = "alive" | "dead";
export type Architecture = "x86-64" | "arm64";
export type MachinePhase = "stopped" | "running" | "paused" | "hibernated";

export interface WorkerState {
  name: string;
  health: Health;
  membership: Membership;
  placement: "included" | "excluded";
  architecture: Architecture;
  cpus: number;
  memoryTotalBytes: number;
  memoryInUseBytes: number;
  memoryReclaimableBytes: number;
  memoryGivenBytes: number;
  memoryPutAwayBytes: number;
  putAwayRoomBytes: number;
  overcommit: number | "disabled";
  diskBytes: number;
  diskUsedBytes: number;
  diskCachedBytes: number;
  addresses: string[];
}

export interface MachineState {
  id: string;
  name?: string;
  phase: MachinePhase;
  wanted: MachinePhase;
  on: string;
  architecture: Architecture;
  cpus: number;
  memoryBytes: number;
  pointId?: string;
  bootDiskId?: string;
  labels: Record<string, string>;
  movingTo?: string;
  arrivingFrom?: string;
  calledOff?: {
    // virtax 0.1.26 added "run" to the called-off kinds; keep the union open to both.
    doing: "move" | "hibernation" | "start" | "run";
    why: string;
    at: string;
  };
}

export interface PointState {
  id: string;
  name?: string;
  ofMachineId: string;
  ready: boolean;
  failed?: string;
  architecture: Architecture;
  memoryBytes: number;
  pinnedOn: string[];
  labels: Record<string, string>;
}

export interface VmmProcessMemory {
  pid: number;
  machineId: string;
  rssBytes: number;
  pssBytes: number;
  sharedCleanBytes: number;
  sharedDirtyBytes: number;
  privateCleanBytes: number;
  privateDirtyBytes: number;
  swapBytes: number;
  swapPssBytes: number;
}

export interface HostMemorySample {
  workerName: string;
  sampledAt: string;
  memTotalBytes: number;
  memAvailableBytes: number;
  swapTotalBytes: number;
  swapFreeBytes: number;
  totalVmmRssBytes: number;
  totalVmmPssBytes: number;
  cowSavingsBytes: number;
  cowRatio: number;
  machines: Record<string, VmmProcessMemory>;
  kernelStats?: Record<string, number>;
}

export interface ClusterSnapshot {
  timestamp: string;
  workers: WorkerState[];
  machines: MachineState[];
  points: PointState[];
  agentTelemetry: Record<string, HostMemorySample>;
}

export interface PinAction {
  pointId: string;
  onWorkers: string[];
  reason: string;
}

export interface MoveAction {
  machineId: string;
  pointId?: string;
  fromWorker: string;
  toWorker: string;
  stage: "pressure-eviction" | "cow-consolidation";
  estimatedSavedBytes: number;
  estimatedPrivateDirtyBytes: number;
  heldStillAtMostMs: number;
  reason: string;
}

export interface ClusterMetricsSummary {
  workerCount: number;
  runningMachineCount: number;
  totalPhysicalMemoryBytes: number;
  totalMemoryInUseBytes: number;
  totalMemoryPutAwayBytes: number;
  totalDuplicatedBaseBytes: number;
  fragmentationScore: number;
  estimatedCowSavingsBytes: number;
  cowSharingRatio: number;
  perWorker: Record<
    string,
    {
      memoryInUseBytes: number;
      memoryTotalBytes: number;
      utilization: number;
      memoryPutAwayBytes: number;
      memoryGivenBytes: number;
      machineCount: number;
      distinctPoints: number;
      pointCounts: Record<string, number>;
    }
  >;
}

export interface PlacementPlan {
  timestamp: string;
  before: ClusterMetricsSummary;
  projectedAfter: ClusterMetricsSummary;
  estimatedRamSavedBytes: number;
  estimatedSwapReclaimedBytes: number;
  estimatedFragmentationReductionPct: number;
  pinActions: PinAction[];
  moveActions: MoveAction[];
  skipped: Array<{ machineId: string; reason: string }>;
}

export interface PackConfig {
  highWatermark: number;
  targetWatermark: number;
  minSavingsBytes: number;
  cooldownMs: number;
  callOffBackoffBaseMs: number;
  callOffBackoffMaxMs: number;
  heldStillAtMostMs: number;
  maxConcurrentMoves: number;
  defaultPrivateDirtyFraction: number;
  defaultPointBaseFraction: number;
}

export const DEFAULT_PACK_CONFIG: PackConfig = {
  highWatermark: 0.8,
  targetWatermark: 0.78,
  minSavingsBytes: 64 * 1024 * 1024, // 64 MiB hysteresis
  cooldownMs: 60_000,
  callOffBackoffBaseMs: 30_000,
  callOffBackoffMaxMs: 10 * 60_000,
  heldStillAtMostMs: 1500,
  maxConcurrentMoves: 2,
  defaultPrivateDirtyFraction: 0.2,
  defaultPointBaseFraction: 0.55,
};

export interface MoveTelemetryEvent {
  timestamp: string;
  machineId: string;
  fromWorker: string;
  toWorker: string;
  step: "preparing" | "copying-memory" | "switching-over" | "done" | "failed";
  round?: number;
  remainingBytes?: number;
  heldStillMs?: number;
  why?: string;
}

export interface ReconcileReport {
  timestamp: string;
  dryRun: boolean;
  plan: PlacementPlan;
  pinsApplied: number;
  movesAttempted: number;
  movesSucceeded: number;
  movesFailed: number;
  heldStillSamplesMs: number[];
  events: MoveTelemetryEvent[];
}
