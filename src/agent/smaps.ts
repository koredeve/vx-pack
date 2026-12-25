import { readdir, readFile, readlink } from "node:fs/promises";
import path from "node:path";
import type { HostMemorySample, VmmProcessMemory } from "../types.js";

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

/**
 * Extracts a Virtax machine ID (`mch_*`) from `/proc/<pid>/cmdline` (NUL-delimited).
 */
export function extractMachineIdFromCmdline(rawCmdline: string): string | undefined {
  const normalized = rawCmdline.replaceAll("\0", " ").trim();
  if (!normalized.includes("virtax-vmm") && !normalized.includes("virtax")) {
    return undefined;
  }
  const match = MACHINE_ID_RE.exec(normalized);
  return match?.[0];
}

async function resolveVmmMachineId(pidDir: string, rawCmdline: string): Promise<string | undefined> {
  const fromCmd = extractMachineIdFromCmdline(rawCmdline);
  if (fromCmd) return fromCmd;

  const normalized = rawCmdline.replaceAll("\0", " ");
  const comm = await readFile(path.join(pidDir, "comm"), "utf8").catch(() => "");
  const isVmm =
    normalized.includes("virtax-vmm") || comm.trim().startsWith("virtax-vmm");
  if (!isVmm) return undefined;

  // Spare VMMs start before a machine is bound, then open machine-scoped paths in /proc/<pid>/fd
  const fds = await readdir(path.join(pidDir, "fd")).catch(() => []);
  for (const fd of fds) {
    const target = await readlink(path.join(pidDir, "fd", fd)).catch(() => "");
    const match = MACHINE_ID_RE.exec(target);
    if (match?.[0]) return match[0];
  }

  // Fallback for pre-warmed or obfuscated cmdlines: inspect cgroup path
  const cgroup = await readFile(path.join(pidDir, "cgroup"), "utf8").catch(() => "");
  const cgMatch = MACHINE_ID_RE.exec(cgroup);
  return cgMatch?.[0];
}

/**
 * Scans Linux `/proc` for active `virtax-vmm` processes and aggregates per-worker CoW page sharing.
 */
export async function collectHostTelemetry(
  workerName: string,
  procRoot = "/proc",
): Promise<HostMemorySample> {
  const meminfoRaw = await readFile(path.join(procRoot, "meminfo"), "utf8").catch(() => "");
  const meminfo = parseMeminfo(meminfoRaw);

  const entries = await readdir(procRoot, { withFileTypes: true }).catch(() => []);
  const machines: Record<string, VmmProcessMemory> = {};

  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const pid = Number(entry.name);
    const pidDir = path.join(procRoot, entry.name);

    const cmdline = await readFile(path.join(pidDir, "cmdline"), "utf8").catch(() => "");
    const machineId = await resolveVmmMachineId(pidDir, cmdline);
    if (!machineId) continue;

    const smapsRaw = await readFile(path.join(pidDir, "smaps_rollup"), "utf8").catch(() => "");
    if (!smapsRaw) continue;

    const parsed = parseSmapsRollup(smapsRaw);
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
  };
}

export function formatPrometheusMetrics(sample: HostMemorySample): string {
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
    "# HELP vxpack_machine_private_dirty_bytes Private dirty pages per microVM",
    "# TYPE vxpack_machine_private_dirty_bytes gauge",
  ];

  for (const m of Object.values(sample.machines)) {
    lines.push(
      `vxpack_machine_private_dirty_bytes{worker="${sample.workerName}",machine="${m.machineId}"} ${m.privateDirtyBytes}`,
      `vxpack_machine_shared_clean_bytes{worker="${sample.workerName}",machine="${m.machineId}"} ${m.sharedCleanBytes}`,
      `vxpack_machine_rss_bytes{worker="${sample.workerName}",machine="${m.machineId}"} ${m.rssBytes}`,
      `vxpack_machine_pss_bytes{worker="${sample.workerName}",machine="${m.machineId}"} ${m.pssBytes}`,
    );
  }

  return `${lines.join("\n")}\n`;
}
