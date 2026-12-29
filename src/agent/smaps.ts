import { execFile } from "node:child_process";
import { access, open, readdir, readFile, readlink } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { HostMemorySample, VmmProcessMemory } from "../types.js";

const execFileAsync = promisify(execFile);

export interface MeminfoSummary {
  memTotalBytes: number;
  memAvailableBytes: number;
  swapTotalBytes: number;
  swapFreeBytes: number;
}

const KIB = 1024;

function parseKiBValue(line: string): number {
  const parts = line.trim().split(/\s+/);
  const num = Number(parts[1] ?? "0");
  return Number.isFinite(num) ? num * KIB : 0;
}

/**
 * Parses `/proc/<pid>/smaps_rollup` content into exact byte counters.
 */
export function parseSmapsRollup(
  content: string,
): Omit<VmmProcessMemory, "pid" | "machineId"> {
  const out = {
    rssBytes: 0,
    pssBytes: 0,
    sharedCleanBytes: 0,
    sharedDirtyBytes: 0,
    privateCleanBytes: 0,
    privateDirtyBytes: 0,
    swapBytes: 0,
    swapPssBytes: 0,
  };

  for (const line of content.split("\n")) {
    if (line.startsWith("Rss:")) out.rssBytes = parseKiBValue(line);
    else if (line.startsWith("Pss:")) out.pssBytes = parseKiBValue(line);
    else if (line.startsWith("Shared_Clean:")) out.sharedCleanBytes = parseKiBValue(line);
    else if (line.startsWith("Shared_Dirty:")) out.sharedDirtyBytes = parseKiBValue(line);
    else if (line.startsWith("Private_Clean:")) out.privateCleanBytes = parseKiBValue(line);
    else if (line.startsWith("Private_Dirty:")) out.privateDirtyBytes = parseKiBValue(line);
    else if (line.startsWith("Swap:")) out.swapBytes = parseKiBValue(line);
    else if (line.startsWith("SwapPss:")) out.swapPssBytes = parseKiBValue(line);
  }

  return out;
}

/**
 * Parses `/proc/meminfo` into byte totals for host physical RAM and swap.
 */
export function parseMeminfo(content: string): MeminfoSummary {
  const out: MeminfoSummary = {
    memTotalBytes: 0,
    memAvailableBytes: 0,
    swapTotalBytes: 0,
    swapFreeBytes: 0,
  };

  for (const line of content.split("\n")) {
    if (line.startsWith("MemTotal:")) out.memTotalBytes = parseKiBValue(line);
    else if (line.startsWith("MemAvailable:")) out.memAvailableBytes = parseKiBValue(line);
    else if (line.startsWith("SwapTotal:")) out.swapTotalBytes = parseKiBValue(line);
    else if (line.startsWith("SwapFree:")) out.swapFreeBytes = parseKiBValue(line);
  }

  return out;
}

const MACHINE_ID_RE = /\bmch_[a-zA-Z0-9]+\b/;
const VMM_SOCK_RE = /\bvmm\.([a-zA-Z0-9]+)\.(?:sock|log)\b/;
const ACTIVE_VMM_MIN_RSS_BYTES = 32 * 1024 * 1024;

const KERNEL_STATS_TTL_MS = 1500;
let kernelStatsCache:
  | { at: number; device: string; value: Record<string, number> | undefined }
  | undefined;

async function readVirtaxKernelStatsUncached(
  controlDevice: string,
): Promise<Record<string, number> | undefined> {
  try {
    await access(controlDevice);
  } catch {
    return undefined;
  }

  try {
    const py = [
      "import fcntl, json, os, struct",
      `fd = os.open(${JSON.stringify(controlDevice)}, os.O_RDWR)`,
      "buf = bytearray(40)",
      'fcntl.ioctl(fd, (3 << 30) | (40 << 16) | (ord("x") << 8) | 12, buf, True)',
      "os.close(fd)",
      'vals = struct.unpack("<5Q", buf)',
      'print(json.dumps({"inMemoryBytes": vals[0], "putAwayBytes": vals[1], "putAwayRoomBytes": vals[2], "layers": vals[3], "regions": vals[4]}))',
    ].join("; ");
    const { stdout } = await execFileAsync("python3", ["-c", py], { timeout: 2000 });
    return JSON.parse(stdout.trim()) as Record<string, number>;
  } catch {
    return undefined;
  }
}

