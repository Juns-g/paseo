import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { lookup } from "node:dns";
import { readFile } from "node:fs/promises";
import http2 from "node:http2";
import type pino from "pino";
import type { NotificationKind } from "@getpaseo/protocol/notification-preferences";

import type { PushPayload } from "./push-service.js";

/**
 * Native iOS clients register their raw APNs device token through the same
 * `register_push_token` message Expo clients use, as `apns:<environment>:<hex token>`.
 * The environment selects the APNs host: development builds get sandbox tokens.
 */
export const APNS_TOKEN_PREFIX = "apns:";

export type ApnsEnvironment = "sandbox" | "production";

export interface ApnsToken {
  environment: ApnsEnvironment;
  deviceToken: string;
}

const APNS_TOKEN_PATTERN = /^apns:(sandbox|production):([0-9a-fA-F]{64,200})$/;

export function isApnsToken(token: string): boolean {
  return token.trim().startsWith(APNS_TOKEN_PREFIX);
}

export function parseApnsToken(token: string): ApnsToken | null {
  const match = APNS_TOKEN_PATTERN.exec(token.trim());
  if (!match) return null;
  return {
    environment: match[1] as ApnsEnvironment,
    deviceToken: match[2]!.toLowerCase(),
  };
}

export function formatApnsToken(token: ApnsToken): string {
  return `${APNS_TOKEN_PREFIX}${token.environment}:${token.deviceToken}`;
}

export const DEFAULT_APNS_TOPIC = "page.juns.paseo";

export interface ApnsConfig {
  keyPath: string;
  keyId: string;
  teamId: string;
  topic: string;
}

const APNS_HOSTS: Record<ApnsEnvironment, string> = {
  sandbox: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
};

// Apple rejects provider tokens older than an hour and throttles refreshes faster than 20 minutes.
const JWT_LIFETIME_MS = 50 * 60 * 1000;

function base64Url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

