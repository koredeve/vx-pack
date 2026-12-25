# `vx-pack` — CoW-Memory Affinity Placement & Live Defragmenter for Virtax

Virtax's core superpower is its Zig copy-on-write kernel module (`virtax_host`), which shares identical physical memory pages across microVMs booted or forked from the same `Point`.

However, Virtax's built-in cluster scheduler (`cluster/src/apply/place.rs`) places machines purely by lowest `memory_given / memory_total` ratio — scattering clones of the same `Point` evenly across workers. When clones scatter across multiple nodes, each worker has to fault in its own duplicate copy of the Point's shared memory pages, wasting gigabytes of physical RAM and triggering host swap (`memoryPutAway`).

```
  Stock Virtax Placement (least memory_given/total)          After vx-pack (CoW-Affinity + Selective Pin)
  ┌─────────────────────┐  ┌─────────────────────┐          ┌─────────────────────┐  ┌─────────────────────┐
  │ worker-1 (83%, SWAP)│  │ worker-2 (50.7%)    │          │ worker-1 (cool)     │  │ worker-2 (cool)     │
  │  [Pg][Pg][Ai][Py]   │  │  [Pg][Pg][Py][Py]   │   ===>   │  [Ai][Ai][Ai][Ai]   │  │  [Pg][Pg][Py][Py]   │
  │  3 Point bases in RAM│  │  2 Point bases in RAM│          │  1 Point base in RAM│  │  2 Point bases in RAM│
  └─────────────────────┘  └─────────────────────┘          └─────────────────────┘  └─────────────────────┘
```

**`vx-pack` closes both sides of the loop using stock Virtax primitives:**
1. **Host CoW Telemetry Agent (`vx-pack agent`):** Reads `/proc/<pid>/smaps_rollup` (including `/proc/<pid>/fd` fallback for spare VMMs) and `/proc/meminfo` on every Linux worker to measure true `RSS`, `PSS`, `Shared_Clean`, `Private_Dirty`, and CoW sharing ratio (`RSS / PSS`), exposing `/telemetry`, Prometheus `/metrics`, and Virtax-native `hostServiceRuntime().whoIs(ip)` via `/self`.
2. **Proactive Placement Plugin (`vx-pack place` & `POST /api/place`):** Scores eligible workers for new `Point` clones by CoW warm-page hit, selective pin affinity, swap avoidance, and headroom — plus `createPackedMachine()` TypeScript SDK helper.
3. **Two-Stage CoW-Affinity & Pressure Defragmenter (`src/solver/optimizer.ts`):**
   - **Stage A (Swap & Pressure Evacuation):** Evacuates VMs off any worker with `memoryPutAway > 0` or exceeding `highWatermark` (`80%`), preferring targets that already hold the VM's `Point`.
   - **Stage B (Bidirectional CoW Consolidation):** Consolidates fragmented `Point` clones onto home workers via bounded-concurrency live migrations (`machine.move({ to, heldStillAtMost })`) while strictly enforcing architecture, membership, overcommit, and target headroom constraints.
   - **Stage C (Selective Point Pinning):** Calls `point.pin(id, { on: [homeWorkers] })` so future clones from Virtax's native scheduler land directly on the consolidated worker without cold pool reads.
4. **Live Cluster Workload & Zero-Downtime Probe (`vx-pack workload`):** Boots real warm-RAM OCI microVMs, captures `Points`, spawns scattered clones, and continuously probes HTTP over `machine.tunnel()` during live migration to prove zero dropped requests.
5. **Live SSE Heatmap & Grafana Kit (`vx-pack daemon`, `deploy/`):** Real-time dark-mode SSE web UI on `:8090` with RAM trajectory sparkline, proactive placement tester, and importable Grafana dashboard ([deploy/grafana-vx-pack.json](deploy/grafana-vx-pack.json)).

---

## Quick Start

```bash
npm install
npm run build
npm test
```

### Run Local Multi-Node Simulation & Demo

```bash
# Run the 40-VM / 2-worker CoW consolidation benchmark
node dist/cli.js bench --sim

# Query proactive CoW-affinity placement for a Point
node dist/cli.js place --sim --point pnt_pg17_warm_01

# Run the paced demo walkthrough
./scripts/demo.sh --sim

# Start the live dashboard UI in simulator mode (http://127.0.0.1:8090)
node dist/cli.js daemon --sim --dry-run --port 8090
```

### Run Against a Live 2-Node Virtax Cluster

```bash
# 1. Render and deploy cluster.toml
NODE1_IP=1.2.3.4 NODE2_IP=5.6.7.8 ./deploy/setup-cluster.sh

# 2. Point vx-pack at the control plane API
export VIRTAX_API="https://api.your-cluster.example"
export VIRTAX_API_KEY="vxk_..."

# 3. Inspect, plan, apply, or run real warm-RAM workload + 0-drop HTTP probe
node dist/cli.js status
node dist/cli.js workload --templates 3 --clones-per-template 6 --warm-mib 192
node dist/cli.js daemon --port 8090
```