/**
 * Reads live memory counters directly from `/dev/virtax-control` ioctl (`virtax_host` ABI 2).
 * Results are cached briefly so frequent `/metrics` scrapes and `/telemetry` polls do not fork
 * a python3 helper on every request.
 */
export async function readVirtaxKernelStats(
  controlDevice = "/dev/virtax-control",
): Promise<Record<string, number> | undefined> {
  const now = Date.now();
  if (
    kernelStatsCache &&
    kernelStatsCache.device === controlDevice &&
    now - kernelStatsCache.at < KERNEL_STATS_TTL_MS
  ) {
    return kernelStatsCache.value;
  }
  const value = await readVirtaxKernelStatsUncached(controlDevice);
  kernelStatsCache = { at: Date.now(), device: controlDevice, value };
  return value;
}

/**
 * Extracts a Virtax machine ID (`mch_*`) from `/proc/<pid>/cmdline` (NUL-delimited).
 */
export function extractMachineIdFromCmdline(rawCmdline: string): string | undefined {
  const argv0 = rawCmdline.split("\0")[0]?.trim() ?? "";
  const binName = path.basename(argv0);
  if (binName !== "virtax-vmm" && !argv0.endsWith("/virtax-vmm")) {
    return undefined;
  }
  const normalized = rawCmdline.replaceAll("\0", " ").trim();
  const match = MACHINE_ID_RE.exec(normalized);
  return match?.[0];
}

async function readLogPrefix(filePath: string, maxBytes: number): Promise<string> {
  try {
    const fh = await open(filePath, "r");
    try {
      const buf = Buffer.allocUnsafe(maxBytes);
      const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
      return buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      await fh.close();
    }
  } catch {
    return "";
  }
}

async function resolveVmmIdentity(
  pid: number,
  pidDir: string,
  rawCmdline: string,
): Promise<{ machineId?: string; vmmFallbackId?: string; isVmm: boolean }> {
  const fromCmd = extractMachineIdFromCmdline(rawCmdline);
  if (fromCmd) return { machineId: fromCmd, isVmm: true };

  const argv0 = rawCmdline.split("\0")[0]?.trim() ?? "";
  const binName = path.basename(argv0);
  const normalized = rawCmdline.replaceAll("\0", " ");
  const comm = await readFile(path.join(pidDir, "comm"), "utf8").catch(() => "");
  const isVmm =
    binName === "virtax-vmm" ||
    argv0.endsWith("/virtax-vmm") ||
    comm.trim().startsWith("virtax-vmm");
  if (!isVmm) return { isVmm: false };

  let vmmHex = VMM_SOCK_RE.exec(normalized)?.[1];

  // Spare VMMs start with vmm.<hex>.sock and log/open machine-scoped paths once assigned
  const fds = await readdir(path.join(pidDir, "fd")).catch(() => []);
  for (const fd of fds) {
    const target = await readlink(path.join(pidDir, "fd", fd)).catch(() => "");
    const match = MACHINE_ID_RE.exec(target);
    if (match?.[0]) return { machineId: match[0], isVmm: true };
    if (!vmmHex) vmmHex = VMM_SOCK_RE.exec(target)?.[1];
    if (target.endsWith(".log") && target.includes("/virtax/")) {
      const logText = await readLogPrefix(target, 4096);
      const logMatch = MACHINE_ID_RE.exec(logText);
      if (logMatch?.[0]) return { machineId: logMatch[0], isVmm: true };
    }
  }

  // Fallback for pre-warmed or obfuscated cmdlines: inspect cgroup path
  const cgroup = await readFile(path.join(pidDir, "cgroup"), "utf8").catch(() => "");
  const cgMatch = MACHINE_ID_RE.exec(cgroup);
  if (cgMatch?.[0]) return { machineId: cgMatch[0], isVmm: true };

  return {
    isVmm: true,
    vmmFallbackId: vmmHex ? `vmm_${vmmHex}` : `vmm_pid_${pid}`,
  };
}

