import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  collectHostTelemetry,
  extractMachineIdFromCmdline,
  formatPrometheusMetrics,
  parseMeminfo,
  parseSmapsRollup,
} from "../src/agent/smaps.js";

test("parseSmapsRollup parses Linux KiB fields into exact bytes", () => {
  const sample = `55f4a8e00000-7fff92341000 ---p 00000000 00:00 0
Rss:             1638400 kB
Pss:              409600 kB
Shared_Clean:    1433600 kB
Shared_Dirty:          0 kB
Private_Clean:     16384 kB
Private_Dirty:    188416 kB
Referenced:      1638400 kB
Anonymous:        188416 kB
Swap:              32768 kB
SwapPss:           16384 kB
`;
  const res = parseSmapsRollup(sample);
  assert.equal(res.rssBytes, 1638400 * 1024);
  assert.equal(res.pssBytes, 409600 * 1024);
  assert.equal(res.sharedCleanBytes, 1433600 * 1024);
  assert.equal(res.privateCleanBytes, 16384 * 1024);
  assert.equal(res.privateDirtyBytes, 188416 * 1024);
  assert.equal(res.swapBytes, 32768 * 1024);
  assert.equal(res.swapPssBytes, 16384 * 1024);
});

test("parseMeminfo extracts MemTotal, MemAvailable, and Swap", () => {
  const meminfo = `MemTotal:       33554432 kB
MemFree:         4194304 kB
MemAvailable:   16777216 kB
SwapTotal:       8388608 kB
SwapFree:        8126464 kB
`;
  const parsed = parseMeminfo(meminfo);
  assert.equal(parsed.memTotalBytes, 33554432 * 1024);
  assert.equal(parsed.memAvailableBytes, 16777216 * 1024);
  assert.equal(parsed.swapTotalBytes, 8388608 * 1024);
  assert.equal(parsed.swapFreeBytes, 8126464 * 1024);
});

test("extractMachineIdFromCmdline ignores non-virtax processes and extracts mch_* ID", () => {
  assert.equal(
    extractMachineIdFromCmdline("/usr/bin/virtax-vmm\0--orders\0/var/lib/virtax/mch_9a1b2c/orders.sock"),
    "mch_9a1b2c",
  );
  assert.equal(
    extractMachineIdFromCmdline("/usr/sbin/sshd\0-D"),
    undefined,
  );
});

test("collectHostTelemetry scans procfs fixture and computes CoW savings & Prometheus output", async () => {
  const tmpProc = await mkdtemp(path.join(os.tmpdir(), "vxpack-proc-"));
  try {
    await writeFile(
      path.join(tmpProc, "meminfo"),
      "MemTotal: 33554432 kB\nMemAvailable: 20000000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n",
    );

    // Two virtax-vmm processes sharing 1 GiB clean memory
    for (const [pid, mch] of [
      ["101", "mch_alpha01"],
      ["102", "mch_alpha02"],
    ] as const) {
      const pdir = path.join(tmpProc, pid);
      await mkdir(pdir);
      await writeFile(
        path.join(pdir, "cmdline"),
        `/usr/local/bin/virtax-vmm\0--orders\0/run/virtax/${mch}/orders\0`,
      );
      await writeFile(
        path.join(pdir, "smaps_rollup"),
        "Rss: 1200000 kB\nPss: 700000 kB\nShared_Clean: 1000000 kB\nShared_Dirty: 0 kB\nPrivate_Clean: 20000 kB\nPrivate_Dirty: 180000 kB\nSwap: 0 kB\nSwapPss: 0 kB\n",
      );
    }

    // Unrelated process should be ignored
    await mkdir(path.join(tmpProc, "999"));
    await writeFile(path.join(tmpProc, "999", "cmdline"), "/usr/bin/python3\0app.py\0");

    const sample = await collectHostTelemetry("worker-1", tmpProc);
    assert.equal(Object.keys(sample.machines).length, 2);
    assert.equal(sample.totalVmmRssBytes, 2_400_000 * 1024);
    assert.equal(sample.totalVmmPssBytes, 1_400_000 * 1024);
    assert.equal(sample.cowSavingsBytes, 1_000_000 * 1024);
    assert.ok(sample.cowRatio > 1.7);

    const prom = formatPrometheusMetrics(sample);
    assert.match(prom, /vxpack_worker_cow_savings_bytes\{worker="worker-1"\} 1024000000/);
    assert.match(prom, /vxpack_machine_private_dirty_bytes\{worker="worker-1",machine="mch_alpha01"\}/);
  } finally {
    await rm(tmpProc, { recursive: true, force: true });
  }
});
