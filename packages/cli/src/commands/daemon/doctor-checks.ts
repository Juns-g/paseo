import type { OutputSchema } from "../../output/index.js";

export type DoctorStatus = "ok" | "warn" | "fail" | "skip";

export interface DoctorCheck {
  id:
    | "process"
    | "connection"
    | "version"
    | "relay"
    | "credentials"
    | "apns"
    | "host-overview"
    | "push-tokens";
  title: string;
  status: DoctorStatus;
  detail: string;
  /** One line telling the user what to do; absent when nothing needs doing. */
  fix?: string;
}

export interface DoctorReport {
  ok: boolean;
  target: string;
  checks: DoctorCheck[];
}

export interface PushTokenCounts {
  expo: number;
  apns: number;
  liveActivity: number;
  other: number;
  expired: number;
}

/** What the doctor observed. `null` means the fact does not apply to this target. */
export interface DoctorFacts {
  target: string;
  local: boolean;
  cliVersion: string;
  instance: { pid: number; alive: boolean; listen: string | null } | null;
  connection:
    | {
        ok: true;
        daemonVersion: string | null;
        relay: { enabled: boolean; endpoint: string; useTls: boolean } | null;
      }
    | { ok: false; code: string; message: string };
  relayConfig: { enabled: boolean; endpoint: string; useTls: boolean } | null;
  relayProbe: { ok: true; ms: number } | { ok: false; error: string } | null;
  relayLastEvent: { event: string; at: string | null } | null;
  files: {
    daemonKeypair: boolean;
    serverId: boolean;
    ownerEndpoint?: boolean;
    localCredential: boolean;
    passwordSet: boolean;
  } | null;
  apns:
    | { state: "absent" }
    | { state: "partial"; missing: string[] }
    | {
        state: "configured";
        keyPath: string;
        key: "readable" | "unreadable" | "not_pem";
        keyId: string;
        teamId: string;
        topic: string;
        fromEnv: string[];
      }
    | null;
  hostOverview: { ok: true; summary: string } | { ok: false; error: string } | null;
  pushTokens: PushTokenCounts | { error: string } | null;
}

/** Push token kinds by the prefixes `register_push_token` accepts. */
export function classifyPushToken(token: string): keyof Omit<PushTokenCounts, "expired"> {
  if (token.startsWith("apns-la:")) return "liveActivity";
  if (token.startsWith("apns:")) return "apns";
  if (/^Expo(nent)?PushToken\[/.test(token)) return "expo";
  return "other";
}

/** Counts `push-tokens.json` entries without exposing them; unparsable content throws. */
export function countPushTokens(content: string, now: number): PushTokenCounts {
  const counts: PushTokenCounts = { expo: 0, apns: 0, liveActivity: 0, other: 0, expired: 0 };
  const parsed = JSON.parse(content) as { subscriptions?: unknown; tokens?: unknown };
  const entries: { token: string; expiresAt: number }[] = [];
  if (Array.isArray(parsed.subscriptions)) {
    for (const entry of parsed.subscriptions as { token?: unknown; expiresAt?: unknown }[]) {
      if (typeof entry?.token !== "string") continue;
      const expiresAt = typeof entry.expiresAt === "string" ? Date.parse(entry.expiresAt) : NaN;
      entries.push({ token: entry.token, expiresAt });
    }
  } else if (Array.isArray(parsed.tokens)) {
    // The pre-lease file format; the daemon migrates these on load.
    for (const token of parsed.tokens) {
      if (typeof token === "string") entries.push({ token, expiresAt: Infinity });
    }
  }
  for (const entry of entries) {
    if (!(entry.expiresAt > now)) {
      counts.expired += 1;
      continue;
    }
    counts[classifyPushToken(entry.token)] += 1;
  }
  return counts;
}

const RELAY_EVENTS = [
  "relay_control_connected",
  "relay_control_disconnected",
  "relay_data_connected",
] as const;

/** The newest relay connection event in a daemon log tail. */
export function findLastRelayEvent(logTail: string): { event: string; at: string | null } | null {
  const lines = logTail.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    const event = RELAY_EVENTS.find((name) => line.includes(`"msg":"${name}"`));
    if (!event) continue;
    const time = /"time":(\d+)/.exec(line)?.[1];
    return { event, at: time ? new Date(Number(time)).toISOString() : null };
  }
  return null;
}

function processCheck(facts: DoctorFacts): DoctorCheck {
  const title = "Daemon process";
  if (!facts.local)
    return { id: "process", title, status: "skip", detail: "Remote target; not checked." };
  if (!facts.instance)
    return {
      id: "process",
      title,
      status: "fail",
      detail: "No running daemon recorded for this home.",
      fix: "Start it with `paseo daemon start` (or open the desktop app).",
    };
  if (!facts.instance.alive)
    return {
      id: "process",
      title,
      status: "fail",
      detail: `Recorded pid ${facts.instance.pid} is not running.`,
      fix: "Start it again with `paseo daemon start`.",
    };
  if (!facts.instance.listen)
    return {
      id: "process",
      title,
      status: "warn",
      detail: `pid ${facts.instance.pid} is starting and not listening yet.`,
      fix: "Wait a few seconds and run the doctor again.",
    };
  return {
    id: "process",
    title,
    status: "ok",
    detail: `pid ${facts.instance.pid}, listening on ${facts.instance.listen}.`,
  };
}