/**
 * Scans Linux `/proc` for active `virtax-vmm` processes and aggregates per-worker CoW page sharing.
 */
export async function collectHostTelemetry(
  workerName: string,
  procRoot = "/proc",
): Promise<HostMemorySample> {
  const [meminfoRaw, kernelStats, entries] = await Promise.all([
    readFile(path.join(procRoot, "meminfo"), "utf8").catch(() => ""),
    procRoot === "/proc" ? readVirtaxKernelStats() : Promise.resolve(undefined),
    readdir(procRoot, { withFileTypes: true }).catch(() => []),
  ]);
  const meminfo = parseMeminfo(meminfoRaw);
  const machines: Record<string, VmmProcessMemory> = {};

  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const pid = Number(entry.name);
    const pidDir = path.join(procRoot, entry.name);

    const cmdline = await readFile(path.join(pidDir, "cmdline"), "utf8").catch(() => "");
    const identity = await resolveVmmIdentity(pid, pidDir, cmdline);
    if (!identity.isVmm) continue;

    const smapsRaw = await readFile(path.join(pidDir, "smaps_rollup"), "utf8").catch(() => "");
    if (!smapsRaw) continue;

    const parsed = parseSmapsRollup(smapsRaw);
    // Ignore idle spare VMM processes (~7 MiB RSS) when no machine ID is bound yet
    const machineId =
      identity.machineId ??
      (parsed.rssBytes >= ACTIVE_VMM_MIN_RSS_BYTES ? identity.vmmFallbackId : undefined);
    if (!machineId) continue;

    machines[machineId] = {
      pid,
      machineId,
      ...parsed,
    };
  }

  let totalVmmRssBytes = 0;
  let totalVmmPssBytes = 0;
  for (const m of Object.values(machines)) {
    totalVmmRssBytes += m.rssBytes;
    totalVmmPssBytes += m.pssBytes;
  }

  const cowSavingsBytes = Math.max(0, totalVmmRssBytes - totalVmmPssBytes);
  const cowRatio =
    totalVmmPssBytes > 0 ? Number((totalVmmRssBytes / totalVmmPssBytes).toFixed(3)) : 1;

  return {
    workerName,
    sampledAt: new Date().toISOString(),
    memTotalBytes: meminfo.memTotalBytes,
    memAvailableBytes: meminfo.memAvailableBytes,
    swapTotalBytes: meminfo.swapTotalBytes,
    swapFreeBytes: meminfo.swapFreeBytes,
    totalVmmRssBytes,
    totalVmmPssBytes,
    cowSavingsBytes,
    cowRatio,
    machines,
    kernelStats,
  };
}

