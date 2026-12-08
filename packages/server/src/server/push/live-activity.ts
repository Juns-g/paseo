import type { ApnsEnvironment, ApnsToken } from "./apns.js";

/**
 * A Live Activity push token, registered through `register_push_token` like an alert token:
 * `apns-la:<sandbox|production>:<activityId>:<hex token>`. `activityId` is the Paseo agent ID the
 * activity follows; the daemon routes that agent's state changes to it.
 */
export const LIVE_ACTIVITY_TOKEN_PREFIX = "apns-la:";

export interface LiveActivityToken extends ApnsToken {
  activityId: string;
}

const LIVE_ACTIVITY_TOKEN_PATTERN =
  /^apns-la:(sandbox|production):([A-Za-z0-9._-]{1,128}):([0-9a-fA-F]{64,200})$/;

export function isLiveActivityToken(token: string): boolean {
  return token.trim().startsWith(LIVE_ACTIVITY_TOKEN_PREFIX);
}

export function parseLiveActivityToken(token: string): LiveActivityToken | null {
  const match = LIVE_ACTIVITY_TOKEN_PATTERN.exec(token.trim());
  if (!match) return null;
  return {
    environment: match[1] as ApnsEnvironment,
    activityId: match[2]!,
    deviceToken: match[3]!.toLowerCase(),
  };
}

export function formatLiveActivityToken(token: LiveActivityToken): string {
  return `${LIVE_ACTIVITY_TOKEN_PREFIX}${token.environment}:${token.activityId}:${token.deviceToken}`;
}

export type LiveActivityStatus = "running" | "waiting" | "done" | "error";

/** The iOS `ActivityAttributes.ContentState`; field names and types are the app contract. */
export interface LiveActivityContentState {
  status: LiveActivityStatus;
  agentTitle: string;
  hostName: string;
  detail?: string;
  /** Unix epoch seconds. */
  updatedAt: number;
}

export interface LiveActivityUpdate {
  activityId: string;
  event: "update" | "end";
  contentState: LiveActivityContentState;
}

const MAX_TEXT_CHARS = 200;

function clip(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX_TEXT_CHARS ? `${flat.slice(0, MAX_TEXT_CHARS - 1)}…` : flat;
}

export function buildLiveActivityPayload(update: LiveActivityUpdate): string {
  const { contentState } = update;
  const state: LiveActivityContentState = {
    status: contentState.status,
    agentTitle: clip(contentState.agentTitle),
    hostName: clip(contentState.hostName),
    ...(contentState.detail ? { detail: clip(contentState.detail) } : {}),
    updatedAt: contentState.updatedAt,
  };
  return JSON.stringify({
    aps: {
      timestamp: contentState.updatedAt,
      event: update.event,
      "content-state": state,
      // Ended activities leave the Lock Screen after 15 minutes instead of iOS's 4 hours.
      ...(update.event === "end" ? { "dismissal-date": contentState.updatedAt + 15 * 60 } : {}),
    },
  });
}

/** The slice of an agent snapshot that decides its Live Activity. */
export interface LiveActivityAgentState {
  agentId: string;
  lifecycle: "initializing" | "idle" | "running" | "error" | "closed";
  title: string;
  pendingPermission: { title?: string; name: string } | null;
  lastError?: string;
}

interface Observed {
  status: LiveActivityStatus;
  detail?: string;
}

function observe(agent: LiveActivityAgentState): Observed | null {
  if (agent.pendingPermission) {
    return {
      status: "waiting",
      detail: agent.pendingPermission.title ?? agent.pendingPermission.name,
    };
  }
  switch (agent.lifecycle) {
    case "initializing":
    case "running":
      return { status: "running" };
    case "error":
      return { status: "error", ...(agent.lastError ? { detail: agent.lastError } : {}) };
    case "idle":
    case "closed":
      return { status: "done" };
  }
}

function isTerminal(status: LiveActivityStatus): boolean {
  return status === "done" || status === "error";
}

export const LIVE_ACTIVITY_MIN_INTERVAL_MS = 2000;

interface AgentActivity {
  /** Last status observed, sent or not. */
  observed: Observed | null;
  /** Last status sent to the activity. */
  sent: Observed | null;
  sentAt: number;
  pending: { update: LiveActivityUpdate; timer: ReturnType<typeof setTimeout> } | null;
  /** Sends for one agent go out in order, so an end never overtakes its last update. */
  chain: Promise<void>;
}

/**
 * Turns agent snapshots into Live Activity pushes. Only status changes are sent, at most one per
 * agent every `LIVE_ACTIVITY_MIN_INTERVAL_MS` (a burst collapses into its latest state). `end`
 * (finished or failed after work this daemon saw) is sent at once and replaces a pending update.
 */
export class LiveActivityPublisher {
  private readonly agents = new Map<string, AgentActivity>();

  constructor(
    private readonly options: {
      hostName: () => string;
      send: (update: LiveActivityUpdate) => Promise<void>;
      /** The agent's display title at send time; `fallback` is the snapshot's own title. */
      resolveTitle?: (agentId: string, fallback: string) => Promise<string>;
      now?: () => number;
      setTimer?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
      clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
      onError?: (error: unknown) => void;
    },
  ) {}

  handleAgentState(agent: LiveActivityAgentState): void {
    const next = observe(agent);
    if (!next) return;
    const activity = this.activity(agent.agentId);
    const previous = activity.observed;
    activity.observed = next;
    if (previous && previous.status === next.status && previous.detail === next.detail) return;
    if (isTerminal(next.status)) {
      // A finished or failed agent ends its activity only after work this daemon watched.
      if (!previous || isTerminal(previous.status)) return;
      this.flushEnd(agent, activity, next);
      return;
    }
    this.schedule(agent.agentId, activity, this.update(agent, "update", next));
  }

