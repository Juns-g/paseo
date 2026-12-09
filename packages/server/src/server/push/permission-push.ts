import type { AgentPermissionRequest } from "../agent/agent-sdk-types.js";

/**
 * APNs-only additions to an alert push. Expo ignores them, so the Expo payload stays as it was.
 */
export interface ApnsAlertExtras {
  /** `aps.category`: selects the notification actions the iOS app registered. */
  category?: string;
  /** `apns-collapse-id`: a later push with the same ID replaces this one on the device. */
  collapseId?: string;
  /**
   * Appended to the alert body. The iOS buttons are titled 选项 1…N (categories are registered
   * ahead of time), so the body lists what each number means.
   */
  bodySuffix?: string;
  /** Extra top-level custom keys, beside `PushPayload.data`. */
  data?: Record<string, unknown>;
}

/** The `permission` object of an actionable alert; the iOS app contract. */
export interface PermissionPushContent {
  /** The ID `respondToPermission(agentId, requestId, response)` takes. */
  requestId: string;
  kind: "approval" | "question";
  title: string;
  /** Question answers, at most 4. `id` is the full answer text, `label` the display text. */
  options?: { id: string; label: string }[];
  /** The question accepts a typed answer. */
  allowsText?: boolean;
  /**
   * Question only: the key the answer goes under, as in
   * `{ behavior: "allow", updatedInput: { answers: { [answerKey]: answer } } }`.
   */
  answerKey?: string;
}

const MAX_TITLE_CHARS = 200;
const MAX_LABEL_CHARS = 40;
const MAX_OPTIONS = 4;

function clip(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

interface ParsedQuestion {
  question: string;
  header: string;
  options: string[];
  allowOther: boolean;
}

/**
 * The `input.questions` shape shared by Claude's AskUserQuestion, Codex and OpenCode questions
 * (`packages/app/src/components/question-form-card-core.ts` parses the same shape for the app).
 */
function parseQuestions(input: unknown): ParsedQuestion[] | null {
  const raw = (input as { questions?: unknown } | null | undefined)?.questions;
  if (!Array.isArray(raw)) return null;
  const questions: ParsedQuestion[] = [];
  for (const item of raw) {
    const q = item as Record<string, unknown> | null;
    if (!q || typeof q.question !== "string" || typeof q.header !== "string") return null;
    if (!Array.isArray(q.options)) return null;
    const options: string[] = [];
    for (const option of q.options as unknown[]) {
      const label = (option as { label?: unknown } | null)?.label;
      if (typeof label !== "string") return null;
      options.push(label);
    }
    questions.push({
      question: q.question,
      header: q.header,
      options,
      allowOther: q.allowOther === true || q.isOther === true,
    });
  }
  return questions.length > 0 ? questions : null;
}

export function buildPermissionPushContent(
  request: AgentPermissionRequest,
): PermissionPushContent | null {
  if (request.kind !== "question") {
    return {
      requestId: request.id,
      kind: "approval",
      title: clip(request.title ?? request.description ?? request.name, MAX_TITLE_CHARS),
    };
  }
  const questions = parseQuestions(request.input);
  // A notification answers one question; several need the app.
  if (!questions || questions.length !== 1) return null;
  const [question] = questions as [ParsedQuestion];
  const shown = question.options.slice(0, MAX_OPTIONS);
  const allowsText =
    question.options.length === 0 || question.allowOther || question.options.length > MAX_OPTIONS;
  return {
    requestId: request.id,
    kind: "question",
    title: clip(question.question || question.header, MAX_TITLE_CHARS),
    ...(shown.length > 0
      ? { options: shown.map((label) => ({ id: label, label: clip(label, MAX_LABEL_CHARS) })) }
      : {}),
    ...(allowsText ? { allowsText: true } : {}),
    answerKey: question.header,
  };
}

export function permissionCategory(content: PermissionPushContent): string {
  if (content.kind === "approval") return "paseo.approval";
  const count = content.options?.length ?? 0;
  return count > 0 ? `paseo.question.${count}` : "paseo.question.text";
}

/**
 * APNs extras for an agent attention push: `cwd` always, and for a pending permission the
 * actionable `permission` object, its category, and the request ID as collapse ID.
 */
export function buildAgentPushExtras(input: {
  cwd: string;
  permissionRequest: AgentPermissionRequest | null;
}): ApnsAlertExtras {
  const permission = input.permissionRequest
    ? buildPermissionPushContent(input.permissionRequest)
    : null;
  return {
    data: { cwd: input.cwd, ...(permission ? { permission } : {}) },
    ...(permission ? { category: permissionCategory(permission) } : {}),
    ...(permission?.options?.length
      ? { bodySuffix: permission.options.map((o, i) => `${i + 1}. ${o.label}`).join("\n") }
      : {}),
    // APNs rejects collapse IDs over 64 bytes.
    ...(permission && Buffer.byteLength(permission.requestId) <= 64
      ? { collapseId: permission.requestId }
      : {}),
  };
}
