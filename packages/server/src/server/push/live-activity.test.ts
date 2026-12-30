import { generateKeyPairSync } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createTempDirSync } from "../../test-utils/temp-dir.js";
import path from "node:path";
import pino from "pino";
import { describe, expect, test } from "vitest";
import { OWNER_PUSH_AUTH as auth } from "../test-utils/recording-push-notifications.js";

import type { ApnsRequest } from "./apns.js";
import { createPushNotifications } from "./index.js";
import {
  attachLiveActivityUpdates,
  buildLiveActivityPayload,
  LIVE_ACTIVITY_MIN_INTERVAL_MS,
  LiveActivityPublisher,
  parseLiveActivityToken,
  type LiveActivityAgentEvent,
  type LiveActivityAgentState,
  type LiveActivityUpdate,
} from "./live-activity.js";

const AGENT_ID = "3f1c2a9e-7b4d-4e7a-9a51-0c8d2f6e1b23";
const HEX = "ab".repeat(32);
const LA_TOKEN = `apns-la:sandbox:${AGENT_ID}:${HEX.toUpperCase()}`;

describe("parseLiveActivityToken", () => {
  test("splits environment, activity id and lowercased device token", () => {
    expect(parseLiveActivityToken(LA_TOKEN)).toEqual({
      environment: "sandbox",
      activityId: AGENT_ID,
      deviceToken: HEX,
    });
    expect(parseLiveActivityToken(`apns-la:production:agent_1.x:${"0".repeat(64)}`)).toEqual({
      environment: "production",
      activityId: "agent_1.x",
      deviceToken: "0".repeat(64),
    });
  });

  test("rejects malformed tokens", () => {
    expect(parseLiveActivityToken(`apns-la:staging:${AGENT_ID}:${HEX}`)).toBeNull();
    expect(parseLiveActivityToken(`apns-la:sandbox::${HEX}`)).toBeNull();
    expect(parseLiveActivityToken(`apns-la:sandbox:a:b:${HEX}`)).toBeNull();
    expect(parseLiveActivityToken(`apns-la:sandbox:${AGENT_ID}:xyz`)).toBeNull();
    expect(parseLiveActivityToken(`apns:sandbox:${HEX}`)).toBeNull();
  });
});

describe("buildLiveActivityPayload", () => {
  test("an update carries the content state and timestamp", () => {
    expect(
      JSON.parse(
        buildLiveActivityPayload({
          activityId: AGENT_ID,
          event: "update",
          contentState: {
            status: "waiting",
            agentTitle: "Fix   login\nbug",
            hostName: "Mac mini",
            detail: "Bash",
            updatedAt: 1_800_000_000,
          },
        }),
      ),
    ).toEqual({
      aps: {
        timestamp: 1_800_000_000,
        event: "update",
        "content-state": {
          status: "waiting",
          agentTitle: "Fix login bug",
          hostName: "Mac mini",
          detail: "Bash",
          updatedAt: 1_800_000_000,
        },
      },
    });
  });

  test("an end dismisses after 15 minutes and clips long details", () => {
    const payload = JSON.parse(
      buildLiveActivityPayload({
        activityId: AGENT_ID,
        event: "end",
        contentState: {
          status: "error",
          agentTitle: "t",
          hostName: "h",
          detail: "x".repeat(500),
          updatedAt: 1_800_000_000,
        },
      }),
    );
    expect(payload.aps.event).toBe("end");
    expect(payload.aps["dismissal-date"]).toBe(1_800_000_000 + 900);
    expect(payload.aps["content-state"].detail).toHaveLength(200);
  });
});

