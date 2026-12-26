import { EventEmitter } from "node:events";
import { buildPlacementPlan, CooldownTracker } from "../solver/optimizer.js";
import {
  DEFAULT_PACK_CONFIG,
  type ClusterSnapshot,
  type MoveTelemetryEvent,
  type PackConfig,
  type ReconcileReport,
} from "../types.js";
import type { ClusterAdapter } from "../virtax/adapter.js";

export interface ReconcilerOptions {
  dryRun?: boolean;
  config?: Partial<PackConfig>;
  reconcileIntervalMs?: number;
}

export class PackReconciler extends EventEmitter {
  private readonly adapter: ClusterAdapter;
  private readonly config: PackConfig;
  private readonly tracker = new CooldownTracker();
  private readonly dryRun: boolean;
  private readonly reconcileIntervalMs: number;

  private lastReport?: ReconcileReport;
  private lastSnapshot?: ClusterSnapshot;
  private runningLoop = false;
  private inFlight?: Promise<ReconcileReport>;
  private inFlightDryRun?: boolean;
  private abortController?: AbortController;
  private timer?: NodeJS.Timeout;
  private debounce?: NodeJS.Timeout;

  constructor(adapter: ClusterAdapter, options: ReconcilerOptions = {}) {
    super();
    this.adapter = adapter;
    this.config = { ...DEFAULT_PACK_CONFIG, ...options.config };
    this.dryRun = options.dryRun ?? false;
    this.reconcileIntervalMs = options.reconcileIntervalMs ?? 15_000;
  }

  public getLatestState(): {
    snapshot?: ClusterSnapshot;
    report?: ReconcileReport;
    dryRun: boolean;
    config: PackConfig;
  } {
    return {
      snapshot: this.lastSnapshot,
      report: this.lastReport,
      dryRun: this.dryRun,
      config: this.config,
    };
  }

  public async reconcileOnce(overrideDryRun?: boolean): Promise<ReconcileReport> {
    const isDry = overrideDryRun ?? this.dryRun;
    while (this.inFlight) {
      if (this.inFlightDryRun === isDry) {
        return this.inFlight;
      }
      await this.inFlight;
    }

    this.inFlightDryRun = isDry;
    const promise = this.executeReconcile(isDry).finally(() => {
      if (this.inFlight === promise) {
        this.inFlight = undefined;
        this.inFlightDryRun = undefined;
      }
    });
    this.inFlight = promise;
    return promise;
  }

  private async executeReconcile(isDry: boolean): Promise<ReconcileReport> {
    const snapshot = await this.adapter.getSnapshot();
    this.lastSnapshot = snapshot;
    const plan = buildPlacementPlan(snapshot, this.config, this.tracker);

    const events: MoveTelemetryEvent[] = [];
    const heldStillSamplesMs: number[] = [];
    let pinsApplied = 0;
    let movesAttempted = 0;
    let movesSucceeded = 0;
    let movesFailed = 0;

    if (!isDry) {
      // Execute moves in bounded concurrency batches first so selective pins reflect
      // post-migration state rather than blocking/pre-pinning an unfinished layout.
      const queue = [...plan.moveActions];
      const runWorker = async () => {
        while (queue.length > 0) {
          const action = queue.shift();
          if (!action) break;
          movesAttempted++;

          const res = await this.adapter.moveMachine(
            action.machineId,
            action.toWorker,
            action.heldStillAtMostMs,
            (ev) => {
              events.push(ev);
              this.emit("move-progress", ev);
            },
          );

          if (res.ok) {
            movesSucceeded++;
            this.tracker.recordMoveSuccess(action.machineId);
            if (res.heldStillMs !== undefined) {
              heldStillSamplesMs.push(res.heldStillMs);
            }
          } else {
            movesFailed++;
            this.tracker.recordMoveCalledOff(action.machineId, this.config);
          }
        }
      };

      const workers = Array.from(
        { length: Math.min(this.config.maxConcurrentMoves, Math.max(1, queue.length)) },
        () => runWorker(),
      );
      await Promise.all(workers);

      // Refresh post-migration snapshot and apply pins against actual machine placement.
      this.lastSnapshot = await this.adapter.getSnapshot();
      const postPlan =
        plan.moveActions.length > 0
          ? buildPlacementPlan(this.lastSnapshot, this.config, this.tracker)
          : plan;

      for (const pin of postPlan.pinActions) {
        try {
          await this.adapter.pinPoint(pin.pointId, pin.onWorkers);
          pinsApplied++;
        } catch (err) {
          this.emit("log", `pin failed for ${pin.pointId}: ${(err as Error).message}`);
        }
      }
    }

    const report: ReconcileReport = {
      timestamp: new Date().toISOString(),
      dryRun: isDry,
      plan,
      pinsApplied,
      movesAttempted,
      movesSucceeded,
      movesFailed,
      heldStillSamplesMs,
      events,
    };

    this.lastReport = report;
    this.emit("reconciled", report);
    return report;
  }

  public start(): void {
    if (this.runningLoop) return;
    this.runningLoop = true;
    this.abortController = new AbortController();

    void this.reconcileOnce().catch((err) => {
      this.emit("error", err);
    });

    this.timer = setInterval(() => {
      void this.reconcileOnce().catch((err) => this.emit("error", err));
    }, this.reconcileIntervalMs);

    void this.adapter
      .watchEvents((ev) => {
        if (
          ev.what === "machine-created" ||
          ev.what === "point-ready" ||
          ev.what === "node-health" ||
          ev.what === "node-joined"
        ) {
          if (this.debounce) clearTimeout(this.debounce);
          this.debounce = setTimeout(() => {
            this.debounce = undefined;
            if (!this.runningLoop) return;
            void this.reconcileOnce().catch((err) => this.emit("error", err));
          }, 1000);
        }
      }, this.abortController.signal)
      .catch(() => {
        // Watch exits when stopped
      });
  }

  public async stop(): Promise<void> {
    this.runningLoop = false;
    if (this.timer) clearInterval(this.timer);
    if (this.debounce) clearTimeout(this.debounce);
    this.timer = undefined;
    this.debounce = undefined;
    this.abortController?.abort();
    // Let an in-flight reconcile (and its migrations) settle before closing the client.
    if (this.inFlight) await this.inFlight.catch(() => undefined);
    await this.adapter.close();
  }
}
