import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { afterEach, describe, expect, it } from "vitest";
import { CpuSampler, MAX_WINDOW_MS, MIN_WINDOW_MS, type CpuTimes } from "../server/cpu.js";
import { parseProcMeminfo, parseVmStat } from "../server/memory.js";
import {
  createHostOverview,
  findDaemonVersion,
  readDisks,
  resolvePaseoHome,
} from "../server/overview.js";
import { hostOverviewRpc, hostOverviewSchema } from "../shared/overview.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "host-overview-"));
  tempDirs.push(dir);
  return dir;
}

function fakeClock(samples: CpuTimes[][]) {
  let now = 1_000_000;
  const sleeps: number[] = [];
  const sampler = new CpuSampler({
    readCores: () => samples.shift()!,
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
  });
  return {
    sampler,
    sleeps,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("CpuSampler", () => {
  it("waits for a second sample on the first call and reports per-core busy share", async () => {
    const clock = fakeClock([
      [
        { busy: 100, total: 1000 },
        { busy: 0, total: 1000 },
      ],
      [
        { busy: 150, total: 1100 },
        { busy: 100, total: 1100 },
      ],
    ]);

    const usage = await clock.sampler.sample();

    expect(clock.sleeps).toEqual([MIN_WINDOW_MS]);
    expect(usage).toEqual({
      usagePercent: 75,
      perCorePercent: [50, 100],
      sampleWindowMs: MIN_WINDOW_MS,
    });
  });

  it("measures from the previous call while it is fresh, and resamples once it is stale", async () => {
    const clock = fakeClock([
      [{ busy: 0, total: 0 }],
      [{ busy: 10, total: 100 }],
      [{ busy: 30, total: 200 }],
      [{ busy: 500, total: 9000 }],
      [{ busy: 590, total: 9100 }],
    ]);
    await clock.sampler.sample();

    clock.advance(2000);
    expect(await clock.sampler.sample()).toEqual({
      usagePercent: 20,
      perCorePercent: [20],
      sampleWindowMs: 2000,
    });
    expect(clock.sleeps).toEqual([MIN_WINDOW_MS]);

    clock.advance(MAX_WINDOW_MS + 1);
    expect(await clock.sampler.sample()).toEqual({
      usagePercent: 90,
      perCorePercent: [90],
      sampleWindowMs: MIN_WINDOW_MS,
    });
    expect(clock.sleeps).toEqual([MIN_WINDOW_MS, MIN_WINDOW_MS]);
  });
});

describe("memory parsing", () => {
  it("computes macOS used memory like Activity Monitor from vm_stat", () => {
    const output = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                5000.
Pages active:                            200000.
Pages inactive:                          190000.
Pages speculative:                         3000.
Pages throttled:                              0.
Pages wired down:                        100000.
Pages purgeable:                          10000.
"Translation faults":                 123456789.
Anonymous pages:                         250000.
Pages stored in compressor:              300000.
Pages occupied by compressor:             50000.
`;
    const total = 16 * 1024 ** 3;
    expect(parseVmStat(output, total)).toEqual({
      totalBytes: total,
      usedBytes: (240_000 + 100_000 + 50_000) * 16384,
      availableBytes: total - 390_000 * 16384,
      source: "vm_stat",
    });
    expect(parseVmStat("garbage", total)).toBeNull();
  });

  it("uses MemAvailable on Linux", () => {
    expect(
      parseProcMeminfo(
        "MemTotal:        8000000 kB\nMemFree:  100 kB\nMemAvailable:    6000000 kB\n",
      ),
    ).toEqual({
      totalBytes: 8_000_000 * 1024,
      usedBytes: 2_000_000 * 1024,
      availableBytes: 6_000_000 * 1024,
      source: "proc_meminfo",
    });
  });
});

describe("host facts", () => {
  it("resolves the Paseo home like the daemon", () => {
    expect(resolvePaseoHome({ PASEO_HOME: "/srv/paseo" })).toBe("/srv/paseo");
    expect(resolvePaseoHome({})).toBe(path.join(os.homedir(), ".paseo"));
  });

  it("reports the root volume and skips the Paseo home when it shares it", async () => {
    const disks = await readDisks(path.parse(process.cwd()).root);
    expect(disks).toHaveLength(1);
    expect(disks[0]).toMatchObject({ role: "root" });
    expect(disks[0]!.totalBytes).toBeGreaterThan(0);
    expect(disks[0]!.usedBytes + disks[0]!.freeBytes).toBe(disks[0]!.totalBytes);
  });

  it("finds the daemon version above the entry script or beside a CLI package", async () => {
    const root = await tempDir();
    const serverEntry = path.join(root, "server", "dist", "index.js");
    await mkdir(path.dirname(serverEntry), { recursive: true });
    await writeFile(serverEntry, "");
    await writeFile(
      path.join(root, "server", "package.json"),
      JSON.stringify({ name: "@getpaseo/server", version: "1.2.3" }),
    );
    expect(await findDaemonVersion(serverEntry)).toBe("1.2.3");

    const cliEntry = path.join(root, "global", "node_modules", "@getpaseo", "cli", "bin", "paseo");
    await mkdir(path.dirname(cliEntry), { recursive: true });
    await writeFile(cliEntry, "");
    await mkdir(path.join(root, "global", "node_modules", "@getpaseo", "server"), {
      recursive: true,
    });
    await writeFile(
      path.join(root, "global", "node_modules", "@getpaseo", "server", "package.json"),
      JSON.stringify({ name: "@getpaseo/server", version: "4.5.6" }),
    );
    expect(await findDaemonVersion(cliEntry)).toBe("4.5.6");
    expect(await findDaemonVersion(path.join(root, "missing.js"))).toBeNull();
  });
});

describe("host.overview", () => {
  it("returns output that satisfies the RPC contract, with providers from the snapshot", async () => {
    const paseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", status: "ready", enabled: true, label: "Claude Code" },
            { provider: "codex", status: "unavailable", enabled: false },
          ],
        }),
      },
    } as unknown as PluginHandlerContext["paseo"];

    const overview = await createHostOverview().read(paseo);

    expect(hostOverviewRpc.name).toBe("host.overview");
    expect(hostOverviewSchema.parse(overview)).toEqual(overview);
    expect(overview.cpu.perCorePercent).toHaveLength(os.cpus().length);
    expect(overview.memory.usedBytes + overview.memory.availableBytes).toBe(
      overview.memory.totalBytes,
    );
    expect(overview.versions.node).toBe(process.versions.node);
    expect(overview.providers).toEqual([
      { id: "claude", label: "Claude Code", status: "ready", enabled: true },
      { id: "codex", label: "codex", status: "unavailable", enabled: false },
    ]);
  });

  it("still answers when the provider snapshot fails", async () => {
    const paseo = {
      providers: {
        snapshot: async () => {
          throw new Error("offline");
        },
      },
    } as unknown as PluginHandlerContext["paseo"];
    expect((await createHostOverview().read(paseo)).providers).toEqual([]);
  });
});
