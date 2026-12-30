import { createTempDirSync } from "../../test-utils/temp-dir.js";
import path from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import pino from "pino";
import { describe, expect, test } from "vitest";
import { DEFAULT_NOTIFICATION_PREFERENCES } from "@getpaseo/protocol/notification-preferences";

import type { AgentPermissionRequest } from "../agent/agent-sdk-types.js";
import { OWNER_PUSH_AUTH as auth } from "../test-utils/recording-push-notifications.js";
import { ApnsService, buildApnsPayload, type ApnsRequest } from "./apns.js";
import { createPushNotifications } from "./index.js";
import { buildAgentPushExtras, buildPermissionPushContent } from "./permission-push.js";
import { PushService } from "./push-service.js";

function request(overrides: Partial<AgentPermissionRequest>): AgentPermissionRequest {
  return { id: "toolu_01ABC", provider: "claude", name: "Bash", kind: "tool", ...overrides };
}

function question(
  options: string[],
  extra: Record<string, unknown> = {},
): AgentPermissionRequest["input"] {
  return {
    questions: [
      {
        question: "Which database should we use?",
        header: "Database",
        options: options.map((label) => ({ label, description: `${label} option` })),
        multiSelect: false,
        ...extra,
      },
    ],
  };
}

const AGENT_DATA = {
  serverId: "srv",
  workspaceId: "ws",
  agentId: "agent-1",
  reason: "permission",
};

function apnsJson(permissionRequest: AgentPermissionRequest | null) {
  return JSON.parse(
    buildApnsPayload(
      {
        title: "Agent needs permission",
        body: "Run ls",
        data: AGENT_DATA,
        apns: buildAgentPushExtras({ cwd: "/repo", permissionRequest }),
      },
      { kind: "agent", reason: "permission" },
    ),
  );
}

