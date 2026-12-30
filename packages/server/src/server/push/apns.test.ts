import { generateKeyPairSync, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { createTempDirSync } from "../../test-utils/temp-dir.js";
import path from "node:path";
import pino from "pino";
import { describe, expect, test } from "vitest";
import { OWNER_PUSH_AUTH as auth } from "../test-utils/recording-push-notifications.js";

import {
  ApnsJwtCache,
  ApnsService,
  buildApnsPayload,
  parseApnsToken,
  signApnsJwt,
  type ApnsRequest,
  type ApnsResponse,
} from "./apns.js";
import { createPushNotifications } from "./index.js";

const DEVICE_TOKEN = "a".repeat(32) + "B".repeat(32);
const SANDBOX_TOKEN = `apns:sandbox:${DEVICE_TOKEN}`;

function decodeSegment(segment: string): unknown {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
}

function createKeys() {
  return generateKeyPairSync("ec", { namedCurve: "prime256v1" });
}

describe("parseApnsToken", () => {
  test("accepts sandbox and production tokens and lowercases the hex", () => {
    expect(parseApnsToken(SANDBOX_TOKEN)).toEqual({
      environment: "sandbox",
      deviceToken: DEVICE_TOKEN.toLowerCase(),
    });
    expect(parseApnsToken(` apns:production:${"0".repeat(64)} `)).toEqual({
      environment: "production",
      deviceToken: "0".repeat(64),
    });
  });

  test("rejects unknown environments, non-hex and Expo tokens", () => {
    expect(parseApnsToken(`apns:staging:${DEVICE_TOKEN}`)).toBeNull();
    expect(parseApnsToken(`apns:sandbox:${"z".repeat(64)}`)).toBeNull();
    expect(parseApnsToken("apns:sandbox:abcd")).toBeNull();
    expect(parseApnsToken("ExponentPushToken[device]")).toBeNull();
  });
});

describe("signApnsJwt", () => {
  test("produces an ES256 JWT that verifies with the matching public key", () => {
    const { privateKey, publicKey } = createKeys();
    const jwt = signApnsJwt({
      key: privateKey,
      keyId: "KEY123",
      teamId: "TEAM456",
      issuedAtSeconds: 1_800_000_000,
    });
    const [header, claims, signature] = jwt.split(".");

    expect(decodeSegment(header!)).toEqual({ alg: "ES256", kid: "KEY123" });
    expect(decodeSegment(claims!)).toEqual({ iss: "TEAM456", iat: 1_800_000_000 });
    const raw = Buffer.from(signature!, "base64url");
    expect(raw).toHaveLength(64);
    expect(
      verify(
        "sha256",
        Buffer.from(`${header}.${claims}`),
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        raw,
      ),
    ).toBe(true);
  });

  test("the cache reuses a token for 50 minutes and signs a fresh one afterwards", async () => {
    const { privateKey } = createKeys();
    let now = Date.parse("2026-12-09T00:00:00.000Z");
    let loads = 0;
    const cache = new ApnsJwtCache({
      keyId: "KEY123",
      teamId: "TEAM456",
      now: () => now,
      loadKey: async () => {
        loads += 1;
        return privateKey;
      },
    });

    const first = await cache.get();
    now += 49 * 60 * 1000;
    expect(await cache.get()).toBe(first);
    now += 2 * 60 * 1000;
    const second = await cache.get();
    expect(second).not.toBe(first);
    expect(decodeSegment(second.split(".")[1]!)).toEqual({
      iss: "TEAM456",
      iat: Math.floor(now / 1000),
    });
    expect(loads).toBe(2);
  });
});

describe("buildApnsPayload", () => {
  test("permission attention is time-sensitive, threaded per agent, with ids as custom data", () => {
    const payload = JSON.parse(
      buildApnsPayload(
        {
          title: "Agent needs permission",
          body: "Run rm?",
          data: { serverId: "srv", workspaceId: "ws", agentId: "agent-1", reason: "permission" },
        },
        { kind: "agent", reason: "permission" },
      ),
    );
    expect(payload).toEqual({
      aps: {
        alert: { title: "Agent needs permission", body: "Run rm?" },
        sound: "default",
        "interruption-level": "time-sensitive",
        "thread-id": "agentId:agent-1",
      },
      serverId: "srv",
      workspaceId: "ws",
      agentId: "agent-1",
      reason: "permission",
    });
  });

  test("finished attention is active and long bodies are truncated", () => {
    const payload = JSON.parse(
      buildApnsPayload(
        { title: "Agent finished", body: "x".repeat(5000), data: { agentId: "a" } },
        { kind: "agent", reason: "finished" },
      ),
    );
    expect(payload.aps["interruption-level"]).toBe("active");
    expect(payload.aps.alert.body).toHaveLength(1000);
  });
});

describe("ApnsService", () => {
  const config = {
    keyPath: "/unused.p8",
    keyId: "KEY123",
    teamId: "TEAM456",
    topic: "page.juns.paseo",
  };

  test("posts to the token's environment host with provider-token headers", async () => {
    const { privateKey } = createKeys();
    const requests: ApnsRequest[] = [];
    const service = new ApnsService({
      logger: pino({ level: "silent" }),
      config,
      revokeToken: () => undefined,
      loadKey: async () => privateKey,
      send: async (request) => {
        requests.push(request);
        return { status: 200, body: "" };
      },
    });

    await service.sendPush(
      [SANDBOX_TOKEN, `apns:production:${"1".repeat(64)}`],
      { title: "Agent finished", body: "Done", data: { agentId: "a" } },
      { kind: "agent", reason: "finished" },
    );

    expect(requests.map((request) => [request.origin, request.path])).toEqual([
      ["https://api.sandbox.push.apple.com", `/3/device/${DEVICE_TOKEN.toLowerCase()}`],
      ["https://api.push.apple.com", `/3/device/${"1".repeat(64)}`],
    ]);
    expect(requests[0]!.headers).toMatchObject({
      "apns-topic": "page.juns.paseo",
      "apns-push-type": "alert",
      "apns-priority": "10",
    });
    expect(requests[0]!.headers.authorization).toMatch(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  });

  test("revokes tokens APNs reports as unregistered or bad, keeps others", async () => {
    const { privateKey } = createKeys();
    const responses: Record<string, ApnsResponse> = {
      ["a".repeat(64)]: { status: 410, body: JSON.stringify({ reason: "Unregistered" }) },
      ["b".repeat(64)]: { status: 400, body: JSON.stringify({ reason: "BadDeviceToken" }) },
      ["c".repeat(64)]: { status: 429, body: JSON.stringify({ reason: "TooManyRequests" }) },
    };
    const revoked: string[] = [];
    const service = new ApnsService({
      logger: pino({ level: "silent" }),
      config,
      revokeToken: (token) => revoked.push(token),
      loadKey: async () => privateKey,
      send: async (request) => responses[request.path.replace("/3/device/", "")]!,
    });

    await service.sendPush(
      ["a", "b", "c"].map((c) => `apns:production:${c.repeat(64)}`),
      { title: "t", body: "b" },
    );

    expect(revoked).toEqual([
      `apns:production:${"a".repeat(64)}`,
      `apns:production:${"b".repeat(64)}`,
    ]);
  });
});

describe("push notifications with APNs tokens", () => {
  test("stores APNs tokens canonically, ignores malformed ones and routes kind to delivery", async () => {
    const home = createTempDirSync("paseo-apns-");
    const filePath = path.join(home, "push-tokens.json");
    const deliveries: unknown[] = [];
    const push = createPushNotifications({
      logger: pino({ level: "silent" }),
      filePath,
      now: () => Date.parse("2026-12-09T00:00:00.000Z"),
      deliver: async (tokens, _payload, kind) => {
        deliveries.push({ tokens, kind });
      },
    });

    push.renew({ token: SANDBOX_TOKEN, auth });
    push.renew({ token: "apns:sandbox:nothex", auth });
    push.renew({ token: "ExponentPushToken[expo]", auth });
    await push.send(
      push.registrations(),
      { title: "t", body: "b" },
      { kind: "agent", reason: "permission" },
    );

    const canonical = `apns:sandbox:${DEVICE_TOKEN.toLowerCase()}`;
    expect(deliveries).toEqual([
      {
        tokens: [canonical, "ExponentPushToken[expo]"],
        kind: { kind: "agent", reason: "permission" },
      },
    ]);
    expect(
      JSON.parse(readFileSync(filePath, "utf8")).subscriptions.map(
        (entry: { token: string }) => entry.token,
      ),
    ).toEqual([canonical, "ExponentPushToken[expo]"]);

    push.revoke(SANDBOX_TOKEN);
    await push.send(push.registrations(), { title: "t", body: "b" });
    expect(deliveries[1]).toEqual({ tokens: ["ExponentPushToken[expo]"], kind: undefined });
  });

  test("without an APNs config, APNs tokens are kept and only Expo tokens are sent", async () => {
    const home = createTempDirSync("paseo-apns-");
    const expoBodies: unknown[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const messages = JSON.parse(String(init?.body)) as unknown[];
      expoBodies.push(messages);
      return new Response(JSON.stringify({ data: messages.map(() => ({ status: "ok" })) }));
    }) as typeof fetch;
    try {
      const push = createPushNotifications({
        logger: pino({ level: "silent" }),
        filePath: path.join(home, "push-tokens.json"),
        apns: null,
      });
      push.renew({ token: SANDBOX_TOKEN, auth });
      push.renew({ token: "ExponentPushToken[expo]", auth });
      await push.send(push.registrations(), { title: "t", body: "b" });

      expect(expoBodies).toEqual([[expect.objectContaining({ to: "ExponentPushToken[expo]" })]]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
