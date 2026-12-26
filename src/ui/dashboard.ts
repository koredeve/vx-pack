import http from "node:http";
import type { PackReconciler } from "../daemon/reconciler.js";
import { resolveMachinePointId } from "../solver/optimizer.js";
import { choosePlacement, type PlacementRequest } from "../solver/placer.js";
import type { MoveTelemetryEvent, ReconcileReport } from "../types.js";

const HTML_DASHBOARD = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>vx-pack · Virtax CoW Affinity & Defragmenter</title>
  <style>
    :root {
      --bg: #0b0e14;
      --panel: #121722;
      --border: #232b3b;
      --text: #e6edf3;
      --muted: #8b949e;
      --accent: #3fb950;
      --blue: #58a6ff;
      --amber: #d29922;
      --red: #f85149;
      --purple: #bc8cff;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      background: var(--bg);
      color: var(--text);
      padding: 20px;
    }
    header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      border-bottom: 1px solid var(--border);
      padding-bottom: 14px;
      margin-bottom: 18px;
      gap: 12px;
      flex-wrap: wrap;
    }
    .title { font-size: 18px; font-weight: 700; letter-spacing: -0.02em; }
    .subtitle { color: var(--muted); font-size: 12px; margin-top: 4px; }
    .controls { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
    button {
      background: #1f6feb;
      color: white;
      border: 0;
      border-radius: 6px;
      padding: 8px 14px;
      font-family: inherit;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    button:hover { background: #388bfd; }
    button.secondary { background: #21262d; border: 1px solid var(--border); }
    button.secondary:hover { background: #30363d; }
    select, input {
      background: #090c10;
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 7px 10px;
      font-family: inherit;
      font-size: 12px;
    }
    .kpis {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 12px;
      margin-bottom: 18px;
    }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 14px;
    }
    .kpi-label { color: var(--muted); font-size: 11px; text-transform: uppercase; }
    .kpi-val { font-size: 22px; font-weight: 700; margin-top: 6px; }
    .kpi-sub { font-size: 11px; color: var(--muted); margin-top: 4px; }
    .good { color: var(--accent); }
    .warn { color: var(--amber); }
    .bad { color: var(--red); }
    .grid {
      display: grid;
      grid-template-columns: 1.5fr 1fr;
      gap: 16px;
    }
    @media (max-width: 960px) { .grid { grid-template-columns: 1fr; } }
    .worker {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 14px;
      margin-bottom: 12px;
    }
    .worker-head {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      margin-bottom: 8px;
    }
    .bar-bg {
      height: 12px;
      background: #1b2230;
      border-radius: 6px;
      overflow: hidden;
      display: flex;
      margin-bottom: 10px;
    }
    .bar-inuse { background: var(--blue); height: 100%; transition: width 0.25s; }
    .bar-swap { background: var(--red); height: 100%; transition: width 0.25s; }
    .vms { display: flex; flex-wrap: wrap; gap: 6px; }
    .vm {
      font-size: 11px;
      padding: 4px 8px;
      border-radius: 5px;
      border: 1px solid var(--border);
      background: #161d2b;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
    .log {
      height: 300px;
      overflow-y: auto;
      font-size: 11px;
      line-height: 1.55;
      background: #090c10;
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 10px;
    }
    .log-row { border-bottom: 1px dashed #1b2230; padding: 3px 0; }
    .pill {
      display: inline-block;
      padding: 1px 6px;
      border-radius: 4px;
      font-size: 10px;
      background: #21262d;
      color: var(--text);
    }
    .spark-wrap {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px 14px;
      margin-bottom: 12px;
    }
    .place-box {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px 14px;
      margin-top: 12px;
      font-size: 12px;
    }
  </style>
</head>
<body>
  <header>
    <div>
      <div class="title">vx-pack · Virtax CoW-Memory Affinity & Live Defragmenter</div>
      <div class="subtitle" id="meta">Connecting to cluster stream...</div>
    </div>
    <div class="controls">
      <button class="secondary" onclick="runPlan(true)">Dry-Run Plan</button>
      <button onclick="runPlan(false)">Pack & Consolidate Now</button>
    </div>
  </header>

  <section class="kpis" id="kpis"></section>

  <div class="grid">
    <div>
      <div class="spark-wrap">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
          <span class="kpi-label">Cluster Physical RAM Trajectory (GiB)</span>
          <span class="kpi-sub" id="spark-meta">waiting for samples...</span>
        </div>
        <svg id="spark" viewBox="0 0 600 72" width="100%" height="72" style="display:block"></svg>
      </div>
      <h3 style="margin: 0 0 10px; font-size: 13px; color: var(--muted);">WORKERS & CoW POINT LOCALITY</h3>
      <div id="workers"></div>
    </div>
    <div>
      <h3 style="margin: 0 0 10px; font-size: 13px; color: var(--muted);">LIVE MIGRATION & PINNING STREAM</h3>
      <div class="log" id="log"></div>
      <div class="place-box">
        <div class="kpi-label" style="margin-bottom:8px">Proactive Placement Plugin (POST /api/place)</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px">
          <select id="place-point"></select>
          <button class="secondary" onclick="testPlace()">Simulate New Clone</button>
        </div>
        <div id="place-out" style="color:var(--muted)">Select a Point to test CoW-affinity placement.</div>
      </div>
    </div>
  </div>

  <script>
    const PALETTE = ["#58a6ff", "#3fb950", "#bc8cff", "#d29922", "#ff7b72", "#79c0ff"];
    const pointColors = new Map();
    const ramHistory = [];

    function colorFor(pid) {
      if (!pid) return "#6e7681";
      if (!pointColors.has(pid)) pointColors.set(pid, PALETTE[pointColors.size % PALETTE.length]);
      return pointColors.get(pid);
    }
    function fmtGiB(bytes) {
      return (bytes / (1024 ** 3)).toFixed(2) + " GiB";
    }
    function esc(v) {
      return String(v ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
    }
    function appendLog(text, cls = "") {
      const el = document.getElementById("log");
      const div = document.createElement("div");
      div.className = "log-row " + cls;
      div.textContent = "[" + new Date().toLocaleTimeString() + "] " + text;
      el.prepend(div);
      while (el.children.length > 150) el.removeChild(el.lastChild);
    }

    function renderSparkline(totalMemBytes) {
      const svg = document.getElementById("spark");
      if (ramHistory.length < 1) return;
      const maxVal = Math.max(totalMemBytes, ...ramHistory.map((p) => p.ram));
      const minVal = 0;
      const W = 600, H = 68;
      const pts = ramHistory.map((p, i) => {
        const x = ramHistory.length === 1 ? W / 2 : (i / (ramHistory.length - 1)) * (W - 10) + 5;
        const y = H - ((p.ram - minVal) / Math.max(1, maxVal - minVal)) * (H - 12) - 6;
        return x.toFixed(1) + "," + y.toFixed(1);
      });
      svg.innerHTML =
        '<polyline fill="none" stroke="#58a6ff" stroke-width="2.2" points="' + pts.join(" ") + '" />' +
        pts.map((pt) => {
          const [x, y] = pt.split(",");
          return '<circle cx="' + x + '" cy="' + y + '" r="2.8" fill="#3fb950" />';
        }).join("");
      const first = ramHistory[0].ram, last = ramHistory[ramHistory.length - 1].ram;
      document.getElementById("spark-meta").textContent =
        "start=" + fmtGiB(first) + " -> now=" + fmtGiB(last) + " (" + ramHistory.length + " samples)";
    }

    function render(state) {
      if (!state || !state.snapshot) return;
      const snap = state.snapshot;
      const rep = state.report;
      document.getElementById("meta").textContent =
        "Workers: " + snap.workers.length +
        " · Machines: " + snap.machines.length +
        " · Mode: " + (state.dryRun ? "DRY-RUN" : "ACTIVE") +
        " · Updated: " + snap.timestamp;

      const sel = document.getElementById("place-point");
      const prevVal = sel.value;
      if (snap.points && snap.points.length > 0) {
        sel.innerHTML = snap.points.map((p) => '<option value="' + esc(p.id) + '">' + esc(p.name || p.id) + '</option>').join("");
        if (prevVal && snap.points.some((p) => p.id === prevVal)) sel.value = prevVal;
      }

      const totalMem = snap.workers.reduce((s, w) => s + w.memoryTotalBytes, 0);
      const totalInUse = snap.workers.reduce((s, w) => s + w.memoryInUseBytes, 0);
      const totalSwap = snap.workers.reduce((s, w) => s + w.memoryPutAwayBytes, 0);
      const totalCowSaved = Object.values(snap.agentTelemetry || {}).reduce((s, a) => s + a.cowSavingsBytes, 0);
      const totalPss = Object.values(snap.agentTelemetry || {}).reduce((s, a) => s + a.totalVmmPssBytes, 0);
      const totalRss = Object.values(snap.agentTelemetry || {}).reduce((s, a) => s + a.totalVmmRssBytes, 0);
      const ratio = totalPss > 0 ? (totalRss / totalPss).toFixed(2) + "x" : "1.00x";
      const totalKernelInMem = Object.values(snap.agentTelemetry || {}).reduce((s, a) => s + ((a.kernelStats && a.kernelStats.inMemoryBytes) || 0), 0);
      const totalKernelLayers = Object.values(snap.agentTelemetry || {}).reduce((s, a) => s + ((a.kernelStats && a.kernelStats.layers) || 0), 0);

      if (ramHistory.length === 0 || ramHistory[ramHistory.length - 1].ram !== totalInUse) {
        ramHistory.push({ ram: totalInUse, ts: Date.now() });
        if (ramHistory.length > 60) ramHistory.shift();
      }
      renderSparkline(totalMem);

      const pointWorkers = {};
      for (const m of snap.machines) {
        if (m.phase !== "running") continue;
        const pid = m.pointId || (m.labels && (m.labels["vx-pack.point"] || m.labels["point"]));
        if (!pid) continue;
        if (!pointWorkers[pid]) pointWorkers[pid] = new Set();
        pointWorkers[pid].add(m.on);
      }
      const fragmentedPoints = Object.values(pointWorkers).filter((s) => s.size > 1).length;

      const cowKpi = (totalCowSaved === 0 && totalKernelInMem > 0)
        ? ["Kernel CoW Memory", fmtGiB(totalKernelInMem), totalKernelLayers + " CoW layers" + (rep && rep.plan && rep.plan.before ? " · " + rep.plan.before.cowSharingRatio + "x sharing" : ""), "good"]
        : ["CoW RAM Saved", fmtGiB(totalCowSaved), "Sharing ratio (RSS/PSS): " + ratio, "good"];

      document.getElementById("kpis").innerHTML = [
        ["Physical RAM Used", fmtGiB(totalInUse), "of " + fmtGiB(totalMem) + " cluster RAM", ""],
        ["Swap / PutAway", fmtGiB(totalSwap), totalSwap === 0 ? "Zero host swap pressure" : "Memory paged to disk!", totalSwap === 0 ? "good" : "bad"],
        cowKpi,
        ["Fragmented Points", String(fragmentedPoints), fragmentedPoints === 0 ? "100% Point-colocated" : "Duplicate base RAM across nodes", fragmentedPoints === 0 ? "good" : "warn"],
        ["Last Reconcile", rep ? (rep.movesSucceeded + "/" + rep.movesAttempted + " moved") : "pending", rep && rep.heldStillSamplesMs.length ? ("Avg heldStill: " + Math.round(rep.heldStillSamplesMs.reduce((a,b)=>a+b,0)/rep.heldStillSamplesMs.length) + "ms") : "Awaiting moves", ""],
      ].map(([l, v, s, c]) =>
        '<div class="card"><div class="kpi-label">' + l + '</div><div class="kpi-val ' + c + '">' + v + '</div><div class="kpi-sub">' + s + '</div></div>'
      ).join("");

      document.getElementById("workers").innerHTML = snap.workers.map((w) => {
        const pct = Math.min(100, (w.memoryInUseBytes / Math.max(1, w.memoryTotalBytes)) * 100);
        const swapPct = Math.min(100 - pct, (w.memoryPutAwayBytes / Math.max(1, w.memoryTotalBytes)) * 100);
        const vms = snap.machines.filter((m) => m.on === w.name);
        const telem = snap.agentTelemetry && snap.agentTelemetry[w.name];
        return '<div class="worker">' +
          '<div class="worker-head">' +
            '<strong>' + esc(w.name) + ' <span class="pill">' + esc(w.architecture) + ' · ' + vms.length + ' VMs</span></strong>' +
            '<span style="font-size:12px">' + fmtGiB(w.memoryInUseBytes) + ' / ' + fmtGiB(w.memoryTotalBytes) + ' (' + pct.toFixed(1) + '%)' +
            (telem && telem.kernelStats ? ' · Kernel ' + fmtGiB(telem.kernelStats.inMemoryBytes) + ' (' + telem.kernelStats.layers + ' layers)' : (telem ? ' · CoW ' + telem.cowRatio + 'x' : '')) + '</span>' +
          '</div>' +
          '<div class="bar-bg"><div class="bar-inuse" style="width:' + pct.toFixed(1) + '%"></div><div class="bar-swap" style="width:' + swapPct.toFixed(1) + '%"></div></div>' +
          '<div class="vms">' + vms.map((m) => {
            const pid = m.pointId || (m.labels && (m.labels["vx-pack.point"] || m.labels["point"]));
            return '<span class="vm"><span class="dot" style="background:' + colorFor(pid) + '"></span>' + esc(m.name || m.id) + (m.movingTo ? ' → ' + esc(m.movingTo) : '') + '</span>';
          }).join("") + '</div>' +
        '</div>';
      }).join("");
    }

    async function fetchState() {
      const res = await fetch("/api/state");
      render(await res.json());
    }

    async function testPlace() {
      const pointId = document.getElementById("place-point").value;
      const res = await fetch("/api/place", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pointId, memoryBytes: 2 * 1024 * 1024 * 1024 }),
      });
      const data = await res.json();
      const out = document.getElementById("place-out");
      if (!res.ok) {
        out.innerHTML = '<span class="bad">No eligible worker: ' + esc(data.error || "full") + '</span>';
        return;
      }
      out.innerHTML = '<div>Target: <strong class="good">' + esc(data.worker) + '</strong> · ' + esc(data.reason) + '</div>' +
        '<div style="margin-top:4px;color:var(--muted)">' + data.candidates.map((c) => esc(c.worker) + ': score=' + (c.eligible ? c.score : 'REJECTED(' + esc(c.rejectReason) + ')')).join(' | ') + '</div>';
    }

    async function runPlan(dryRun) {
      appendLog((dryRun ? "Running dry-run plan..." : "Executing CoW-affinity consolidation..."));
      const res = await fetch("/api/reconcile?dryRun=" + dryRun, { method: "POST" });
      const rep = await res.json();
      appendLog("Reconcile complete: saved ~" + fmtGiB(rep.plan.estimatedRamSavedBytes) +
        ", moves=" + rep.movesSucceeded + "/" + rep.movesAttempted +
        ", pins=" + rep.pinsApplied +
        ", fragReduction=" + rep.plan.estimatedFragmentationReductionPct + "%", "good");
      await fetchState();
    }

    const es = new EventSource("/api/stream");
    es.addEventListener("state", (e) => render(JSON.parse(e.data)));
    es.addEventListener("move", (e) => {
      const ev = JSON.parse(e.data);
      const extra = ev.heldStillMs !== undefined ? (" heldStill=" + ev.heldStillMs + "ms") :
        (ev.remainingBytes !== undefined ? (" round=" + ev.round + " rem=" + (ev.remainingBytes / (1024*1024)).toFixed(1) + "MiB") : "");
      appendLog(ev.machineId + " (" + ev.fromWorker + " -> " + ev.toWorker + "): " + ev.step + extra + (ev.why ? " [" + ev.why + "]" : ""));
    });
    fetchState();
  </script>
</body>
</html>`;

export interface DashboardServerOptions {
  port?: number;
  host?: string;
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let body = "";
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      body += chunk;
      if (body.length > 1024 * 64) {
        settled = true;
        req.destroy();
        reject(new Error("request body too large"));
      }
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      try {
        resolve(body.trim() ? JSON.parse(body) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function isSameOrigin(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser clients (curl, CLI, tests)
  try {
    return new URL(origin).host === (req.headers.host ?? "");
  } catch {
    return false;
  }
}

export function startDashboardServer(
  reconciler: PackReconciler,
  options: DashboardServerOptions = {},
): Promise<{
  port: number;
  close: () => Promise<void>;
}> {
  const port = options.port ?? 8090;
  const host = options.host ?? "127.0.0.1";
  const clients = new Set<http.ServerResponse>();

  const broadcast = (event: string, data: unknown) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) {
      res.write(payload);
    }
  };

  const onMove = (ev: MoveTelemetryEvent) => broadcast("move", ev);
  const onReconciled = (_rep: ReconcileReport) => broadcast("state", reconciler.getLatestState());

  reconciler.on("move-progress", onMove);
  reconciler.on("reconciled", onReconciled);

  const server = http.createServer(async (req, res) => {
    let urlObj: URL;
    try {
      urlObj = new URL(req.url ?? "/", "http://localhost");
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "bad request URL" }));
      return;
    }

    // Reject cross-site browser POSTs (CSRF): a browser always sends Origin on POST,
    // and it must match the Host this dashboard was reached on.
    if (req.method === "POST" && !isSameOrigin(req)) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "cross-origin request refused" }));
      return;
    }

    if (urlObj.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(HTML_DASHBOARD);
      return;
    }

    if (urlObj.pathname === "/api/state") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(reconciler.getLatestState()));
      return;
    }

    if (urlObj.pathname === "/api/place" && req.method === "POST") {
      try {
        const body = (await readJsonBody(req)) as Partial<PlacementRequest>;
        const state = reconciler.getLatestState();
        if (!state.snapshot) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "cluster snapshot not ready yet" }));
          return;
        }
        const memoryBytes =
          typeof body.memoryBytes === "number" && body.memoryBytes > 0
            ? body.memoryBytes
            : 2 * 1024 ** 3;
        const decision = choosePlacement(
          state.snapshot,
          {
            pointId: body.pointId,
            memoryBytes,
            cpus: body.cpus,
            architecture: body.architecture,
            excludeWorkers: body.excludeWorkers,
          },
          state.config,
        );
        if (!decision) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "no eligible worker satisfies constraints" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(decision));
      } catch (err) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: (err as Error).message }));
      }
      return;
    }

    if (urlObj.pathname === "/api/reconcile" && req.method === "POST") {
      const dryRunParam = urlObj.searchParams.get("dryRun");
      const overrideDryRun =
        dryRunParam === "true" ? true : dryRunParam === "false" ? false : undefined;
      try {
        const report = await reconciler.reconcileOnce(overrideDryRun);
        broadcast("state", reconciler.getLatestState());
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(report));
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: (err as Error).message }));
      }
      return;
    }

    if (urlObj.pathname === "/api/stream") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(`event: state\ndata: ${JSON.stringify(reconciler.getLatestState())}\n\n`);
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : port;
      resolve({
        port: boundPort,
        close: async () => {
          reconciler.off("move-progress", onMove);
          reconciler.off("reconciled", onReconciled);
          for (const res of clients) res.end();
          clients.clear();
          await new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r())));
        },
      });
    });
  });
}