function createHarness() {
  let now = 1_800_000_000_000;
  const sent: LiveActivityUpdate[] = [];
  const timers: { at: number; callback: () => void; cleared: boolean }[] = [];
  const publisher = new LiveActivityPublisher({
    hostName: () => "Mac mini",
    send: async (update) => {
      sent.push(update);
    },
    now: () => now,
    setTimer: (callback, ms) => {
      const timer = { at: now + ms, callback, cleared: false };
      timers.push(timer);
      return timer as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (timer) => {
      (timer as unknown as { cleared: boolean }).cleared = true;
    },
  });
  async function advance(ms: number) {
    now += ms;
    for (const timer of timers) {
      if (!timer.cleared && timer.at <= now) {
        timer.cleared = true;
        timer.callback();
      }
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  function state(overrides: Partial<LiveActivityAgentState>): LiveActivityAgentState {
    return {
      agentId: AGENT_ID,
      lifecycle: "running",
      title: "Fix login",
      pendingPermission: null,
      ...overrides,
    };
  }
  const summary = () =>
    sent.map((update) => [update.event, update.contentState.status, update.contentState.detail]);
  return { publisher, advance, state, sent, summary, now: () => now };
}

describe("LiveActivityPublisher", () => {
  test("sends status changes only, at most one per 2 s, collapsing a burst to its latest state", async () => {
    const h = createHarness();
    h.publisher.handleAgentState(h.state({ lifecycle: "running" }));
    h.publisher.handleAgentState(h.state({ lifecycle: "running" }));
    await h.advance(0);
    expect(h.summary()).toEqual([["update", "running", undefined]]);

    await h.advance(500);
    h.publisher.handleAgentState(h.state({ pendingPermission: { name: "Bash", title: "Run ls" } }));
    await h.advance(500);
    expect(h.sent).toHaveLength(1);

    await h.advance(LIVE_ACTIVITY_MIN_INTERVAL_MS - 1000);
    expect(h.summary()).toEqual([
      ["update", "running", undefined],
      ["update", "waiting", "Run ls"],
    ]);
    expect(h.sent[1]!.contentState.updatedAt).toBe(Math.floor(h.now() / 1000));

    // waiting -> running -> waiting inside the window: nothing new to show.
    await h.advance(100);
    h.publisher.handleAgentState(h.state({ lifecycle: "running" }));
    h.publisher.handleAgentState(h.state({ pendingPermission: { name: "Bash", title: "Run ls" } }));
    await h.advance(LIVE_ACTIVITY_MIN_INTERVAL_MS);
    expect(h.sent).toHaveLength(2);
  });

  test("end is sent at once, inside the window, and replaces the pending update", async () => {
    const h = createHarness();
    h.publisher.handleAgentState(h.state({ lifecycle: "running" }));
    await h.advance(100);
    h.publisher.handleAgentState(h.state({ pendingPermission: { name: "AskUserQuestion" } }));
    await h.advance(100);
    h.publisher.handleAgentState(h.state({ lifecycle: "idle" }));
    await h.advance(LIVE_ACTIVITY_MIN_INTERVAL_MS * 2);

    expect(h.summary()).toEqual([
      ["update", "running", undefined],
      ["end", "done", undefined],
    ]);
    expect(h.sent[1]!.contentState).toMatchObject({
      agentTitle: "Fix login",
      hostName: "Mac mini",
    });
  });

  test("errors end with their message; idle agents never seen working send nothing", async () => {
    const h = createHarness();
    h.publisher.handleAgentState(h.state({ lifecycle: "idle" }));
    h.publisher.handleAgentState(h.state({ lifecycle: "idle" }));
    await h.advance(0);
    expect(h.sent).toEqual([]);

    h.publisher.handleAgentState(h.state({ lifecycle: "running" }));
    h.publisher.handleAgentState(h.state({ lifecycle: "error", lastError: "Provider crashed" }));
    await h.advance(0);
    expect(h.summary()).toEqual([
      ["update", "running", undefined],
      ["end", "error", "Provider crashed"],
    ]);
  });

  test("removing a working agent ends its activity", async () => {
    const h = createHarness();
    h.publisher.handleAgentState(h.state({ lifecycle: "running" }));
    h.publisher.handleAgentRemoved(AGENT_ID, "Fix login");
    await h.advance(0);
    expect(h.summary()).toEqual([
      ["update", "running", undefined],
      ["end", "done", undefined],
    ]);
  });

  test("resolves the title at send time and keeps one agent's sends in order", async () => {
    const sent: LiveActivityUpdate[] = [];
    const publisher = new LiveActivityPublisher({
      hostName: () => "h",
      send: async (update) => {
        sent.push(update);
      },
      resolveTitle: async (_agentId, fallback) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return `stored ${fallback}`;
      },
    });
    publisher.handleAgentState({
      agentId: AGENT_ID,
      lifecycle: "running",
      title: "t",
      pendingPermission: null,
    });
    publisher.handleAgentState({
      agentId: AGENT_ID,
      lifecycle: "idle",
      title: "t",
      pendingPermission: null,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(sent.map((update) => [update.event, update.contentState.agentTitle])).toEqual([
      ["update", "stored t"],
      ["end", "stored t"],
    ]);
  });
});

describe("attachLiveActivityUpdates", () => {
  test("maps agent snapshots, skips internal agents and stops on detach", async () => {
    let listener: ((event: LiveActivityAgentEvent) => void) | null = null;
    const updates: LiveActivityUpdate[] = [];
    const detach = attachLiveActivityUpdates({
      agents: {
        subscribe(callback) {
          listener = callback;
          return () => {
            listener = null;
          };
        },
      },
      publisher: new LiveActivityPublisher({
        hostName: () => "h",
        send: async (update) => {
          updates.push(update);
        },
      }),
    });
    const agent = (overrides: object) => ({
      id: AGENT_ID,
      lifecycle: "running" as const,
      config: { title: "Fix login" },
      pendingPermissions: new Map(),
      ...overrides,
    });

    listener!({ type: "agent_state", agent: agent({ id: "internal", internal: true }) });
    listener!({
      type: "agent_state",
      agent: agent({ pendingPermissions: new Map([["p", { name: "Edit", title: "Edit a.ts" }]]) }),
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(updates.map((update) => [update.activityId, update.contentState.detail])).toEqual([
      [AGENT_ID, "Edit a.ts"],
    ]);

    detach();
    expect(listener).toBeNull();
  });
});

describe("push notifications with Live Activity tokens", () => {
  function setup(status = 200) {
    const home = createTempDirSync("paseo-live-activity-");
    const filePath = path.join(home, "push-tokens.json");
    const requests: ApnsRequest[] = [];
    const alertDeliveries: string[][] = [];
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const keyPath = path.join(home, "AuthKey.p8");
    writeFileSync(keyPath, privateKey.export({ format: "pem", type: "pkcs8" }).toString());
    const push = createPushNotifications({
      logger: pino({ level: "silent" }),
      filePath,
      now: () => Date.parse("2026-12-09T00:00:00.000Z"),
      apns: { keyPath, keyId: "KEY123", teamId: "TEAM456", topic: "page.juns.paseo" },
      apnsSend: async (request) => {
        requests.push(request);
        return { status, body: status === 200 ? "" : JSON.stringify({ reason: "Unregistered" }) };
      },
      deliver: async (tokens) => {
        alertDeliveries.push(tokens);
      },
    });
    const storedTokens = () =>
      JSON.parse(readFileSync(filePath, "utf8")).subscriptions.map(
        (entry: { token: string }) => entry.token,
      );
    return { push, requests, alertDeliveries, storedTokens };
  }

  const update = (event: "update" | "end", activityId = AGENT_ID): LiveActivityUpdate => ({
    activityId,
    event,
    contentState: { status: "running", agentTitle: "t", hostName: "h", updatedAt: 1 },
  });

  test("Live Activity tokens get liveactivity pushes only, and an end revokes them", async () => {
    const { push, requests, alertDeliveries, storedTokens } = setup();
    const canonical = `apns-la:sandbox:${AGENT_ID}:${HEX}`;
    push.renew({ token: LA_TOKEN, auth });
    push.renew({ token: `apns-la:sandbox:other-agent:${"cd".repeat(32)}`, auth });
    push.renew({ token: `apns:sandbox:${"ef".repeat(32)}`, auth });
    push.renew({ token: "apns-la:sandbox:bad", auth });
    expect(storedTokens()).toEqual([
      canonical,
      `apns-la:sandbox:other-agent:${"cd".repeat(32)}`,
      `apns:sandbox:${"ef".repeat(32)}`,
    ]);

    await push.send(push.registrations(), { title: "Agent finished", body: "Done" });
    expect(alertDeliveries).toEqual([[`apns:sandbox:${"ef".repeat(32)}`]]);

    await push.sendLiveActivity(push.registrations(), update("update"));
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      origin: "https://api.sandbox.push.apple.com",
      path: `/3/device/${HEX}`,
      headers: {
        "apns-push-type": "liveactivity",
        "apns-topic": "page.juns.paseo.push-type.liveactivity",
        "apns-priority": "10",
      },
    });
    expect(JSON.parse(requests[0]!.body).aps.event).toBe("update");

    await push.sendLiveActivity(push.registrations(), update("end"));
    expect(requests).toHaveLength(2);
    expect(storedTokens()).not.toContain(canonical);

    await push.sendLiveActivity(push.registrations(), update("update"));
    expect(requests).toHaveLength(2);
  });

  test("APNs Unregistered revokes the Live Activity token", async () => {
    const { push, storedTokens } = setup(410);
    push.renew({ token: LA_TOKEN, auth });
    await push.sendLiveActivity(push.registrations(), update("update"));
    expect(storedTokens()).toEqual([]);
  });

  test("does not send to a token taken over after authorization", async () => {
    const { push, requests } = setup();
    push.renew({ token: LA_TOKEN, auth });
    const allowed = push.registrations();
    push.renew({ token: LA_TOKEN, auth: { ...auth, sessionId: "new-session" } });

    await push.sendLiveActivity(allowed, update("update"));
    expect(requests).toEqual([]);

    await push.sendLiveActivity(push.registrations(), update("update"));
    expect(requests).toHaveLength(1);
  });

  test.each(["update", "end"] as const)(
    "Live Activity %s respects each token's hidePreviews",
    async (event) => {
      const { push, requests } = setup();
      const privateHex = "cd".repeat(32);
      push.renew({ token: LA_TOKEN, auth, preferences: { hidePreviews: false } });
      push.renew({
        token: `apns-la:sandbox:${AGENT_ID}:${privateHex}`,
        auth,
        preferences: { hidePreviews: true },
      });
      const state = {
        ...update(event).contentState,
        status: event === "end" ? ("error" as const) : ("waiting" as const),
        agentTitle: "Project checkout",
        detail: "Pending approval for the checkout",
      };

      await push.sendLiveActivity(push.registrations(), { ...update(event), contentState: state });

      const aps = { event, timestamp: 1, ...(event === "end" ? { "dismissal-date": 901 } : {}) };
      expect(
        requests.map(({ path: devicePath, body }) => ({
          path: devicePath,
          body: JSON.parse(body),
        })),
      ).toEqual([
        { path: `/3/device/${HEX}`, body: { aps: { ...aps, "content-state": state } } },
        {
          path: `/3/device/${privateHex}`,
          body: {
            aps: {
              ...aps,
              "content-state": {
                status: state.status,
                agentTitle: "Paseo",
                hostName: "",
                updatedAt: 1,
              },
            },
          },
        },
      ]);
    },
  );
});