function connectionCheck(facts: DoctorFacts): DoctorCheck {
  const title = "Daemon connection";
  if (facts.connection.ok)
    return { id: "connection", title, status: "ok", detail: `Connected to ${facts.target}.` };
  const auth = facts.connection.code.startsWith("AUTH_");
  return {
    id: "connection",
    title,
    status: "fail",
    detail: `${facts.connection.code}: ${facts.connection.message}`,
    fix: auth
      ? "Set PASEO_PASSWORD, or run the CLI as the user that owns this Paseo home."
      : "Check `paseo daemon status` and the daemon log.",
  };
}

function versionCheck(facts: DoctorFacts): DoctorCheck {
  const title = "Versions";
  if (!facts.connection.ok || !facts.connection.daemonVersion)
    return {
      id: "version",
      title,
      status: "skip",
      detail: `CLI ${facts.cliVersion}; daemon version unknown.`,
    };
  const daemon = facts.connection.daemonVersion;
  if (daemon === facts.cliVersion)
    return { id: "version", title, status: "ok", detail: `Daemon and CLI ${daemon}.` };
  return {
    id: "version",
    title,
    status: "warn",
    detail: `Daemon ${daemon}, CLI ${facts.cliVersion}.`,
    fix: "Update the older side; restart the daemon after updating it.",
  };
}

function relayCheck(facts: DoctorFacts): DoctorCheck {
  const title = "Relay";
  const relay = (facts.connection.ok ? facts.connection.relay : null) ?? facts.relayConfig;
  if (!relay)
    return { id: "relay", title, status: "skip", detail: "Relay configuration unavailable." };
  if (!relay.enabled)
    return {
      id: "relay",
      title,
      status: "skip",
      detail: "Disabled; the app reaches this host only over LAN or Tailscale.",
    };
  const parts = [`${relay.endpoint}${relay.useTls ? " (TLS)" : ""}`];
  if (facts.relayLastEvent)
    parts.push(
      `last daemon relay event ${facts.relayLastEvent.event}${
        facts.relayLastEvent.at ? ` at ${facts.relayLastEvent.at}` : ""
      }`,
    );
  if (facts.relayProbe && !facts.relayProbe.ok)
    return {
      id: "relay",
      title,
      status: "fail",
      detail: `${parts.join("; ")}; unreachable from here: ${facts.relayProbe.error}.`,
      fix: "Check network/DNS to the relay endpoint, or the relay server itself.",
    };
  if (facts.relayLastEvent?.event === "relay_control_disconnected")
    return {
      id: "relay",
      title,
      status: "warn",
      detail: `${parts.join("; ")}.`,
      fix: "The daemon lost its relay link; it reconnects on its own. Check the daemon log if it persists.",
    };
  if (facts.relayProbe?.ok) parts.splice(1, 0, `reachable in ${facts.relayProbe.ms} ms`);
  return { id: "relay", title, status: "ok", detail: `${parts.join("; ")}.` };
}

function credentialsCheck(facts: DoctorFacts): DoctorCheck {
  const title = "Pairing and credentials";
  if (!facts.files)
    return { id: "credentials", title, status: "skip", detail: "Remote target; not checked." };
  const { daemonKeypair, serverId, ownerEndpoint, localCredential, passwordSet } = facts.files;
  const present = (name: string, value: boolean) => `${name} ${value ? "present" : "missing"}`;
  // Only pre-IPC daemons issue a local credential.
  const running = facts.instance?.alive === true;
  const access = ownerEndpoint
    ? "owner IPC configured"
    : present("CLI local credential", localCredential);
  const detail = [
    present("daemon keypair", daemonKeypair),
    present("server id", serverId),
    running ? access : "CLI local credential not checked (daemon stopped)",
    `password ${passwordSet ? "set" : "not set"}`,
  ].join(", ");
  if (!daemonKeypair || !serverId)
    return {
      id: "credentials",
      title,
      status: "fail",
      detail: `${detail}.`,
      fix: "Start the daemon once to create its identity, then pair again with `paseo daemon pair`.",
    };
  if (running && !ownerEndpoint && !localCredential && !passwordSet)
    return {
      id: "credentials",
      title,
      status: "warn",
      detail: `${detail}.`,
      fix: "Restart the daemon to recreate the local credential.",
    };
  return { id: "credentials", title, status: "ok", detail: `${detail}.` };
}