/** Escapes a Prometheus label value (backslash, double quote, newline). */
function escapeLabel(value: string): string {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

export function formatPrometheusMetrics(rawSample: HostMemorySample): string {
  const sample = { ...rawSample, workerName: escapeLabel(rawSample.workerName) };
  const lines: string[] = [
    "# HELP vxpack_worker_mem_total_bytes Total physical RAM reported by /proc/meminfo",
    "# TYPE vxpack_worker_mem_total_bytes gauge",
    `vxpack_worker_mem_total_bytes{worker="${sample.workerName}"} ${sample.memTotalBytes}`,
    "# HELP vxpack_worker_mem_available_bytes Available RAM reported by /proc/meminfo",
    "# TYPE vxpack_worker_mem_available_bytes gauge",
    `vxpack_worker_mem_available_bytes{worker="${sample.workerName}"} ${sample.memAvailableBytes}`,
    "# HELP vxpack_worker_vmm_rss_bytes Sum of virtax-vmm RSS across running microVMs",
    "# TYPE vxpack_worker_vmm_rss_bytes gauge",
    `vxpack_worker_vmm_rss_bytes{worker="${sample.workerName}"} ${sample.totalVmmRssBytes}`,
    "# HELP vxpack_worker_vmm_pss_bytes Sum of virtax-vmm PSS (proportional physical footprint)",
    "# TYPE vxpack_worker_vmm_pss_bytes gauge",
    `vxpack_worker_vmm_pss_bytes{worker="${sample.workerName}"} ${sample.totalVmmPssBytes}`,
    "# HELP vxpack_worker_cow_savings_bytes Physical RAM saved via Virtax CoW page sharing (RSS - PSS)",
    "# TYPE vxpack_worker_cow_savings_bytes gauge",
    `vxpack_worker_cow_savings_bytes{worker="${sample.workerName}"} ${sample.cowSavingsBytes}`,
    "# HELP vxpack_worker_cow_ratio Ratio of virtual VMM RSS to physical PSS",
    "# TYPE vxpack_worker_cow_ratio gauge",
    `vxpack_worker_cow_ratio{worker="${sample.workerName}"} ${sample.cowRatio}`,
  ];

  if (sample.kernelStats) {
    lines.push(
      "# HELP vxpack_kernel_in_memory_bytes CoW in-memory bytes reported by /dev/virtax-control",
      "# TYPE vxpack_kernel_in_memory_bytes gauge",
      `vxpack_kernel_in_memory_bytes{worker="${sample.workerName}"} ${sample.kernelStats.inMemoryBytes ?? 0}`,
      "# HELP vxpack_kernel_put_away_bytes CoW put-away bytes reported by /dev/virtax-control",
      "# TYPE vxpack_kernel_put_away_bytes gauge",
      `vxpack_kernel_put_away_bytes{worker="${sample.workerName}"} ${sample.kernelStats.putAwayBytes ?? 0}`,
      "# HELP vxpack_kernel_memory_layers Active CoW memory layers reported by /dev/virtax-control",
      "# TYPE vxpack_kernel_memory_layers gauge",
      `vxpack_kernel_memory_layers{worker="${sample.workerName}"} ${sample.kernelStats.layers ?? 0}`,
      "# HELP vxpack_kernel_memory_regions Active CoW memory regions reported by /dev/virtax-control",
      "# TYPE vxpack_kernel_memory_regions gauge",
      `vxpack_kernel_memory_regions{worker="${sample.workerName}"} ${sample.kernelStats.regions ?? 0}`,
    );
  }

  const machineEntries = Object.values(sample.machines);
  if (machineEntries.length > 0) {
    const privateDirty: string[] = [];
    const sharedClean: string[] = [];
    const rss: string[] = [];
    const pss: string[] = [];
    for (const m of machineEntries) {
      const labels = `{worker="${sample.workerName}",machine="${escapeLabel(m.machineId)}"}`;
      privateDirty.push(`vxpack_machine_private_dirty_bytes${labels} ${m.privateDirtyBytes}`);
      sharedClean.push(`vxpack_machine_shared_clean_bytes${labels} ${m.sharedCleanBytes}`);
      rss.push(`vxpack_machine_rss_bytes${labels} ${m.rssBytes}`);
      pss.push(`vxpack_machine_pss_bytes${labels} ${m.pssBytes}`);
    }
    lines.push(
      "# HELP vxpack_machine_private_dirty_bytes Private dirty pages per microVM",
      "# TYPE vxpack_machine_private_dirty_bytes gauge",
      ...privateDirty,
      "# HELP vxpack_machine_shared_clean_bytes Shared clean pages per microVM",
      "# TYPE vxpack_machine_shared_clean_bytes gauge",
      ...sharedClean,
      "# HELP vxpack_machine_rss_bytes Resident set size per microVM",
      "# TYPE vxpack_machine_rss_bytes gauge",
      ...rss,
      "# HELP vxpack_machine_pss_bytes Proportional set size per microVM",
      "# TYPE vxpack_machine_pss_bytes gauge",
      ...pss,
    );
  }

  return `${lines.join("\n")}\n`;
}
