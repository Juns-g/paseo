import { validateStructuredAgentResponse, type JsonSchema } from "../../agent-response-loop.js";
import type { AgentPermissionRequest } from "../../agent-sdk-types.js";

export type SubscriptionNotificationReason =
  | "host removed"
  | "finished"
  | "errored"
  | "needs permission"
  | "was closed"
  | "was canceled"
  | "was archived"
  | "was deleted";

export const subscriptionNotificationEvents = {
  "host removed": "errored",
  finished: "finished",
  errored: "errored",
  "needs permission": "permission-required",
  "was closed": "closed",
  "was canceled": "errored",
  "was archived": "closed",
  "was deleted": "closed",
} as const;

const NOTIFICATION_MESSAGE_LIMIT = 4000;
const NOTIFICATION_ERROR_LIMIT = 2000;

interface SubscriptionNotificationBodyInput {
  targetAgentId: string;
  serverId?: string;
  title: string;
  reason: SubscriptionNotificationReason;
  lastAssistantMessage: string | null;
  outputSchema?: JsonSchema;
  error?: string | null;
  permissionRequest?: AgentPermissionRequest;
  /** Set when a queued prompt was dropped before delivery because the target was archived or deleted. */
  undeliveredMessageId?: string;
}

function encodeReport(report: object): string {
  return JSON.stringify(report).replaceAll("<", "\\u003c");
}

function formatStructuredResponse(reply: string, schema: JsonSchema): string {
  const validated = validateStructuredAgentResponse(reply, schema);
  const report = validated.ok
    ? { valid: true, value: validated.value }
    : { valid: false, validationErrors: validated.errors, rawReply: reply };
  let body = encodeReport(report);
  if (body.length > NOTIFICATION_MESSAGE_LIMIT) {
    const omitted =
      "Use get_agent_activity with the child agent ID and server ID above for the full reply.";
    if (validated.ok) {
      body = encodeReport({ valid: true, omitted });
    } else {
      const excerpt = {
        valid: false,
        validationErrors: [validated.errors[0]?.slice(0, 300)],
        rawReply: reply.slice(0, 3000),
        omitted,
      };
      body = encodeReport(excerpt);
      // Escaping control characters or markup can make the encoded excerpt larger than its text.
      while (body.length > NOTIFICATION_MESSAGE_LIMIT) {
        excerpt.rawReply = excerpt.rawReply.slice(0, Math.floor(excerpt.rawReply.length / 2));
        body = encodeReport(excerpt);
      }
    }
  }
  return `<structured-response>\n${body}\n</structured-response>`;
}

function formatUndeliveredNotificationBody(
  params: SubscriptionNotificationBodyInput & {
    undeliveredMessageId: string;
    reason: "was archived" | "was deleted";
  },
): string {
  const label =
    params.title && params.title !== params.targetAgentId
      ? `${params.targetAgentId} (${params.title})`
      : params.targetAgentId;
  const sections = [
    `Agent ${label} ${params.reason} before your queued message (${params.undeliveredMessageId}) was delivered.`,
  ];
  if (params.serverId) sections.push(`Server: ${params.serverId}`);
  return sections.join("\n\n");
}

export function formatSubscriptionNotificationBody(
  params: SubscriptionNotificationBodyInput,
): string {
  if (
    params.undeliveredMessageId &&
    (params.reason === "was archived" || params.reason === "was deleted")
  ) {
    return formatUndeliveredNotificationBody({
      ...params,
      undeliveredMessageId: params.undeliveredMessageId,
      reason: params.reason,
    });
  }

  if (params.reason === "host removed") {
    return (
      `Host ${params.serverId} was removed.\n\n` +
      `Status of agent ${params.targetAgentId} (${params.title}) is unknown.\n\n` +
      `Server: ${params.serverId}\n\n` +
      "Your subscription to this agent has been removed."
    );
  }

  const statusLine = `Agent ${params.targetAgentId} (${params.title}) ${params.reason}.`;
  const sections = [statusLine];
  if (params.serverId) sections.push(`Server: ${params.serverId}`);

  if ((params.reason === "errored" || params.reason === "was canceled") && params.error?.trim()) {
    let errorDetail = params.error.trim();
    if (errorDetail.length > NOTIFICATION_ERROR_LIMIT) {
      const omitted = errorDetail.length - NOTIFICATION_ERROR_LIMIT;
      errorDetail = `${errorDetail.slice(0, NOTIFICATION_ERROR_LIMIT)}\n[truncated ${omitted} chars]`;
    }
    sections.push(`Error: ${errorDetail}`);
  }

  if (params.reason === "was archived" || params.reason === "was deleted") {
    sections.push("Your subscription to this agent has been removed.");
  }

  if (params.reason === "needs permission" && params.permissionRequest) {
    sections.push(
      "Respond with `respond_to_permission` using the `agentId` and `requestId` below.",
      `<permission-request>\n${JSON.stringify(
        {
          agentId: params.targetAgentId,
          ...(params.serverId ? { serverId: params.serverId } : {}),
          requestId: params.permissionRequest.id,
          request: params.permissionRequest,
        },
        null,
        2,
      )}\n</permission-request>`,
    );
  }

  return appendAgentResponse(sections, params);
}

function appendAgentResponse(
  sections: string[],
  params: SubscriptionNotificationBodyInput,
): string {
  if (params.reason === "finished" && params.outputSchema) {
    sections.push(formatStructuredResponse(params.lastAssistantMessage ?? "", params.outputSchema));
    return sections.join("\n\n");
  }

  let lastAssistantMessage = params.lastAssistantMessage?.trim();
  if (lastAssistantMessage) {
    if (lastAssistantMessage.length > NOTIFICATION_MESSAGE_LIMIT) {
      const omitted = lastAssistantMessage.length - NOTIFICATION_MESSAGE_LIMIT;
      lastAssistantMessage = `${lastAssistantMessage.slice(0, NOTIFICATION_MESSAGE_LIMIT)}\n[truncated ${omitted} chars; use get_agent_activity for the full response]`;
    }
    sections.push(`<agent-response>\n${lastAssistantMessage}\n</agent-response>`);
  }

  return sections.join("\n\n");
}
