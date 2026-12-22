import type pino from "pino";
import {
  normalizeNotificationPreferences,
  shouldDeliverNotification,
  type NotificationKind,
  type NotificationPreferences,
  type NotificationPreferencesInput,
} from "@getpaseo/protocol/notification-preferences";

import {
  ApnsService,
  formatApnsToken,
  isApnsToken,
  parseApnsToken,
  type ApnsConfig,
  type ApnsSend,
} from "./apns.js";
import {
  buildLiveActivityPayload,
  formatLiveActivityToken,
  isLiveActivityToken,
  parseLiveActivityToken,
  type LiveActivityUpdate,
} from "./live-activity.js";
import { PushService, type PushPayload } from "./push-service.js";
import { redactPushPayload } from "./redact.js";
import { PushTokenStore } from "./token-store.js";

export type { PushPayload };
export type { ApnsConfig } from "./apns.js";

const PUSH_TOKEN_LEASE_MS = 48 * 60 * 60 * 1000;

// COMPAT(pushNotificationPreferences): added in v0.18.0, remove after 2027-06-01.
// Mobile apps predating notification preferences cannot opt back into finished pushes, so
// tokens registered without explicit preferences retain the pre-v0.18 push filter.
const LEGACY_PUSH_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  enabled: true,
  hidePreviews: false,
  events: {
    agentPermission: true,
    agentError: false,
    agentFinished: true,
    terminalNeedsInput: true,
    terminalFinished: true,
  },
  plugins: {
    enabled: true,
    muted: [],
  },
};

export interface PushNotifications {
  renew(token: string, preferences?: NotificationPreferencesInput): void;
  revoke(token: string): void;
  send(payload: PushPayload, kind?: NotificationKind): Promise<void>;
}

export type PushNotificationSender = Pick<PushNotifications, "send">;

export interface DaemonPushNotifications extends PushNotifications {
  /**
   * Sends one Live Activity update or end to every `apns-la:` token registered for
   * `update.activityId`. An end also revokes those tokens: the activity is over.
   */
  sendLiveActivity(update: LiveActivityUpdate): Promise<void>;
}

export function createPushNotifications(options: {
  logger: pino.Logger;
  filePath: string;
  now?: () => number;
  /** Direct APNs delivery for `apns:` tokens; `null` keeps those tokens but skips their sends. */
  apns?: ApnsConfig | null;
  deliver?: (tokens: string[], payload: PushPayload, kind?: NotificationKind) => Promise<void>;
  /** Replaces the HTTP/2 transport to APNs; tests only. */
  apnsSend?: ApnsSend;
}): DaemonPushNotifications {
  const now = options.now ?? Date.now;
  const store = new PushTokenStore(options.logger, options.filePath, now, PUSH_TOKEN_LEASE_MS);
  const revokeToken = (token: string) => store.revokeToken(token);
  const service = new PushService({ logger: options.logger, revokeToken });
  const apns = options.apns
    ? new ApnsService({
        logger: options.logger,
        config: options.apns,
        revokeToken,
        ...(options.apnsSend ? { send: options.apnsSend } : {}),
      })
    : null;
  let loggedMissingApnsConfig = false;
  async function deliverByTransport(
    tokens: string[],
    payload: PushPayload,
    kind?: NotificationKind,
  ): Promise<void> {
    const expoTokens = tokens.filter((token) => !isApnsToken(token));
    const apnsTokens = tokens.filter(isApnsToken);
    if (apnsTokens.length > 0 && !apns && !loggedMissingApnsConfig) {
      loggedMissingApnsConfig = true;
      options.logger.debug(
        { apnsTokenCount: apnsTokens.length },
        "Skipping APNs push: daemon.apns is not configured",
      );
    }
    await Promise.all([
      expoTokens.length > 0 ? service.sendPush(expoTokens, payload) : undefined,
      apns && apnsTokens.length > 0 ? apns.sendPush(apnsTokens, payload, kind) : undefined,
    ]);
  }
  const deliver = options.deliver ?? deliverByTransport;

  return {
    renew(token, preferences) {
      const normalized = normalizePushToken(token);
      if (normalized === null) {
        options.logger.warn("Ignoring malformed APNs or Live Activity push token");
        return;
      }
      store.renewToken(normalized, preferences);
    },
    revoke(token) {
      store.revokeToken(normalizePushToken(token) ?? token);
    },
    async send(payload, kind) {
      // Live Activity tokens only take Live Activity pushes.
      const subscriptions = store
        .getActiveSubscriptions()
        .filter((entry) => !isLiveActivityToken(entry.token));
      const fullTokens: string[] = [];
      const redactedTokens: string[] = [];
      for (const entry of subscriptions) {
        const preferences =
          entry.preferences !== undefined
            ? normalizeNotificationPreferences(entry.preferences)
            : LEGACY_PUSH_NOTIFICATION_PREFERENCES;
        const eligible = kind ? shouldDeliverNotification(preferences, kind) : preferences.enabled;
        if (!eligible) continue;
        if (preferences.hidePreviews) {
          redactedTokens.push(entry.token);
        } else {
          fullTokens.push(entry.token);
        }
      }
      options.logger.info(
        {
          tokenCount: fullTokens.length + redactedTokens.length,
          fullTokenCount: fullTokens.length,
          redactedTokenCount: redactedTokens.length,
          activeTokenCount: subscriptions.length,
          kind,
        },
        "Sending push notification",
      );
      const deliveries: Promise<void>[] = [];
      if (fullTokens.length > 0) {
        deliveries.push(deliver(fullTokens, payload, kind));
      }
      if (redactedTokens.length > 0) {
        deliveries.push(deliver(redactedTokens, redactPushPayload(payload, kind), kind));
      }
      await Promise.all(deliveries);
    },
    async sendLiveActivity(update) {
      const targets = store.getActiveSubscriptions().flatMap(({ token, preferences }) => {
        const parsed = isLiveActivityToken(token) ? parseLiveActivityToken(token) : null;
        return parsed?.activityId === update.activityId
          ? [{ token, target: parsed, hidePreviews: preferences?.hidePreviews }]
          : [];
      });
      if (targets.length === 0) return;
      if (!apns) {
        if (!loggedMissingApnsConfig) {
          loggedMissingApnsConfig = true;
          options.logger.debug(
            { apnsTokenCount: targets.length },
            "Skipping APNs push: daemon.apns is not configured",
          );
        }
        return;
      }
      const body = buildLiveActivityPayload(update);
      const { status, updatedAt } = update.contentState;
      const redactedBody = buildLiveActivityPayload({
        ...update,
        contentState: { status, updatedAt, agentTitle: "Paseo", hostName: "" },
      });
      options.logger.info(
        { activityId: update.activityId, event: update.event, tokenCount: targets.length },
        "Sending Live Activity push",
      );
      await Promise.all(
        targets.map(({ token, target, hidePreviews }) =>
          apns.sendLiveActivity({ token, target, body: hidePreviews ? redactedBody : body }),
        ),
      );
      if (update.event === "end") {
        for (const { token } of targets) store.revokeToken(token);
      }
    },
  };
}

/**
 * Canonical stored form; `null` for an `apns:` or `apns-la:` token that does not parse. Expo tokens
 * pass through.
 */
function normalizePushToken(token: string): string | null {
  if (isLiveActivityToken(token)) {
    const parsed = parseLiveActivityToken(token);
    return parsed ? formatLiveActivityToken(parsed) : null;
  }
  if (!isApnsToken(token)) return token;
  const parsed = parseApnsToken(token);
  return parsed ? formatApnsToken(parsed) : null;
}
