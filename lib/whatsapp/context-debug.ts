import crypto from "node:crypto";
import { env } from "@/config/env";
import { redactSensitiveData } from "@/lib/receptionist/trace";
import type { ChatMessageParam } from "@/lib/ai/types";

export const WHATSAPP_CONTEXT_DEBUG_PREFIX = "[WhatsApp AI Context Debug]";

export interface WhatsAppTurnSummaryState {
  clinicId: string;
  conversationId: string | null;
  retrievedHistoryCount: number;
  finalModelInputMessageCount: number;
  hasServiceSelectionContext: boolean;
  hasAvailabilityResponseContext: boolean;
  toolCallCount: number;
  aiOutcome: string;
  persistenceOutcome: string;
  outboundSendOutcome: string;
}

export interface WhatsAppDebugContext {
  correlationId: string;
  whatsappMessageId?: string;
  sourceChannel: "whatsapp";
  senderRef?: string;
  incomingMessageType?: string;
  turnSummary: WhatsAppTurnSummaryState;
}

/**
 * Server-side check for temporary WhatsApp AI conversation-context debugging.
 * Disabled by default; never runs in browser/client environments.
 */
export function isWhatsAppContextDebugEnabled(): boolean {
  if (typeof window !== "undefined") {
    return false;
  }
  return (
    process.env.WHATSAPP_AI_CONTEXT_DEBUG === "true" ||
    env.WHATSAPP_AI_CONTEXT_DEBUG === true
  );
}

/**
 * Creates a fresh per-inbound-message debug context when debugging is enabled.
 */
export function createWhatsAppDebugContext(params: {
  clinicId: string;
  whatsappMessageId?: string;
  senderJid?: string;
  incomingMessageType?: string;
}): WhatsAppDebugContext | undefined {
  if (!isWhatsAppContextDebugEnabled()) {
    return undefined;
  }

  return {
    correlationId: crypto.randomUUID(),
    whatsappMessageId: params.whatsappMessageId,
    sourceChannel: "whatsapp",
    senderRef: params.senderJid
      ? hashDebugIdentifier(params.senderJid)
      : undefined,
    incomingMessageType: params.incomingMessageType,
    turnSummary: {
      clinicId: params.clinicId,
      conversationId: null,
      retrievedHistoryCount: 0,
      finalModelInputMessageCount: 0,
      hasServiceSelectionContext: false,
      hasAvailabilityResponseContext: false,
      toolCallCount: 0,
      aiOutcome: "not_run",
      persistenceOutcome: "not_run",
      outboundSendOutcome: "not_run",
    },
  };
}

/**
 * Produces a non-reversible short hash reference for JIDs/session IDs so turns
 * can be correlated without logging phone numbers or raw identifiers.
 */
export function hashDebugIdentifier(value: string): string {
  const digest = crypto
    .createHash("sha256")
    .update(value)
    .digest("hex")
    .slice(0, 12);
  return `sha256:${digest}`;
}

/**
 * Redacts emails, WhatsApp JIDs, phone numbers, and secrets from text and
 * bounds the preview to `maxLength` characters.
 */
export function redactAndBoundPreview(
  text: string | null | undefined,
  maxLength = 100,
): string {
  if (!text) return "";

  let sanitized = String(redactSensitiveData(text));

  // Redact email addresses
  sanitized = sanitized.replace(
    /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    "[EMAIL_REDACTED]",
  );

  // Redact WhatsApp JIDs
  sanitized = sanitized.replace(
    /\b\d+(?::\d+)?@(?:s\.whatsapp\.net|lid|g\.us)\b/gi,
    "[JID_REDACTED]",
  );

  // Redact phone-like sequences (>= 7 digits) while sparing YYYY-MM-DD dates
  sanitized = sanitized.replace(
    /(?:\+\d{1,3}[\s.-]*)?(?:\(\d{2,4}\)[\s.-]*)?\d{3,4}[\s.-]?\d{3,4}(?:[\s.-]?\d{3,4})?/g,
    (match) => {
      if (/^\d{4}-\d{2}-\d{2}$/.test(match)) {
        return match;
      }
      const digits = match.replace(/\D/g, "");
      return digits.length >= 7 ? "[PHONE_REDACTED]" : match;
    },
  );

  sanitized = sanitized.replace(/\s+/g, " ").trim();
  if (sanitized.length <= maxLength) {
    return sanitized;
  }
  return `${sanitized.slice(0, maxLength)}...`;
}

/**
 * Sanitizes tool arguments for diagnostics, stripping patient contact PII and secrets.
 */
export function sanitizeToolArgsForDebug(
  args: Record<string, unknown> | undefined | null,
): Record<string, unknown> {
  if (!args || typeof args !== "object") return {};
  const base = redactSensitiveData(args) as Record<string, unknown>;
  const piiKeys = new Set([
    "patientName",
    "patientEmail",
    "patientPhone",
    "email",
    "phone",
    "name",
  ]);
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(base)) {
    if (piiKeys.has(key)) {
      cleaned[key] = "[PII_REDACTED]";
    } else if (typeof value === "string") {
      cleaned[key] = redactAndBoundPreview(value, 80);
    } else {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

/**
 * Emits a structured diagnostic event only when WHATSAPP_AI_CONTEXT_DEBUG=true
 * on the server. Produces zero output when disabled.
 */
export function emitWhatsAppContextDebug(
  event: string,
  payload: Record<string, unknown>,
): void {
  if (!isWhatsAppContextDebugEnabled()) {
    return;
  }

  const sanitizedPayload = redactSensitiveData({
    timestamp: new Date().toISOString(),
    event,
    ...payload,
  });

  console.log(
    `${WHATSAPP_CONTEXT_DEBUG_PREFIX} ${JSON.stringify(sanitizedPayload)}`,
  );
}

/**
 * Summarizes prepared ChatMessageParam entries safely for Checkpoint E.
 */
export function summarizeModelInputForDebug(params: {
  messages: ChatMessageParam[];
  trimmedCurrentMessage: string;
  bookingState: {
    serviceId?: string;
    serviceName?: string;
    lastOfferedSlots?: unknown[];
  };
}) {
  const { messages, trimmedCurrentMessage, bookingState } = params;
  const orderedRoles = messages.map((m) => m.role);
  const systemMessageCount = messages.filter((m) => m.role === "system").length;
  const currentMessageOccurrenceCount = messages.filter(
    (m) => m.role === "user" && m.content.trim() === trimmedCurrentMessage,
  ).length;

  const nonCurrentHistoryText = messages
    .filter((m) => m.role !== "system")
    .slice(0, -1)
    .map((m) => m.content)
    .join("\n")
    .toLowerCase();

  const hasServiceSelectionContext = Boolean(
    bookingState.serviceId ||
    bookingState.serviceName ||
    /serviceid|servicename|selected\s+service|booking/i.test(
      nonCurrentHistoryText,
    ),
  );

  const hasPriorAvailabilityContext = Boolean(
    (bookingState.lastOfferedSlots &&
      bookingState.lastOfferedSlots.length > 0) ||
    /checkavailability|open appointments|available.*slot|which time slot/i.test(
      nonCurrentHistoryText,
    ),
  );

  return {
    systemMessageCount,
    totalMessageCount: messages.length,
    orderedRoles,
    messages: messages.map((m, index) => ({
      index,
      role: m.role,
      length: m.content.length,
      preview: redactAndBoundPreview(m.content, 120),
    })),
    hasServiceSelectionContext,
    hasPriorAvailabilityContext,
    currentMessageOccurrenceCount,
    currentMessageAppearsOnce: currentMessageOccurrenceCount === 1,
  };
}
