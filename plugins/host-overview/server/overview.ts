import { readFile, realpath, stat, statfs } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { HostOverview } from "../shared/overview.js";
import { CpuSampler } from "./cpu.js";
import { readMemory } from "./memory.js";

type Paseo = PluginHandlerContext["paseo"];
type Disk = HostOverview["disks"][number];

const PROVIDER_SNAPSHOT_TIMEOUT_MS = 2000;

export function resolvePaseoHome(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.PASEO_HOME ?? "~/.paseo";
  const expanded =
    raw === "~" || raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(1)) : raw;
  return path.resolve(expanded);
}

async function readDisk(role: Disk["role"], target: string): Promise<Disk | null> {
  try {
    const stats = await statfs(target);
    const totalBytes = stats.blocks * stats.bsize;
    const freeBytes = stats.bfree * stats.bsize;
    return {
      role,
      path: target,
      totalBytes,
      freeBytes,
      availableBytes: stats.bavail * stats.bsize,
      usedBytes: totalBytes - freeBytes,
    };
  } catch {
    return null;
  }
}

/** `/`, plus the Paseo home when it lives on another volume (on macOS, the APFS Data volume). */
export async function readDisks(paseoHome: string): Promise<Disk[]> {
  const root = path.parse(paseoHome).root || "/";
  const disks: Disk[] = [];
  const rootDisk = await readDisk("root", root);
  if (rootDisk) disks.push(rootDisk);
  const [rootStat, homeStat] = await Promise.all([
    stat(root).catch(() => null),
    stat(paseoHome).catch(() => null),
  ]);
  if (homeStat && rootStat?.dev !== homeStat.dev) {
    const homeDisk = await readDisk("paseoHome", paseoHome);
    if (homeDisk) disks.push(homeDisk);
  }
  return disks;
}

async function readPackage(file: string): Promise<{ name?: unknown; version?: unknown } | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as { name?: unknown; version?: unknown };
  } catch {
    return null;
  }
}

/**
 * Built-ins run inside the daemon process, so the daemon's own package sits above its entry
 * script, or beside the CLI package for a global `paseo` install. Clients also get the version
 * from `server_info`; this is a convenience copy, `null` when the layout is unrecognized.
 */
export async function findDaemonVersion(
  entry: string | undefined = process.argv[1],
): Promise<string | null> {
  if (!entry) return null;
  let directory: string;
  try {
    directory = path.dirname(await realpath(entry));
  } catch {
    return null;
  }
  for (;;) {
    for (const candidate of [
      path.join(directory, "package.json"),
      path.join(directory, "node_modules", "@getpaseo", "server", "package.json"),
    ]) {
      const pkg = await readPackage(candidate);
      if (pkg?.name === "@getpaseo/server" && typeof pkg.version === "string") return pkg.version;
    }
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

async function readProviders(paseo: Paseo): Promise<HostOverview["providers"]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const snapshot = await Promise.race([
      paseo.providers.snapshot(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), PROVIDER_SNAPSHOT_TIMEOUT_MS);
      }),
    ]);
    if (!snapshot) return [];
    return snapshot.entries.map((entry) => ({
      id: entry.provider,
      label: entry.label ?? entry.provider,
      status: entry.status,
      enabled: entry.enabled !== false,
    }));
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export function createHostOverview() {
  const cpu = new CpuSampler();
  let daemonVersion: string | null | undefined;
  return {
    async read(paseo: Paseo): Promise<HostOverview> {
      const paseoHome = resolvePaseoHome();
      daemonVersion ??= await findDaemonVersion();
      const [usage, memory, disks, providers] = await Promise.all([
        cpu.sample(),
        readMemory(),
        readDisks(paseoHome),
        readProviders(paseo),
      ]);
      const cpus = os.cpus();
      const [load1, load5, load15] = os.loadavg();
      return {
        sampledAt: new Date().toISOString(),
        host: {
          hostname: os.hostname(),
          platform: process.platform,
          osRelease: os.release(),
          osVersion: os.version(),
          arch: process.arch,
          machine: os.machine(),
          uptimeSeconds: Math.round(os.uptime()),
        },
        cpu: {
          model: cpus[0]?.model.trim() ?? "unknown",
          cores: cpus.length,
          speedMHz: cpus[0]?.speed ?? 0,
          ...usage,
          loadAverage: [load1 ?? 0, load5 ?? 0, load15 ?? 0],
        },
        memory,
        disks,
        versions: {
          daemon: daemonVersion,
          node: process.versions.node,
          v8: process.versions.v8,
        },
        providers,
      };
    },
  };
}
