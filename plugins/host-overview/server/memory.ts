import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";

export interface MemoryUsage {
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  source: "vm_stat" | "proc_meminfo" | "os";
}

/**
 * Activity Monitor's "Memory Used": app memory (anonymous minus purgeable), wired and compressed.
 * `os.freemem()` only counts free pages, so on macOS it reports almost everything as used.
 */
export function parseVmStat(output: string, totalBytes: number): MemoryUsage | null {
  const pageSize = /page size of (\d+) bytes/.exec(output)?.[1];
  if (!pageSize) return null;
  const pages = new Map<string, number>();
  for (const line of output.split("\n")) {
    const match = /^"?([^:"]+)"?:\s+(\d+)\.?$/.exec(line.trim());
    if (match) pages.set(match[1]!.trim(), Number(match[2]));
  }
  const anonymous = pages.get("Anonymous pages");
  const purgeable = pages.get("Pages purgeable") ?? 0;
  const wired = pages.get("Pages wired down");
  const compressed = pages.get("Pages occupied by compressor") ?? 0;
  if (anonymous === undefined || wired === undefined) return null;
  const usedBytes = Math.min(
    totalBytes,
    (Math.max(0, anonymous - purgeable) + wired + compressed) * Number(pageSize),
  );
  return { totalBytes, usedBytes, availableBytes: totalBytes - usedBytes, source: "vm_stat" };
}

export function parseProcMeminfo(output: string): MemoryUsage | null {
  const kib = (key: string) => {
    const value = new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(output)?.[1];
    return value === undefined ? undefined : Number(value) * 1024;
  };
  const totalBytes = kib("MemTotal");
  const availableBytes = kib("MemAvailable");
  if (totalBytes === undefined || availableBytes === undefined) return null;
  return {
    totalBytes,
    usedBytes: totalBytes - availableBytes,
    availableBytes,
    source: "proc_meminfo",
  };
}

function runVmStat(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/vm_stat", { timeout: 2000 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

export async function readMemory(): Promise<MemoryUsage> {
  const totalBytes = os.totalmem();
  try {
    if (process.platform === "darwin") {
      const parsed = parseVmStat(await runVmStat(), totalBytes);
      if (parsed) return parsed;
    } else if (process.platform === "linux") {
      const parsed = parseProcMeminfo(await readFile("/proc/meminfo", "utf8"));
      if (parsed) return parsed;
    }
  } catch {
    // Fall through to the portable estimate.
  }
  const availableBytes = os.freemem();
  return { totalBytes, usedBytes: totalBytes - availableBytes, availableBytes, source: "os" };
}