describe("actionable permission pushes", () => {
  test("a tool approval becomes paseo.approval with the request id and title", () => {
    const payload = apnsJson(request({ title: "Run `ls -la` in /repo" }));
    expect(payload).toEqual({
      aps: {
        alert: { title: "Agent needs permission", body: "Run ls" },
        sound: "default",
        "interruption-level": "time-sensitive",
        "thread-id": "agentId:agent-1",
        category: "paseo.approval",
      },
      ...AGENT_DATA,
      cwd: "/repo",
      permission: { requestId: "toolu_01ABC", kind: "approval", title: "Run `ls -la` in /repo" },
    });
  });

  test("plan, mode and other kinds are approvals; the title falls back to description, then name", () => {
    for (const kind of ["plan", "mode", "other"] as const) {
      expect(buildPermissionPushContent(request({ kind }))).toMatchObject({
        kind: "approval",
        title: "Bash",
      });
    }
    expect(buildPermissionPushContent(request({ description: "Edit a.ts" }))?.title).toBe(
      "Edit a.ts",
    );
  });

  test("titles are clipped to 200 characters", () => {
    const content = buildPermissionPushContent(request({ title: "x".repeat(500) }));
    expect(content?.title).toHaveLength(200);
    expect(content?.title.endsWith("…")).toBe(true);
  });

  test("a single question with options becomes paseo.question.N with full answers as ids", () => {
    const payload = apnsJson(
      request({
        kind: "question",
        name: "AskUserQuestion",
        input: question(["Postgres", "SQLite"]),
      }),
    );
    expect(payload.aps.category).toBe("paseo.question.2");
    expect(payload.aps.alert.body.endsWith("\n1. Postgres\n2. SQLite")).toBe(true);
    expect(payload.permission).toEqual({
      requestId: "toolu_01ABC",
      kind: "question",
      title: "Which database should we use?",
      options: [
        { id: "Postgres", label: "Postgres" },
        { id: "SQLite", label: "SQLite" },
      ],
      answerKey: "Database",
    });
  });

  test("more than four options keeps the first four, allows text, and clips labels to 40", () => {
    const long = `A very long option label that goes on ${"and on ".repeat(5)}`;
    const content = buildPermissionPushContent(
      request({ kind: "question", input: question([long, "B", "C", "D", "E", "F"]) }),
    );
    expect(content?.options).toHaveLength(4);
    expect(content?.options?.[0]).toEqual({ id: long, label: `${long.slice(0, 39)}…` });
    expect(content?.allowsText).toBe(true);
    expect(
      apnsJson(request({ kind: "question", input: question([long, "B", "C", "D", "E"]) })).aps
        .category,
    ).toBe("paseo.question.4");
  });

  test("an 'other' answer allows text beside the options", () => {
    const content = buildPermissionPushContent(
      request({ kind: "question", input: question(["Yes", "No"], { isOther: true }) }),
    );
    expect(content).toMatchObject({ allowsText: true, options: [{ id: "Yes" }, { id: "No" }] });
  });

  test("a question without options is text-only", () => {
    const payload = apnsJson(request({ kind: "question", input: question([]) }));
    expect(payload.aps.category).toBe("paseo.question.text");
    expect(payload.permission).toEqual({
      requestId: "toolu_01ABC",
      kind: "question",
      title: "Which database should we use?",
      allowsText: true,
      answerKey: "Database",
    });
  });

  test("several questions or an unreadable question get no actions; the push only opens the app", () => {
    const two = {
      questions: [
        { question: "Q1", header: "H1", options: [] },
        { question: "Q2", header: "H2", options: [] },
      ],
    };
    for (const input of [two, { questions: "nope" }, undefined]) {
      const payload = apnsJson(request({ kind: "question", input }));
      expect(payload.aps.category).toBeUndefined();
      expect(payload.permission).toBeUndefined();
      expect(payload.cwd).toBe("/repo");
    }
  });

  test("non-permission pushes carry only cwd", () => {
    expect(buildAgentPushExtras({ cwd: "/repo", permissionRequest: null })).toEqual({
      data: { cwd: "/repo" },
    });
  });

  test("the request id is the collapse id unless it exceeds APNs' 64 bytes", () => {
    expect(buildAgentPushExtras({ cwd: "/r", permissionRequest: request({}) }).collapseId).toBe(
      "toolu_01ABC",
    );
    expect(
      buildAgentPushExtras({ cwd: "/r", permissionRequest: request({ id: "x".repeat(65) }) })
        .collapseId,
    ).toBeUndefined();
  });

  test("APNs sends the collapse id header", async () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const requests: ApnsRequest[] = [];
    const service = new ApnsService({
      logger: pino({ level: "silent" }),
      config: { keyPath: "/unused", keyId: "KEY123", teamId: "TEAM456", topic: "page.juns.paseo" },
      revokeToken: () => undefined,
      loadKey: async () => privateKey,
      send: async (apnsRequest) => {
        requests.push(apnsRequest);
        return { status: 200, body: "" };
      },
    });
    await service.sendPush(
      [`apns:sandbox:${"ab".repeat(32)}`],
      {
        title: "t",
        body: "b",
        data: AGENT_DATA,
        apns: buildAgentPushExtras({ cwd: "/repo", permissionRequest: request({}) }),
      },
      { kind: "agent", reason: "permission" },
    );
    expect(requests[0]!.headers["apns-collapse-id"]).toBe("toolu_01ABC");
    expect(JSON.parse(requests[0]!.body).permission.requestId).toBe("toolu_01ABC");
  });

  test("hidePreviews removes the APNs action, option labels and paths for only that device", async () => {
    const home = createTempDirSync("paseo-permission-private-push-");
    const keyPath = path.join(home, "key.p8");
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    writeFileSync(keyPath, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
    const requests: ApnsRequest[] = [];
    const push = createPushNotifications({
      logger: pino({ level: "silent" }),
      filePath: path.join(home, "push-tokens.json"),
      apns: { keyPath, keyId: "KEY123", teamId: "TEAM456", topic: "page.juns.paseo" },
      apnsSend: async (apnsRequest) => {
        requests.push(apnsRequest);
        return { status: 200, body: "" };
      },
    });
    const fullToken = "ab".repeat(32);
    const privateToken = "cd".repeat(32);
    push.renew({ token: `apns:sandbox:${fullToken}`, auth });
    push.renew({
      token: `apns:sandbox:${privateToken}`,
      auth,
      preferences: { ...DEFAULT_NOTIFICATION_PREFERENCES, hidePreviews: true },
    });
    await push.send(
      push.registrations(),
      {
        title: "Agent needs permission",
        body: "Choose a database",
        data: AGENT_DATA,
        apns: buildAgentPushExtras({
          cwd: "/repo",
          permissionRequest: request({ kind: "question", input: question(["Postgres", "SQLite"]) }),
        }),
      },
      { kind: "agent", reason: "permission" },
    );
    const bodyFor = (token: string) =>
      JSON.parse(requests.find((item) => item.path === `/3/device/${token}`)!.body);
    expect(bodyFor(fullToken)).toMatchObject({
      aps: { category: "paseo.question.2" },
      permission: { requestId: "toolu_01ABC", options: [{ id: "Postgres" }, { id: "SQLite" }] },
      cwd: "/repo",
    });
    expect(bodyFor(privateToken)).toEqual({
      aps: {
        alert: { title: "Agent needs permission", body: "Open Paseo to view." },
        sound: "default",
        "interruption-level": "time-sensitive",
        "thread-id": "agentId:agent-1",
      },
      serverId: "srv",
      agentId: "agent-1",
    });
  });
});