  handleAgentRemoved(agentId: string, title: string): void {
    const activity = this.agents.get(agentId);
    if (!activity) return;
    if (activity.observed && !isTerminal(activity.observed.status)) {
      this.flushEnd({ agentId, title }, activity, { status: "done" });
    }
    this.cancelPending(activity);
    this.agents.delete(agentId);
  }

  dispose(): void {
    for (const activity of this.agents.values()) this.cancelPending(activity);
    this.agents.clear();
  }

  private activity(agentId: string): AgentActivity {
    let activity = this.agents.get(agentId);
    if (!activity) {
      activity = {
        observed: null,
        sent: null,
        sentAt: Number.NEGATIVE_INFINITY,
        pending: null,
        chain: Promise.resolve(),
      };
      this.agents.set(agentId, activity);
    }
    return activity;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private update(
    agent: Pick<LiveActivityAgentState, "agentId" | "title">,
    event: LiveActivityUpdate["event"],
    observed: Observed,
  ): LiveActivityUpdate {
    return {
      activityId: agent.agentId,
      event,
      contentState: {
        status: observed.status,
        agentTitle: agent.title,
        hostName: this.options.hostName(),
        ...(observed.detail ? { detail: observed.detail } : {}),
        updatedAt: Math.floor(this.now() / 1000),
      },
    };
  }

  private flushEnd(
    agent: Pick<LiveActivityAgentState, "agentId" | "title">,
    activity: AgentActivity,
    observed: Observed,
  ): void {
    this.cancelPending(activity);
    this.deliver(activity, this.update(agent, "end", observed), observed);
  }

  private schedule(agentId: string, activity: AgentActivity, update: LiveActivityUpdate): void {
    this.cancelPending(activity);
    const wait = activity.sentAt + LIVE_ACTIVITY_MIN_INTERVAL_MS - this.now();
    if (wait <= 0) {
      this.deliverUnlessSent(activity, update);
      return;
    }
    const setTimer = this.options.setTimer ?? setTimeout;
    const timer = setTimer(() => {
      const current = this.agents.get(agentId);
      if (!current || current.pending?.timer !== timer) return;
      current.pending = null;
      this.deliverUnlessSent(current, {
        ...update,
        contentState: { ...update.contentState, updatedAt: Math.floor(this.now() / 1000) },
      });
    }, wait);
    timer.unref?.();
    activity.pending = { update, timer };
  }

  private deliverUnlessSent(activity: AgentActivity, update: LiveActivityUpdate): void {
    const { status, detail } = update.contentState;
    if (activity.sent?.status === status && activity.sent.detail === detail) return;
    this.deliver(activity, update, { status, ...(detail ? { detail } : {}) });
  }

  private deliver(activity: AgentActivity, update: LiveActivityUpdate, observed: Observed): void {
    activity.sent = observed;
    activity.sentAt = this.now();
    activity.chain = activity.chain
      .then(() => this.sendWithTitle(update))
      .catch((error) => this.options.onError?.(error));
  }

  private async sendWithTitle(update: LiveActivityUpdate): Promise<void> {
    const { resolveTitle, send } = this.options;
    const agentTitle = resolveTitle
      ? await resolveTitle(update.activityId, update.contentState.agentTitle)
      : update.contentState.agentTitle;
    await send({ ...update, contentState: { ...update.contentState, agentTitle } });
  }

  private cancelPending(activity: AgentActivity): void {
    if (!activity.pending) return;
    (this.options.clearTimer ?? clearTimeout)(activity.pending.timer);
    activity.pending = null;
  }
}

/** Agent events the publisher reads; a structural slice of `AgentManager.subscribe`. */
export type LiveActivityAgentEvent =
  | {
      type: "agent_state";
      agent: {
        id: string;
        lifecycle: LiveActivityAgentState["lifecycle"];
        internal?: boolean;
        background?: boolean;
        config: { title?: string | null };
        pendingPermissions: ReadonlyMap<string, { title?: string; name: string }>;
        lastError?: string;
      };
    }
  | { type: "agent_removed"; agentId: string; internal: boolean }
  | { type: string };

export interface LiveActivityAgentSource {
  subscribe(
    callback: (event: LiveActivityAgentEvent) => void,
    options?: { replayState?: boolean },
  ): () => void;
}

/** Feeds agent state into a `LiveActivityPublisher`; returns the detach function. */
export function attachLiveActivityUpdates(input: {
  agents: LiveActivityAgentSource;
  publisher: LiveActivityPublisher;
}): () => void {
  const titles = new Map<string, string>();
  const unsubscribe = input.agents.subscribe(
    (event) => {
      if (event.type === "agent_removed" && "agentId" in event) {
        input.publisher.handleAgentRemoved(event.agentId, titles.get(event.agentId) ?? "");
        titles.delete(event.agentId);
        return;
      }
      if (event.type !== "agent_state" || !("agent" in event)) return;
      const { agent } = event;
      // Internal and background agents never raise attention, so they get no activity either.
      if (agent.internal || agent.background) return;
      const title = agent.config.title ?? "";
      titles.set(agent.id, title);
      const [permission] = agent.pendingPermissions.values();
      input.publisher.handleAgentState({
        agentId: agent.id,
        lifecycle: agent.lifecycle,
        title,
        pendingPermission: permission ? { title: permission.title, name: permission.name } : null,
        ...(agent.lastError ? { lastError: agent.lastError } : {}),
      });
    },
    { replayState: false },
  );
  return () => {
    unsubscribe();
    input.publisher.dispose();
  };
}
