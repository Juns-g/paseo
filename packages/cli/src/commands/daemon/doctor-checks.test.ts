import { describe, expect, test } from "vitest";
import { render } from "../../output/render.js";
import {
  buildDoctorReport,
  countPushTokens,
  daemonDoctorSchema,
  findLastRelayEvent,
  type DoctorFacts,
} from "./doctor-checks.js";

const NOW = Date.parse("2026-12-09T00:00:00.000Z");

function healthy(overrides: Partial<DoctorFacts> = {}): DoctorFacts {
  return {
    target: "/Users/me/.paseo",
    local: true,
    cliVersion: "0.18.2",
    instance: { pid: 4242, alive: true, listen: "127.0.0.1:6767" },
    connection: {
      ok: true,
      daemonVersion: "0.18.2",
      relay: { enabled: true, endpoint: "relay.example.com:443", useTls: true },
    },
    relayConfig: { enabled: true, endpoint: "relay.example.com:443", useTls: true },
    relayProbe: { ok: true, ms: 42 },
    relayLastEvent: { event: "relay_control_connected", at: "2026-12-08T23:00:00.000Z" },
    files: { daemonKeypair: true, serverId: true, localCredential: true, passwordSet: false },
    apns: {
      state: "configured",
      keyPath: "/keys/AuthKey_ABCDEFGHIJ.p8",
      key: "readable",
      keyId: "ABCDEFGHIJ",
      teamId: "KLMNOPQRST",
      topic: "page.juns.paseo",
      fromEnv: [],
    },
    hostOverview: { ok: true, summary: "CPU 12% of 10 cores" },
    pushTokens: { expo: 0, apns: 1, liveActivity: 1, other: 0, expired: 0 },
    ...overrides,
  };
}

function statuses(facts: DoctorFacts) {
  return Object.fromEntries(
    buildDoctorReport(facts).checks.map((check) => [check.id, check.status]),
  );
}

describe("daemon doctor checks", () => {
  test("a healthy host passes every check", () => {
    const report = buildDoctorReport(healthy());
    expect(report.ok).toBe(true);
    expect(report.checks.map((check) => [check.id, check.status])).toEqual([
      ["process", "ok"],
      ["connection", "ok"],
      ["version", "ok"],
      ["relay", "ok"],
      ["credentials", "ok"],
      ["apns", "ok"],
      ["host-overview", "ok"],
      ["push-tokens", "ok"],
    ]);
    expect(report.checks.every((check) => check.fix === undefined)).toBe(true);
  });

  test("a stopped daemon fails process and connection and skips what needs a connection", () => {
    const report = buildDoctorReport(
      healthy({
        instance: null,
        connection: { ok: false, code: "DAEMON_NOT_RUNNING", message: "not running" },
        hostOverview: null,
      }),
    );
    expect(report.ok).toBe(false);
    const byId = Object.fromEntries(report.checks.map((check) => [check.id, check]));
    expect(byId.process).toMatchObject({
      status: "fail",
      fix: expect.stringContaining("daemon start"),
    });
    expect(byId.connection!.status).toBe("fail");
    expect(byId.version!.status).toBe("skip");
    expect(byId["host-overview"]!.status).toBe("skip");
  });

  test("flags version drift, relay outages, missing identity and plugin errors with fixes", () => {
    const report = buildDoctorReport(
      healthy({
        connection: { ok: true, daemonVersion: "0.18.1", relay: null },
        relayProbe: { ok: false, error: "getaddrinfo ENOTFOUND relay.example.com" },
        files: { daemonKeypair: false, serverId: true, localCredential: true, passwordSet: true },
        hostOverview: { ok: false, error: "Unknown plugin: host-overview" },
      }),
    );
    const byId = Object.fromEntries(report.checks.map((check) => [check.id, check]));
    expect(byId.version).toMatchObject({ status: "warn", detail: "Daemon 0.18.1, CLI 0.18.2." });
    expect(byId.relay!.status).toBe("fail");
    expect(byId.relay!.detail).toContain("ENOTFOUND");
    expect(byId.credentials).toMatchObject({ status: "fail" });
    expect(byId.credentials!.detail).toContain("daemon keypair missing");
    expect(byId.credentials!.detail).toContain("password set");
    expect(byId["host-overview"]).toMatchObject({ status: "fail" });
    expect(report.checks.filter((check) => check.status !== "ok").every((c) => c.fix)).toBe(true);
  });

  test("APNs: absent warns, partial and unreadable fail, odd IDs warn", () => {
    expect(statuses(healthy({ apns: { state: "absent" } }))).toMatchObject({
      apns: "warn",
      // Native tokens without APNs config cannot be delivered.
      "push-tokens": "warn",
    });
    expect(statuses(healthy({ apns: { state: "partial", missing: ["teamId"] } })).apns).toBe(
      "fail",
    );
    const configured = healthy().apns as Extract<DoctorFacts["apns"], { state: "configured" }>;
    expect(statuses(healthy({ apns: { ...configured, key: "unreadable" } })).apns).toBe("fail");
    expect(statuses(healthy({ apns: { ...configured, key: "not_pem" } })).apns).toBe("fail");
    expect(statuses(healthy({ apns: { ...configured, teamId: "team" } })).apns).toBe("warn");
  });

  test("a disabled relay and a remote target skip instead of failing", () => {
    expect(
      statuses(
        healthy({
          connection: {
            ok: true,
            daemonVersion: "0.18.2",
            relay: { enabled: false, endpoint: "", useTls: true },
          },
          relayProbe: null,
        }),
      ).relay,
    ).toBe("skip");
    const remote = buildDoctorReport(
      healthy({
        local: false,
        instance: null,
        files: null,
        apns: null,
        pushTokens: null,
        relayLastEvent: null,
      }),
    );
    expect(remote.ok).toBe(true);
    expect(remote.checks.filter((check) => check.status === "skip").map((c) => c.id)).toEqual([
      "process",
      "credentials",
      "apns",
      "push-tokens",
    ]);
  });

  test("the local credential only counts while the daemon runs", () => {
    const files = {
      daemonKeypair: true,
      serverId: true,
      localCredential: false,
      passwordSet: false,
    };
    expect(statuses(healthy({ files })).credentials).toBe("warn");
    expect(statuses(healthy({ files: { ...files, ownerEndpoint: true } })).credentials).toBe("ok");
    const stopped = buildDoctorReport(healthy({ files, instance: null })).checks.find(
      (check) => check.id === "credentials",
    );
    expect(stopped).toMatchObject({ status: "ok" });
    expect(stopped!.detail).toContain("not checked (daemon stopped)");
  });

  test("no registered devices warns", () => {
    expect(
      statuses(
        healthy({ pushTokens: { expo: 0, apns: 0, liveActivity: 0, other: 0, expired: 3 } }),
      )["push-tokens"],
    ).toBe("warn");
  });
});