describe("Expo path", () => {
  test("the Expo message ignores APNs extras", async () => {
    const bodies: unknown[] = [];
    const service = new PushService({
      logger: pino({ level: "silent" }),
      revokeToken: () => undefined,
      sendRequest: async (_url, init) => {
        const messages = JSON.parse(String(init?.body)) as unknown[];
        bodies.push(...messages);
        return new Response(JSON.stringify({ data: messages.map(() => ({ status: "ok" })) }));
      },
    });
    await service.sendPush(["ExponentPushToken[x]"], {
      title: "Agent needs permission",
      body: "Run ls",
      data: AGENT_DATA,
      apns: buildAgentPushExtras({ cwd: "/repo", permissionRequest: request({}) }),
    });
    expect(bodies).toEqual([
      {
        to: "ExponentPushToken[x]",
        title: "Agent needs permission",
        body: "Run ls",
        data: AGENT_DATA,
        sound: "default",
        priority: "high",
      },
    ]);
  });
});

describe("without APNs configuration", () => {
  test("an actionable push skips APNs tokens and reaches Expo unchanged", async () => {
    const home = createTempDirSync("paseo-permission-push-");
    const expoBodies: unknown[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const messages = JSON.parse(String(init?.body)) as unknown[];
      expoBodies.push(...messages);
      return new Response(JSON.stringify({ data: messages.map(() => ({ status: "ok" })) }));
    }) as typeof fetch;
    try {
      const push = createPushNotifications({
        logger: pino({ level: "silent" }),
        filePath: path.join(home, "push-tokens.json"),
        apns: null,
      });
      push.renew({ token: `apns:sandbox:${"ab".repeat(32)}`, auth });
      push.renew({ token: "ExponentPushToken[expo]", auth });
      await push.send(
        push.registrations(),
        {
          title: "Agent needs permission",
          body: "Run ls",
          data: AGENT_DATA,
          apns: buildAgentPushExtras({ cwd: "/repo", permissionRequest: request({}) }),
        },
        { kind: "agent", reason: "permission" },
      );
      expect(expoBodies).toEqual([
        expect.objectContaining({ to: "ExponentPushToken[expo]", data: AGENT_DATA }),
      ]);
      expect(expoBodies[0]).not.toHaveProperty("apns");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
