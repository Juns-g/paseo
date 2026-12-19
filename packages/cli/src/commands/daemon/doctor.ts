import { constants } from "node:fs";
import { access, open, readFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { Command } from "commander";
import { daemonLogPath, readDaemonInstance } from "@getpaseo/server/daemon-control";
import { readPersistedConfig, resolveConfigFromPersisted } from "@getpaseo/server/configuration";
import { withOutput, toCommandError, type CommandOptions } from "../../output/index.js";
import { addJsonAndDaemonHostOptions } from "../../utils/command-options.js";
import { buildDaemonConnectionCommandError, connectToDaemon } from "../../utils/client.js";
import { describeDaemonTarget, type DaemonTarget } from "../../utils/daemon-target.js";
import { resolveCliVersion } from "../../version.js";
import {
  buildDoctorReport,
  countPushTokens,
  daemonDoctorSchema,
  findLastRelayEvent,
  type DoctorFacts,
} from "./doctor-checks.js";

const CONNECT_TIMEOUT_MS = 3_000;
const RELAY_PROBE_TIMEOUT_MS = 3_000;
const LOG_TAIL_BYTES = 2 * 1024 * 1024;
const APNS_ENV = {
  keyPath: "PASEO_APNS_KEY_PATH",
  keyId: "PASEO_APNS_KEY_ID",
  teamId: "PASEO_APNS_TEAM_ID",
  topic: "PASEO_APNS_TOPIC",
} as const;

export function daemonDoctorCommand(): Command {
  return addJsonAndDaemonHostOptions(
    new Command("doctor").description(
      "Check the daemon, relay, credentials, APNs, host overview and push tokens (read-only)",
    ),
  ).action(withOutput(runDoctorCommand));
}

export async function runDoctorCommand(options: CommandOptions, _command: Command) {
  const report = buildDoctorReport(await collectDoctorFacts(options.daemonTarget));
  if (!report.ok) process.exitCode = 1;
  return { type: "single" as const, data: report, schema: daemonDoctorSchema };
}

type LocalFacts = Pick<
  DoctorFacts,
  "instance" | "relayConfig" | "relayLastEvent" | "files" | "apns" | "pushTokens"
>;

/** A remote target's home is on another machine; none of its local facts apply. */
const REMOTE_FACTS: LocalFacts = {
  instance: null,
  relayConfig: null,
  relayLastEvent: null,
  files: null,
  apns: null,
  pushTokens: null,
};

async function collectDoctorFacts(target: DaemonTarget): Promise<DoctorFacts> {
  const home = target.kind === "instance" ? target.home : null;
  const instance = home ? await readDaemonInstance(home) : null;
  const live = await probeDaemon(target, instance);
  const local = home ? await collectLocalFacts(home, instance) : REMOTE_FACTS;
  const relay = (live.connection.ok ? live.connection.relay : null) ?? local.relayConfig;
  return {
    target: describeDaemonTarget(target),
    local: home !== null,
    cliVersion: resolveCliVersion(),
    connection: live.connection,
    hostOverview: live.hostOverview,
    relayProbe: relay?.enabled && relay.endpoint ? await probeRelay(relay) : null,
    ...local,
  };
}

/** Facts read from the Paseo home on this machine; never printed secrets, only presence. */
async function collectLocalFacts(
  home: string,
  instance: Awaited<ReturnType<typeof readDaemonInstance>>,
): Promise<LocalFacts> {
  const persisted = readPersistedConfig(home, { defaultsIfMissing: true });
  const config = resolveConfigFromPersisted(home, persisted, {});
  return {
    instance: instance
      ? { pid: instance.pid, alive: isProcessAlive(instance.pid), listen: instance.listen }
      : null,
    relayConfig: {
      enabled: config.relayEnabled === true,
      endpoint: config.relayEndpoint ?? "",
      useTls: config.relayUseTls !== false,
    },
    relayLastEvent: await readLastRelayEvent(home),
    files: {
      daemonKeypair: await exists(path.join(home, "daemon-keypair.json")),
      serverId: await exists(path.join(home, "server-id")),
      ownerEndpoint: Boolean(instance?.ownerEndpoint),
      localCredential:
        !instance?.ownerEndpoint && (await exists(path.join(home, "local-credential"))),
      passwordSet: Boolean(persisted.daemon?.auth?.password),
    },
    apns: await inspectApns(persisted.daemon?.apns, config.apns ?? null),
    pushTokens: await readPushTokenCounts(home),
  };
}

async function probeDaemon(
  target: DaemonTarget,
  instance: Awaited<ReturnType<typeof readDaemonInstance>>,
): Promise<Pick<DoctorFacts, "connection" | "hostOverview">> {
  let client: Awaited<ReturnType<typeof connectToDaemon>>;
  try {
    client = await connectToDaemon({
      target,
      instance: instance ?? undefined,
      timeout: CONNECT_TIMEOUT_MS,
    });
  } catch (error) {
    const failure = buildDaemonConnectionCommandError({ target, error });
    return {
      connection: { ok: false, code: failure.code, message: failure.message },
      hostOverview: null,
    };
  }
  try {
    const status = await client.getDaemonStatus({ timeout: CONNECT_TIMEOUT_MS }).catch(() => null);
    const info = client.getLastServerInfoMessage();
    const hostOverview = await client
      .invokePluginRpc("host-overview", "host.overview", {})
      .then((output) => ({ ok: true as const, summary: summarizeOverview(output) }))
      .catch((error: unknown) => ({ ok: false as const, error: toCommandError(error).message }));
    return {
      connection: {
        ok: true,
        daemonVersion: status?.version ?? info?.version ?? null,
        relay: status?.relay
          ? {
              enabled: status.relay.enabled,
              endpoint: status.relay.endpoint,
              useTls: status.relay.useTls,
            }
          : null,
      },
      hostOverview,
    };
  } finally {
    await client.close();
  }
}

function summarizeOverview(output: unknown): string {
  const overview = output as {
    cpu?: { usagePercent?: number; cores?: number };
    memory?: { usedBytes?: number; totalBytes?: number };
    host?: { uptimeSeconds?: number };
  };
  const gib = (bytes: number | undefined) => ((bytes ?? 0) / 1024 ** 3).toFixed(1);
  return [
    `CPU ${overview.cpu?.usagePercent ?? "?"}% of ${overview.cpu?.cores ?? "?"} cores`,
    `memory ${gib(overview.memory?.usedBytes)}/${gib(overview.memory?.totalBytes)} GiB`,
    `uptime ${Math.round((overview.host?.uptimeSeconds ?? 0) / 3600)} h`,
  ].join(", ");
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function exists(file: string): Promise<boolean> {
  return access(file, constants.F_OK).then(
    () => true,
    () => false,
  );
}

function probeRelay(relay: {
  endpoint: string;
  useTls: boolean;
}): Promise<DoctorFacts["relayProbe"]> {
  const separator = relay.endpoint.lastIndexOf(":");
  const host = separator > 0 ? relay.endpoint.slice(0, separator) : relay.endpoint;
  const defaultPort = relay.useTls ? 443 : 80;
  const port = separator > 0 ? Number(relay.endpoint.slice(separator + 1)) : defaultPort;
  const started = Date.now();
  return new Promise((resolve) => {
    const socket = relay.useTls
      ? tls.connect({ host, port, servername: host })
      : net.connect({ host, port });
    const finish = (result: DoctorFacts["relayProbe"]) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(RELAY_PROBE_TIMEOUT_MS, () =>
      finish({ ok: false, error: `timed out after ${RELAY_PROBE_TIMEOUT_MS} ms` }),
    );
    socket.once(relay.useTls ? "secureConnect" : "connect", () =>
      finish({ ok: true, ms: Date.now() - started }),
    );
    socket.once("error", (error) => finish({ ok: false, error: error.message }));
  });
}

async function readLastRelayEvent(home: string): Promise<DoctorFacts["relayLastEvent"]> {
  try {
    const handle = await open(await daemonLogPath(home), "r");
    try {
      const { size } = await handle.stat();
      const length = Math.min(size, LOG_TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, size - length);
      return findLastRelayEvent(buffer.toString("utf8"));
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

async function inspectApns(
  raw: { keyPath?: string; keyId?: string; teamId?: string; topic?: string } | undefined,
  effective: { keyPath: string; keyId: string; teamId: string; topic: string } | null,
): Promise<DoctorFacts["apns"]> {
  const fromEnv = Object.values(APNS_ENV).filter((name) => process.env[name]?.trim());
  if (!effective) {
    const provided = (["keyPath", "keyId", "teamId"] as const).filter(
      (field) => raw?.[field]?.trim() || process.env[APNS_ENV[field]]?.trim(),
    );
    if (provided.length === 0) return { state: "absent" };
    return {
      state: "partial",
      missing: (["keyPath", "keyId", "teamId"] as const).filter(
        (field) => !provided.includes(field),
      ),
    };
  }
  const key = await readFile(effective.keyPath, "utf8").then(
    (content) =>
      content.includes("BEGIN PRIVATE KEY") ? ("readable" as const) : ("not_pem" as const),
    () => "unreadable" as const,
  );
  return { state: "configured", ...effective, key, fromEnv };
}

async function readPushTokenCounts(home: string): Promise<DoctorFacts["pushTokens"]> {
  let content: string;
  try {
    content = await readFile(path.join(home, "push-tokens.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { expo: 0, apns: 0, liveActivity: 0, other: 0, expired: 0 };
    return { error: `push-tokens.json unreadable: ${(error as Error).message}` };
  }
  try {
    return countPushTokens(content, Date.now());
  } catch {
    return { error: "push-tokens.json is not valid JSON." };
  }
}
