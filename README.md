# `vx-pack` — CoW-Memory Affinity Placement & Live Defragmenter for Virtax

> **Virtax Holiday Hackathon Entry (`Team Kelight`)** · **[Watch Demo Video (MP4)](https://github.com/koredeve/vx-pack/releases/download/v0.5.0/vx-pack-demo.mp4)**

Virtax's kernel module (`virtax_host`) shares identical read-only physical memory pages copy-on-write (CoW) across microVMs forked from the same `Point`.

However, Virtax's stock scheduler ([`cluster/src/apply/place.rs`](https://github.com/boxd-sh/virtax)) places new machines strictly by lowest `memory_given / memory_total` ratio — scattering clones from the same `Point` evenly across workers. Each node then faults its own duplicate copy of the `Point`'s CoW base pages into physical RAM, wasting gigabytes of memory and accelerating host swap (`memoryPutAway`).

```
  Stock Virtax Placement (least memory_given/total)          After vx-pack (CoW-Affinity + Selective Pin)
  ┌─────────────────────┐  ┌─────────────────────┐          ┌─────────────────────┐  ┌─────────────────────┐
  │ worker-1 (2.71 GiB) │  │ worker-2 (2.71 GiB) │          │ worker-1 (0.92 GiB) │  │ worker-2 (1.84 GiB) │
  │  [P1][P1][P2][P2]   │  │  [P1][P1][P2][P2]   │   ===>   │  [P3][P3][P3][P3]   │  │  [P1][P1][P1][P1]   │
  │  [P3][P3] · 9 layers│  │  [P3][P3] · 9 layers│          │  1 Point · 5 layers │  │  [P2][P2][P2][P2]   │
  └─────────────────────┘  └─────────────────────┘          └─────────────────────┘  └─────────────────────┘
```

---

## Verified Live 2-Worker Virtax `0.1.21` Benchmark

Measured on a live 2-worker Virtax `0.1.21` cluster (`worker-1`, `worker-2` on x86-64 Ubuntu 24.04 + `virtax_host` DKMS ABI 2 + `512 GiB` S3 shared pool), running **12 OCI microVMs** (`1.5 GiB` RAM each, `768 MiB` faulted CoW base) cloned across **3 warm Points** ([`benchmarks/live-2node-fra.json`](benchmarks/live-2node-fra.json), [`benchmarks/live-cluster-transcript.txt`](benchmarks/live-cluster-transcript.txt)):

| Metric | Before (`vx` Stock) | After (`vx-pack`) | Delta |
| :--- | :--- | :--- | :--- |
| **Kernel CoW Memory** (`/dev/virtax-control`) | `5.43 GiB` (`5,829,005,312 B`) | `2.76 GiB` (`2,963,836,928 B`) | **`-49.2%` (`2.67 GiB` reclaimed)** |
| **Per-Worker Kernel CoW RAM** | `2.71 GiB` (`w1`) + `2.71 GiB` (`w2`) | `0.92 GiB` (`w1`) + `1.84 GiB` (`w2`) | `18 -> 15` CoW layers |
| **Duplicated CoW Base / Fragmentation** | `2.48 GiB` (`Frag: 1`, all 3 Points split) | `0.00 GiB` (`Frag: 0`, 100% colocated) | **`-100%` fragmentation** |
| **Host `smaps_rollup` CoW Sharing** | Scattered across nodes | `2.35 GiB` saved (`2.01x` RSS/PSS) | `2.004x` (`w1`) · `2.011x` (`w2`) |
| **Live Migrations & Pins** | — | `6/6` moves ok (`0` failed), `3` pins | `17.9s` wall time |
| **Zero-Downtime HTTP Tunnel Probe** | — | **`63/63` HTTP 200 OK** | **`0` dropped**, `p95 = 120.2 ms` |

> **Kernel & Measurement Notes:** In the live 2-worker topology, `ctl-0` and the MinIO S3 backing store co-resided on `worker-1`, while `smaps_rollup` only accounts lazy VMA faults — hence `/dev/virtax-control` kernel ioctl stats capture all 15 active CoW memory layers directly, and live migrations complete with `<1 ms` read-only pre-copy switchover.

---

## Live Cluster Dashboard Screenshots

### 1. Fragmented Before State (Scattered Clones Across `worker-1` & `worker-2`)
![Fragmented Live Cluster](assets/live-dashboard-fragmented.png)

### 2. Consolidated After State (100% Point-Colocated, `-49.2%` Kernel CoW RAM, `2.01x` Sharing)
![Consolidated Live Cluster](assets/live-dashboard-consolidated.png)

### 3. Proactive CoW-Affinity Placement Plugin (`POST /api/place` & `vx-pack place`)
![Proactive CoW Placement](assets/live-dashboard-place.png)

---

## What Is New & How It Works Under the Hood

1. **Dual-Layer Linux Host Telemetry Agent (`src/agent/smaps.ts`, `src/agent/server.ts`):**
   - Queries **`/dev/virtax-control`** directly via Linux `ioctl` to read kernel-level `inMemoryBytes`, `putAwayBytes`, `putAwayRoomBytes`, active CoW `layers`, and `regions` (even when `virtax_host` inserts pages via custom `vmf_insert_page_mkwrite` mappings).
   - Parses `/proc/<pid>/smaps_rollup`, `/proc/meminfo`, and `/proc/<pid>/cmdline` (strictly separating `virtax-vmm` processes from `virtax-worker`) to report `RSS`, `PSS`, `Shared_Clean`, `Private_Dirty`, CoW savings, and Prometheus `/metrics`.
   - Supports `--host-service` mode using Virtax's native `hostServiceRuntime().whoIs(ip)` SDK inside VMs.
2. **Two-Stage CoW-Affinity & Swap Defragmenter (`src/solver/optimizer.ts`):**
   - **Stage A (Pressure & Swap Evacuation):** Prioritizes moving VMs off any worker with `memoryPutAway > 0` or utilization above `highWatermark` (`80%`), preferring destinations that already hold siblings from the same `Point`.
   - **Stage B (Bidirectional CoW Consolidation):** Selects high-density home workers for fragmented `Point`s and orchestrates bounded-concurrency live migrations (`client.machine.move({ to, heldStillAtMost })`) with exponential backoff on called-off moves while strictly enforcing architecture, membership, overcommit, and headroom guards.
   - **Stage C (Selective `point.pin()`):** Pins consolidated `Point`s exclusively onto their home workers so Virtax's native placement keeps subsequent clones CoW-colocated without cold S3/NVMe pulls.
3. **Proactive Placement Engine (`src/solver/placer.ts`, `vx-pack place`, `POST /api/place`):**
   - Scores candidate workers for new clones by CoW warm-page hit, selective pin affinity, swap avoidance, and memory headroom, plus a drop-in `createPackedMachine()` TypeScript SDK helper.
4. **Live Workload & Zero-Downtime Tunnel Verifier (`src/bench/workload.ts`):**
   - Creates warm-RAM OCI templates, captures `Points`, spawns scattered clones (intentionally without `on:` to trigger stock Virtax scattering), synchronously faults read-only pages via `/warm`, and continuously sends HTTP probes over `client.machine.tunnel()` throughout live consolidation.
5. **Real-Time SSE Heatmap & Grafana Dashboard (`src/ui/dashboard.ts`, `deploy/grafana-vx-pack.json`):**
   - Dark-mode SSE web UI on `:8090` with per-worker CoW point pills, kernel CoW memory breakdown, RAM trajectory SVG sparkline, and one-click placement simulation.

---

## How to Run

### Prerequisites
- Node.js `>= 22`
- TypeScript build + unit/integration test suite (no cluster required):

```bash
npm install
npm run build
npm test
```

### Run Local Multi-Node Simulator & Interactive UI

```bash
# Run the 40-VM / 2-worker CoW consolidation simulator benchmark
node dist/cli.js bench --sim

# Query proactive CoW-affinity placement for a Point
node dist/cli.js place --sim --point pnt_pg17_warm_01

# Run the paced CLI demo walkthrough
./scripts/demo.sh --sim

# Start the live dashboard UI in simulator mode (http://127.0.0.1:8090)
node dist/cli.js daemon --sim --dry-run --port 8090
```

### Run Against a Live Multi-Worker Virtax Cluster

```bash
# 1. Start vx-pack-agent on each worker (systemd unit or container)
node dist/cli.js agent --port 9108 --worker worker-1

# 2. Point vx-pack at your Virtax control plane API
export VIRTAX_API="10.99.0.10"
export VIRTAX_API_KEY="vxk_..."

# 3. Inspect live CoW fragmentation, query placement, or run the live benchmark
node dist/cli.js status
node dist/cli.js place --point <pnt_id>
node dist/cli.js workload --templates 3 --clones-per-template 4 --memory-mib 1536 --warm-mib 768
node dist/cli.js daemon --port 8090
```

---

## Project Layout

- `src/agent/` — Linux host telemetry agent (`/dev/virtax-control` ioctl + `/proc/<pid>/smaps_rollup` + Prometheus `/metrics` + `hostServiceRuntime`)
- `src/solver/` — Two-stage CoW defragmenter (`optimizer.ts`) and proactive clone placer (`placer.ts`)
- `src/virtax/` — Live `virtax@^0.1.21` SDK adapter (`real-adapter.ts`) and multi-node simulator (`simulator.ts`)
- `src/daemon/` — Event-driven reconciler (`reconciler.ts`) with exponential backoff
- `src/ui/` — Real-time SSE web dashboard (`dashboard.ts`)
- `src/bench/` — Reproducible simulator (`runner.ts`) and live cluster warmup + zero-drop probe harness (`workload.ts`)
- `benchmarks/` — Raw JSON report (`live-2node-fra.json`) and verbatim cluster transcript (`live-cluster-transcript.txt`)
- `deploy/` — `cluster.toml.tmpl`, `setup-cluster.sh`, `grafana-vx-pack.json`, `Dockerfile.agent`
- `tests/` — 15 unit & integration tests covering telemetry parsing, solver stages, cooldown backoff, placement scoring, and HTTP/SSE endpoints