function apnsCheck(facts: DoctorFacts): DoctorCheck {
  const title = "APNs (native iOS push)";
  const apns = facts.apns;
  if (!apns) return { id: "apns", title, status: "skip", detail: "Remote target; not checked." };
  const fix =
    'Add "daemon.apns": { "keyPath", "keyId", "teamId" } to config.json, then restart the daemon.';
  if (apns.state === "absent")
    return {
      id: "apns",
      title,
      status: "warn",
      detail: "Not configured; native iOS devices get no pushes or Live Activity updates.",
      fix,
    };
  if (apns.state === "partial")
    return {
      id: "apns",
      title,
      status: "fail",
      detail: `Incomplete; missing ${apns.missing.join(", ")}.`,
      fix,
    };
  const source = apns.fromEnv.length > 0 ? ` (from this shell: ${apns.fromEnv.join(", ")})` : "";
  const detail = `key ${apns.keyPath} ${apns.key}, keyId ${apns.keyId}, teamId ${apns.teamId}, topic ${apns.topic}${source}.`;
  if (apns.key !== "readable")
    return {
      id: "apns",
      title,
      status: "fail",
      detail,
      fix:
        apns.key === "not_pem"
          ? "keyPath must be the .p8 file Apple issued (PEM, BEGIN PRIVATE KEY)."
          : "Make keyPath point to the .p8 file and readable by the daemon user.",
    };
  const malformed = [apns.keyId, apns.teamId].some((value) => !/^[A-Z0-9]{10}$/.test(value));
  if (malformed)
    return {
      id: "apns",
      title,
      status: "warn",
      detail,
      fix: "Apple key and team IDs are 10 uppercase letters or digits; check for typos.",
    };
  return { id: "apns", title, status: "ok", detail };
}

function hostOverviewCheck(facts: DoctorFacts): DoctorCheck {
  const title = "Host overview plugin";
  if (!facts.hostOverview)
    return { id: "host-overview", title, status: "skip", detail: "Daemon not connected." };
  if (facts.hostOverview.ok)
    return {
      id: "host-overview",
      title,
      status: "ok",
      detail: `host.overview answered: ${facts.hostOverview.summary}.`,
    };
  return {
    id: "host-overview",
    title,
    status: "fail",
    detail: facts.hostOverview.error,
    fix: "Run a daemon build that lists the host-overview built-in; check the daemon log for it.",
  };
}

function pushTokensCheck(facts: DoctorFacts): DoctorCheck {
  const title = "Registered push tokens";
  const counts = facts.pushTokens;
  if (!counts)
    return { id: "push-tokens", title, status: "skip", detail: "Remote target; not checked." };
  if ("error" in counts)
    return {
      id: "push-tokens",
      title,
      status: "fail",
      detail: counts.error,
      fix: "The daemon rewrites push-tokens.json when a device registers; reopen the app.",
    };
  const detail = `Expo ${counts.expo}, APNs ${counts.apns}, Live Activity ${counts.liveActivity}${
    counts.other ? `, other ${counts.other}` : ""
  }${counts.expired ? ` (${counts.expired} expired)` : ""}.`;
  const nativeTokens = counts.apns + counts.liveActivity;
  if (nativeTokens > 0 && facts.apns?.state !== "configured")
    return {
      id: "push-tokens",
      title,
      status: "warn",
      detail,
      fix: "Native iOS tokens are registered but APNs is not configured; see the APNs check.",
    };
  if (counts.expo + nativeTokens + counts.other === 0)
    return {
      id: "push-tokens",
      title,
      status: "warn",
      detail,
      fix: "Open the app on your phone and allow notifications; it registers within a minute.",
    };
  return { id: "push-tokens", title, status: "ok", detail };
}

export function buildDoctorReport(facts: DoctorFacts): DoctorReport {
  const checks = [
    processCheck(facts),
    connectionCheck(facts),
    versionCheck(facts),
    relayCheck(facts),
    credentialsCheck(facts),
    apnsCheck(facts),
    hostOverviewCheck(facts),
    pushTokensCheck(facts),
  ];
  return {
    ok: checks.every((check) => check.status !== "fail"),
    target: facts.target,
    checks,
  };
}

const MARKS: Record<DoctorStatus, string> = { ok: "✓", warn: "!", fail: "✗", skip: "-" };

export const daemonDoctorSchema: OutputSchema<DoctorReport> = {
  idField: () => "doctor",
  columns: [],
  renderHuman: (result) => {
    const report = result.data as DoctorReport;
    const width = Math.max(...report.checks.map((check) => check.title.length));
    const lines = [`Paseo doctor: ${report.target}`, ""];
    for (const check of report.checks) {
      lines.push(`${MARKS[check.status]} ${check.title.padEnd(width)}  ${check.detail}`);
      if (check.fix) lines.push(`  ${" ".repeat(width)}  → ${check.fix}`);
    }
    lines.push("", report.ok ? "No failures." : "Some checks failed.");
    return lines.join("\n");
  },
};