/** ES256 provider token for APNs token-based authentication. */
export function signApnsJwt(input: {
  key: KeyObject;
  keyId: string;
  teamId: string;
  issuedAtSeconds: number;
}): string {
  const header = base64Url(JSON.stringify({ alg: "ES256", kid: input.keyId }));
  const claims = base64Url(JSON.stringify({ iss: input.teamId, iat: input.issuedAtSeconds }));
  const signingInput = `${header}.${claims}`;
  // JWS wants the raw r||s signature, not DER.
  const signature = sign("sha256", Buffer.from(signingInput), {
    key: input.key,
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${base64Url(signature)}`;
}

export class ApnsJwtCache {
  private cached: { token: string; issuedAt: number } | null = null;

  constructor(
    private readonly options: {
      loadKey: () => Promise<KeyObject>;
      keyId: string;
      teamId: string;
      now: () => number;
    },
  ) {}

  async get(): Promise<string> {
    const now = this.options.now();
    if (this.cached && now - this.cached.issuedAt < JWT_LIFETIME_MS) return this.cached.token;
    const token = signApnsJwt({
      key: await this.options.loadKey(),
      keyId: this.options.keyId,
      teamId: this.options.teamId,
      issuedAtSeconds: Math.floor(now / 1000),
    });
    this.cached = { token, issuedAt: now };
    return token;
  }

  invalidate(): void {
    this.cached = null;
  }
}

export interface ApnsRequest {
  origin: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

export interface ApnsResponse {
  status: number;
  body: string;
}

export type ApnsSend = (request: ApnsRequest) => Promise<ApnsResponse>;

const MAX_BODY_CHARS = 1000;

/**
 * APNs payload for one notification. Custom data keys sit at the top level beside `aps`, so the
 * app reads `userInfo["agentId"]`, `userInfo["serverId"]`, … exactly as Expo clients read `data`.
 */
export function buildApnsPayload(payload: PushPayload, kind?: NotificationKind): string {
  const data = payload.data ?? {};
  const threadId = resolveThreadId(data);
  const extras = payload.apns;
  const full = extras?.bodySuffix ? `${payload.body}\n${extras.bodySuffix}` : payload.body;
  const body = full.length > MAX_BODY_CHARS ? `${full.slice(0, MAX_BODY_CHARS - 1)}…` : full;
  const aps: Record<string, unknown> = {
    alert: { title: payload.title, body },
    sound: "default",
    "interruption-level": isTimeSensitive(kind, data) ? "time-sensitive" : "active",
    ...(threadId ? { "thread-id": threadId } : {}),
    ...(extras?.category ? { category: extras.category } : {}),
  };
  const custom: Record<string, unknown> = {};
  for (const [key, value] of Object.entries({ ...data, ...extras?.data })) {
    if (key !== "aps") custom[key] = value;
  }
  return JSON.stringify({ aps, ...custom });
}

function resolveThreadId(data: Record<string, unknown>): string | null {
  for (const key of ["agentId", "terminalId", "pluginId"] as const) {
    const value = data[key];
    if (typeof value === "string" && value.length > 0) return `${key}:${value}`;
  }
  return null;
}

function isTimeSensitive(
  kind: NotificationKind | undefined,
  data: Record<string, unknown>,
): boolean {
  if (kind) {
    return (
      (kind.kind === "agent" && kind.reason === "permission") ||
      (kind.kind === "terminal" && kind.reason === "needs_input")
    );
  }
  return data.reason === "permission";
}

export class ApnsService {
  private readonly logger: pino.Logger;
  private readonly jwt: ApnsJwtCache;

  constructor(
    private readonly options: {
      logger: pino.Logger;
      config: ApnsConfig;
      revokeToken: (token: string) => void;
      send?: ApnsSend;
      now?: () => number;
      loadKey?: () => Promise<KeyObject>;
    },
  ) {
    this.logger = options.logger.child({ component: "apns" });
    let key: Promise<KeyObject> | null = null;
    this.jwt = new ApnsJwtCache({
      keyId: options.config.keyId,
      teamId: options.config.teamId,
      now: options.now ?? Date.now,
      loadKey:
        options.loadKey ??
        (() => {
          key ??= readFile(options.config.keyPath, "utf8").then((pem) => createPrivateKey(pem));
          // A failed read is retried on the next send rather than cached.
          key.catch(() => {
            key = null;
          });
          return key;
        }),
    });
  }

  async sendPush(tokens: string[], payload: PushPayload, kind?: NotificationKind): Promise<void> {
    const body = buildApnsPayload(payload, kind);
    await Promise.all(
      tokens.map((token) => {
        const parsed = parseApnsToken(token);
        if (!parsed) {
          this.options.revokeToken(token);
          return undefined;
        }
        return this.sendOne({
          token,
          target: parsed,
          pushType: "alert",
          topic: this.options.config.topic,
          body,
          ...(payload.apns?.collapseId ? { collapseId: payload.apns.collapseId } : {}),
        });
      }),
    );
  }

  /** One Live Activity update or end; `token` is the stored `apns-la:` form, used for revocation. */
  async sendLiveActivity(input: {
    token: string;
    target: ApnsToken;
    body: string;
  }): Promise<ApnsDeliveryResult> {
    return this.sendOne({
      ...input,
      pushType: "liveactivity",
      topic: `${this.options.config.topic}.push-type.liveactivity`,
    });
  }

  private async sendOne(input: {
    token: string;
    target: ApnsToken;
    pushType: "alert" | "liveactivity";
    topic: string;
    body: string;
    collapseId?: string;
  }): Promise<ApnsDeliveryResult> {
    const send = this.options.send ?? sendWithHttp2;
    const { environment, deviceToken } = input.target;
    try {
      const response = await send({
        origin: APNS_HOSTS[environment],
        path: `/3/device/${deviceToken}`,
        headers: {
          authorization: `bearer ${await this.jwt.get()}`,
          "apns-topic": input.topic,
          "apns-push-type": input.pushType,
          "apns-priority": "10",
          "content-type": "application/json",
          ...(input.collapseId ? { "apns-collapse-id": input.collapseId } : {}),
        },
        body: input.body,
      });
      if (response.status === 200) return "delivered";
      const reason = parseReason(response.body);
      this.logger.error(
        { status: response.status, reason, environment, pushType: input.pushType },
        "APNs push failed for token",
      );
      if (reason === "ExpiredProviderToken" || reason === "InvalidProviderToken") {
        this.jwt.invalidate();
      }
      if (response.status === 410 || reason === "BadDeviceToken" || reason === "Unregistered") {
        this.options.revokeToken(input.token);
        return "revoked";
      }
      return "failed";
    } catch (error) {
      this.logger.error({ err: error }, "Failed to send APNs push notification");
      return "failed";
    }
  }
}

export type ApnsDeliveryResult = "delivered" | "revoked" | "failed";

function parseReason(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as { reason?: unknown };
    return typeof parsed.reason === "string" ? parsed.reason : undefined;
  } catch {
    return undefined;
  }
}

const sessions = new Map<string, http2.ClientHttp2Session>();
const REQUEST_TIMEOUT_MS = 15_000;

function getSession(origin: string): http2.ClientHttp2Session {
  const existing = sessions.get(origin);
  if (existing && !existing.closed && !existing.destroyed) return existing;
  // IPv4: on hosts with a broken IPv6 route Node picks the AAAA record and the TLS handshake hangs
  // (seen on a Mac mini: curl falls back, node:http2 does not). APNs is reachable over IPv4.
  const session = http2.connect(origin, {
    lookup: (hostname, options, callback) => lookup(hostname, { ...options, family: 4 }, callback),
  });
  // Pushes are sparse; never keep the daemon alive for this socket.
  session.unref();
  const forget = () => {
    if (sessions.get(origin) === session) sessions.delete(origin);
  };
  session.on("close", forget);
  session.on("error", forget);
  session.on("goaway", forget);
  session.setTimeout(5 * 60 * 1000, () => session.close());
  sessions.set(origin, session);
  return session;
}

/** Sends one request over a reused HTTP/2 session per APNs host. */
export function sendWithHttp2(request: ApnsRequest): Promise<ApnsResponse> {
  return new Promise((resolve, reject) => {
    let stream: http2.ClientHttp2Stream;
    try {
      stream = getSession(request.origin).request({
        ":method": "POST",
        ":path": request.path,
        ...request.headers,
      });
    } catch (error) {
      reject(error);
      return;
    }
    let status = 0;
    const chunks: Buffer[] = [];
    stream.setTimeout(REQUEST_TIMEOUT_MS, () => {
      stream.close(http2.constants.NGHTTP2_CANCEL);
      reject(new Error("APNs request timed out"));
    });
    stream.on("response", (headers) => {
      status = Number(headers[":status"] ?? 0);
    });
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("end", () => resolve({ status, body: Buffer.concat(chunks).toString("utf8") }));
    stream.on("error", reject);
    stream.end(request.body);
  });
}