describe("countPushTokens", () => {
  test("counts live tokens by kind and expired ones separately, never returning tokens", () => {
    const future = "2026-12-10T00:00:00.000Z";
    const content = JSON.stringify({
      subscriptions: [
        { token: "ExponentPushToken[a]", expiresAt: future },
        { token: `apns:sandbox:${"ab".repeat(32)}`, expiresAt: future },
        { token: `apns-la:sandbox:agent-1:${"cd".repeat(32)}`, expiresAt: future },
        { token: `apns:production:${"ef".repeat(32)}`, expiresAt: "2026-12-08T00:00:00.000Z" },
        { token: "something-else", expiresAt: future },
        { token: 42, expiresAt: future },
      ],
    });
    expect(countPushTokens(content, NOW)).toEqual({
      expo: 1,
      apns: 1,
      liveActivity: 1,
      other: 1,
      expired: 1,
    });
  });

  test("reads the legacy token list and rejects invalid JSON", () => {
    expect(countPushTokens(JSON.stringify({ tokens: ["ExpoPushToken[x]"] }), NOW).expo).toBe(1);
    expect(() => countPushTokens("{", NOW)).toThrow();
  });
});

describe("findLastRelayEvent", () => {
  test("returns the newest relay connection event with its time", () => {
    const log = [
      '{"level":30,"time":1796700000000,"msg":"relay_control_connected"}',
      '{"level":30,"time":1796700001000,"msg":"something else"}',
      '{"level":40,"time":1796700002000,"msg":"relay_control_disconnected"}',
      "",
    ].join("\n");
    expect(findLastRelayEvent(log)).toEqual({
      event: "relay_control_disconnected",
      at: new Date(1796700002000).toISOString(),
    });
    expect(findLastRelayEvent('{"msg":"unrelated"}')).toBeNull();
  });
});

describe("daemon doctor output", () => {
  test("human output marks each check and prints the fix under it", () => {
    const report = buildDoctorReport(healthy({ apns: { state: "absent" } }));
    const output = render({ type: "single", data: report, schema: daemonDoctorSchema });
    const lines = output.split("\n");
    expect(lines[0]).toBe("Paseo doctor: /Users/me/.paseo");
    expect(lines).toContainEqual(expect.stringMatching(/^✓ Daemon process +pid 4242/));
    expect(lines).toContainEqual(
      expect.stringMatching(/^! APNs \(native iOS push\) +Not configured/),
    );
    expect(lines).toContainEqual(expect.stringMatching(/^ +→ Add "daemon\.apns"/));
    expect(lines.at(-1)).toBe("No failures.");
  });

  test("JSON output is the report", () => {
    const report = buildDoctorReport(healthy());
    const output = render(
      { type: "single", data: report, schema: daemonDoctorSchema },
      { format: "json" },
    );
    expect(JSON.parse(output)).toEqual(report);
  });
});
