import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const hostOverviewSchema = z.object({
  sampledAt: z.string(),
  host: z.object({
    hostname: z.string(),
    platform: z.string(),
    osRelease: z.string(),
    osVersion: z.string(),
    arch: z.string(),
    machine: z.string(),
    uptimeSeconds: z.number(),
  }),
  cpu: z.object({
    model: z.string(),
    cores: z.number().int(),
    speedMHz: z.number(),
    /** Busy share of all cores over `sampleWindowMs`, 0-100. */
    usagePercent: z.number(),
    perCorePercent: z.array(z.number()),
    sampleWindowMs: z.number(),
    loadAverage: z.tuple([z.number(), z.number(), z.number()]),
  }),
  memory: z.object({
    totalBytes: z.number(),
    usedBytes: z.number(),
    availableBytes: z.number(),
    /** How used/available were computed. `os` is `os.freemem()`, which under-reports on macOS. */
    source: z.enum(["vm_stat", "proc_meminfo", "os"]),
  }),
  disks: z.array(
    z.object({
      role: z.enum(["root", "paseoHome"]),
      path: z.string(),
      totalBytes: z.number(),
      freeBytes: z.number(),
      availableBytes: z.number(),
      usedBytes: z.number(),
    }),
  ),
  versions: z.object({
    daemon: z.string().nullable(),
    node: z.string(),
    v8: z.string(),
  }),
  providers: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      status: z.string(),
      enabled: z.boolean(),
    }),
  ),
});

export type HostOverview = z.infer<typeof hostOverviewSchema>;

export const hostOverviewRpc = defineRpc({
  name: "host.overview",
  input: z.object({}).strict().nullish(),
  output: hostOverviewSchema,
});
