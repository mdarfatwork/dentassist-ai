import { db } from "@/lib/db";
import { Prisma } from "@prisma/client";
import { PromptGuardService } from "@/lib/knowledge/prompt-guard";
import { ClinicService } from "@/lib/clinic/service";
import {
  type BookingState,
  type ReceptionistResponse,
  type SourceCitation,
} from "./types";
import { isPureGreeting, getClinicGreetingResponse } from "./greetings";
import { ReceptionistProfiler } from "./profiler";
import { ReceptionistWorkflowCoordinator } from "./workflow";
import { AITraceCollector } from "./trace";
import {
  type WhatsAppDebugContext,
  emitWhatsAppContextDebug,
  hashDebugIdentifier,
  isWhatsAppContextDebugEnabled,
  redactAndBoundPreview,
} from "@/lib/whatsapp/context-debug";

export interface ProcessMessageInput {
  organizationId: string;
  conversationId?: string;
  sessionId?: string;
  message: string;
  channel?: "chat" | "voice";
  traceId?: string;
  turnId?: string;
  debugContext?: WhatsAppDebugContext;
}

/**
 * ReceptionistService
 * Coordinates the deterministic workflow, fast-path greetings, Prompt Guard security verification,
 * structured state extraction, and conversation persistence.
 */
export class ReceptionistService {
  /**
   * Main entrypoint for processing a patient/staff message.
   */
  public static async processMessage(
    input: ProcessMessageInput,
  ): Promise<ReceptionistResponse> {
    const { organizationId, message } = input;
    const trimmedMessage = message.trim();

    const traceCollector = new AITraceCollector({
      conversationId: input.conversationId || "new",
      organizationId,
      channel: input.channel || "chat",
      traceId: input.traceId,
      turnId: input.turnId,
    });

    traceCollector.recordEvent({
      stage: "Request Received",
      status: "completed",
      metadata: { channel: input.channel || "chat" },
    });

    traceCollector.recordEvent({
      stage: "Input Validation",
      status: "completed",
      metadata: { messageLength: trimmedMessage.length },
    });

    const profiler = new ReceptionistProfiler(
      trimmedMessage,
      organizationId,
      input.conversationId,
    );

    // 1. Instant Fast-Path for Pure Greetings (<50ms)
    // Bypasses heavy LLM reasoning and remote Prompt Guard classification.
    if (isPureGreeting(trimmedMessage)) {
      profiler.startStage("Fast-Path Greeting Response");

      const clinic = await ClinicService.getClinicInfo(organizationId);
      const clinicName = clinic?.name || "the clinic";
      const conversation = await this.getOrCreateConversation(
        organizationId,
        input.conversationId,
        input.sessionId,
        input.debugContext,
        trimmedMessage,
        input.channel || "chat",
      );
      traceCollector.setConversationId(conversation.id);

      let persistenceError: string | null = null;
      let savedAssistantMsgId: string | null = null;
      try {
        await db.conversationMessage.create({
          data: {
            conversationId: conversation.id,
            role: "USER",
            content: trimmedMessage,
          },
        });
      } catch (err: unknown) {
        persistenceError = err instanceof Error ? err.message : String(err);
        if (input.debugContext) {
          input.debugContext.turnSummary.persistenceOutcome = "failed";
          emitWhatsAppContextDebug("RESPONSE_PERSISTED", {
            correlationId: input.debugContext.correlationId,
            conversationId: conversation.id,
            assistantResponseProduced: false,
            responseMessageId: null,
            responsePreview: "",
            persistedSuccessfully: false,
            toolMessagesPersistedCount: 0,
            bookingStatePersisted: false,
            persistenceError,
            retrievableByHistoryQuery: false,
          });
        }
        throw err;
      }

      const greetingReply = getClinicGreetingResponse(clinicName);

      try {
        const savedAssistant = await db.conversationMessage.create({
          data: {
            conversationId: conversation.id,
            role: "ASSISTANT",
            content: greetingReply,
          },
        });
        savedAssistantMsgId = savedAssistant.id;
      } catch (err: unknown) {
        persistenceError = err instanceof Error ? err.message : String(err);
        if (input.debugContext) {
          input.debugContext.turnSummary.persistenceOutcome = "failed";
          emitWhatsAppContextDebug("RESPONSE_PERSISTED", {
            correlationId: input.debugContext.correlationId,
            conversationId: conversation.id,
            assistantResponseProduced: true,
            responseMessageId: null,
            responsePreview: redactAndBoundPreview(greetingReply, 100),
            persistedSuccessfully: false,
            toolMessagesPersistedCount: 0,
            bookingStatePersisted: false,
            persistenceError,
            retrievableByHistoryQuery: false,
          });
        }
        throw err;
      }

      if (input.debugContext) {
        input.debugContext.turnSummary.aiOutcome = "greeting_fastpath";
        input.debugContext.turnSummary.persistenceOutcome = "persisted";
        const retrievableByHistoryQuery = savedAssistantMsgId
          ? await this.verifyPersistedMessageRetrievable(
              conversation.id,
              savedAssistantMsgId,
            )
          : false;
        emitWhatsAppContextDebug("RESPONSE_PERSISTED", {
          correlationId: input.debugContext.correlationId,
          conversationId: conversation.id,
          assistantResponseProduced: true,
          responseMessageId: savedAssistantMsgId,
          responsePreview: redactAndBoundPreview(greetingReply, 100),
          persistedSuccessfully: true,
          toolMessagesPersistedCount: 0,
          bookingStatePersisted: false,
          persistenceError: null,
          retrievableByHistoryQuery,
        });
      }

      const currentBookingState: BookingState =
        (conversation.bookingState as BookingState) || {};

      profiler.endStage("Fast-Path Greeting Response", { clinicName });
      profiler.printSummary();

      traceCollector.recordEvent({
        stage: "Fast-Path Greeting Response",
        status: "completed",
        metadata: { clinicName },
      });
      traceCollector.setIntentAndEntities({
        intent: "GENERAL_GREETING",
        provider: "deterministic",
        model: "greeting-fastpath",
      });

      const trace = traceCollector.complete("success");

      return {
        conversationId: conversation.id,
        reply: greetingReply,
        bookingState: currentBookingState,
        toolCalls: [],
        telemetry: profiler.getTelemetry({ promptGuardCalls: 0, dbCalls: 3 }),
        traceId: trace.id,
        turnId: trace.turnId,
        trace,
      };
    }

    // 2. Prompt Guard Security Layer
    profiler.startStage("Prompt Guard Security Check");
    const guardStart = performance.now();
    const guardResult = await PromptGuardService.checkPrompt(trimmedMessage);
    const guardDuration = Number((performance.now() - guardStart).toFixed(1));
    profiler.endStage("Prompt Guard Security Check", {
      isSafe: guardResult.isSafe,
    });

    if (!guardResult.isSafe) {
      profiler.printSummary();

      traceCollector.recordEvent({
        stage: "Prompt Guard Security Check",
        status: "blocked",
        durationMs: guardDuration,
        metadata: { isSafe: false, reason: guardResult.reason },
      });
      traceCollector.setIntentAndEntities({
        intent: "PROMPT_GUARD_BLOCKED",
      });
      traceCollector.recordError({
        stage: "Prompt Guard Security Check",
        code: "PROMPT_GUARD_VIOLATION",
        message: guardResult.reason || "Security policy violation.",
      });

      const trace = traceCollector.complete("blocked");

      if (input.debugContext) {
        input.debugContext.turnSummary.aiOutcome = "prompt_guard_blocked";
        emitWhatsAppContextDebug("CONVERSATION_RESOLVED", {
          correlationId: input.debugContext.correlationId,
          clinicId: organizationId,
          conversationId: input.conversationId ?? null,
          channel: input.channel || "chat",
          outcome: "unresolved",
          lookupStrategy: "none",
          fallbackUsed: false,
          reason: "prompt_guard_blocked",
          sessionRef: input.sessionId
            ? hashDebugIdentifier(input.sessionId)
            : null,
        });
      }

      return {
        conversationId: input.conversationId,
        reply:
          "I cannot fulfill this request. As the clinic receptionist, I can only assist with verified dental practice inquiries, clinic information, and appointment scheduling.",
        bookingState: {},
        toolCalls: [],
        isSecurityFlagged: true,
        securityNotice: guardResult.reason || "Security policy violation.",
        telemetry: profiler.getTelemetry({ promptGuardCalls: 1, dbCalls: 0 }),
        traceId: trace.id,
        turnId: trace.turnId,
        trace,
      };
    }

    traceCollector.recordEvent({
      stage: "Prompt Guard Security Check",
      status: "completed",
      durationMs: guardDuration,
      metadata: { isSafe: true },
    });

    // 3. Fetch or create conversation
    profiler.startStage("DB Get/Create Conversation");
    const convStart = performance.now();
    const conversation = await this.getOrCreateConversation(
      organizationId,
      input.conversationId,
      input.sessionId,
      input.debugContext,
      trimmedMessage,
      input.channel || "chat",
    );
    traceCollector.setConversationId(conversation.id);
    const convDuration = Number((performance.now() - convStart).toFixed(1));
    profiler.endStage("DB Get/Create Conversation");

    traceCollector.recordEvent({
      stage: "DB Get/Create Conversation",
      status: "completed",
      durationMs: convDuration,
      metadata: { conversationId: conversation.id },
    });

    // 4. Persist incoming user message
    profiler.startStage("DB Save User Message");
    const userSaveStart = performance.now();
    await db.conversationMessage.create({
      data: {
        conversationId: conversation.id,
        role: "USER",
        content: trimmedMessage,
      },
    });
    const userSaveDuration = Number(
      (performance.now() - userSaveStart).toFixed(1),
    );
    profiler.endStage("DB Save User Message");

    traceCollector.recordEvent({
      stage: "DB Save User Message",
      status: "completed",
      durationMs: userSaveDuration,
    });

    const currentBookingState: BookingState =
      (conversation.bookingState as BookingState) || {};

    // 5. Execute Deterministic Workflow Coordinator
    // Runs single-turn extraction, deterministic service/date resolution, and factual generation.
    const workflowResult = await ReceptionistWorkflowCoordinator.execute({
      organizationId,
      conversationId: conversation.id,
      message: trimmedMessage,
      bookingState: currentBookingState,
      historyMessages: conversation.messages,
      profiler,
      traceCollector,
      debugContext: input.debugContext,
    });

    // 6. Persist any executed tool calls into conversation history
    let toolMessagesPersistedCount = 0;
    if (workflowResult.toolCalls.length > 0) {
      profiler.startStage("DB Save Tool Messages");
      try {
        for (const tc of workflowResult.toolCalls) {
          await db.conversationMessage.create({
            data: {
              conversationId: conversation.id,
              role: "TOOL",
              content:
                typeof tc.result === "string"
                  ? tc.result
                  : JSON.stringify(tc.result),
              toolName: tc.name,
              toolCallId: tc.id,
              toolArgs: tc.args as unknown as Prisma.InputJsonValue,
              toolResult: tc.result as unknown as Prisma.InputJsonValue,
            },
          });
          toolMessagesPersistedCount++;
        }
      } catch (err: unknown) {
        if (input.debugContext) {
          input.debugContext.turnSummary.persistenceOutcome = "failed";
          emitWhatsAppContextDebug("RESPONSE_PERSISTED", {
            correlationId: input.debugContext.correlationId,
            conversationId: conversation.id,
            assistantResponseProduced: Boolean(workflowResult.reply),
            responseMessageId: null,
            responsePreview: redactAndBoundPreview(workflowResult.reply, 100),
            persistedSuccessfully: false,
            toolMessagesPersistedCount,
            bookingStatePersisted: false,
            persistenceError: err instanceof Error ? err.message : String(err),
            retrievableByHistoryQuery: false,
          });
        }
        throw err;
      }
      profiler.endStage("DB Save Tool Messages", {
        count: workflowResult.toolCalls.length,
      });

      for (const tc of workflowResult.toolCalls) {
        traceCollector.recordToolCall({
          id: tc.id,
          name: tc.name,
          input: tc.args,
          output: tc.result,
          error: tc.error,
          durationMs: tc.executionTimeMs,
        });
      }
    }

    // 7. Persist assistant response & updated booking state
    profiler.startStage("DB Save Assistant Response");
    const asstSaveStart = performance.now();
    let savedAssistantMsgId: string | null = null;
    try {
      const savedAssistant = await db.conversationMessage.create({
        data: {
          conversationId: conversation.id,
          role: "ASSISTANT",
          content: workflowResult.reply,
        },
      });
      savedAssistantMsgId = savedAssistant.id;

      await db.conversation.update({
        where: { id: conversation.id },
        data: {
          bookingState:
            workflowResult.bookingState as unknown as Prisma.InputJsonValue,
        },
      });
    } catch (err: unknown) {
      if (input.debugContext) {
        input.debugContext.turnSummary.persistenceOutcome = "failed";
        emitWhatsAppContextDebug("RESPONSE_PERSISTED", {
          correlationId: input.debugContext.correlationId,
          conversationId: conversation.id,
          assistantResponseProduced: Boolean(workflowResult.reply),
          responseMessageId: savedAssistantMsgId,
          responsePreview: redactAndBoundPreview(workflowResult.reply, 100),
          persistedSuccessfully: false,
          toolMessagesPersistedCount,
          bookingStatePersisted: false,
          persistenceError: err instanceof Error ? err.message : String(err),
          retrievableByHistoryQuery: false,
        });
      }
      throw err;
    }
    const asstSaveDuration = Number(
      (performance.now() - asstSaveStart).toFixed(1),
    );
    profiler.endStage("DB Save Assistant Response");

    if (input.debugContext) {
      input.debugContext.turnSummary.persistenceOutcome = "persisted";
      const retrievableByHistoryQuery = savedAssistantMsgId
        ? await this.verifyPersistedMessageRetrievable(
            conversation.id,
            savedAssistantMsgId,
          )
        : false;
      emitWhatsAppContextDebug("RESPONSE_PERSISTED", {
        correlationId: input.debugContext.correlationId,
        conversationId: conversation.id,
        assistantResponseProduced: Boolean(workflowResult.reply),
        responseMessageId: savedAssistantMsgId,
        responsePreview: redactAndBoundPreview(workflowResult.reply, 100),
        persistedSuccessfully: true,
        toolMessagesPersistedCount,
        bookingStatePersisted: true,
        persistenceError: null,
        retrievableByHistoryQuery,
      });
    }

    traceCollector.recordEvent({
      stage: "DB Save Assistant Response",
      status: "completed",
      durationMs: asstSaveDuration,
    });

    const uniqueSources = this.deduplicateSources(workflowResult.sources || []);
    if (uniqueSources.length > 0) {
      traceCollector.recordSources(
        uniqueSources.map((s) => ({
          documentId: s.documentId,
          documentName: s.documentName,
          headingPath: s.headingPath,
          pageNumber: s.pageNumber,
        })),
      );
    }

    profiler.printSummary();

    const stages = profiler.getStages().map((s) => s.name);
    const llmCalls =
      (stages.includes("Intent & Entity Extraction") ? 1 : 0) +
      (stages.includes("Response Generation") ? 1 : 0);

    const telemetry = profiler.getTelemetry({
      llmCalls,
      toolCalls: workflowResult.toolCalls.length,
      ragCalls: workflowResult.toolCalls.filter(
        (t) => t.name === "searchKnowledge",
      ).length,
      promptGuardCalls: 1,
      dbCalls: 3 + workflowResult.toolCalls.length,
    });

    const trace = traceCollector.complete("success");

    return {
      conversationId: conversation.id,
      reply: workflowResult.reply,
      bookingState: workflowResult.bookingState,
      toolCalls: workflowResult.toolCalls,
      sources: uniqueSources.length > 0 ? uniqueSources : undefined,
      telemetry,
      traceId: trace.id,
      turnId: trace.turnId,
      trace,
    };
  }

  private static async getOrCreateConversation(
    organizationId: string,
    conversationId?: string,
    sessionId?: string,
    debugContext?: WhatsAppDebugContext,
    currentMessage?: string,
    channel?: string,
  ) {
    const contextWindowLimit = 20;
    const messageHistoryInclude = {
      messages: {
        orderBy: [{ createdAt: "desc" as const }, { id: "desc" as const }],
        take: contextWindowLimit,
      },
    };

    let resolved: Awaited<ReturnType<typeof db.conversation.create>> & {
      messages: Array<{
        id: string;
        role: string;
        content: string;
        createdAt: Date;
        toolName: string | null;
        toolCallId: string | null;
      }>;
    };
    let outcome: "existing_found" | "created_new" = "created_new";
    let lookupStrategy: "conversationId" | "sessionId" | "create_new" =
      "create_new";
    let fallbackUsed = false;
    let reason: string | null = null;

    try {
      if (conversationId) {
        const existing = await db.conversation.findFirst({
          where: { id: conversationId, organizationId },
          include: messageHistoryInclude,
        });
        if (existing) {
          existing.messages.reverse();
          resolved = existing;
          outcome = "existing_found";
          lookupStrategy = "conversationId";
          await this.emitConversationAndHistoryDebug({
            organizationId,
            conversation: resolved,
            sessionId,
            channel,
            outcome,
            lookupStrategy,
            fallbackUsed,
            reason,
            contextWindowLimit,
            currentMessage,
            debugContext,
          });
          return resolved;
        }
        fallbackUsed = true;
        reason = "conversationId_not_found";
      }

      if (sessionId) {
        const existingBySession = await db.conversation.findFirst({
          where: { organizationId, sessionId },
          orderBy: { updatedAt: "desc" },
          include: messageHistoryInclude,
        });
        if (existingBySession) {
          existingBySession.messages.reverse();
          resolved = existingBySession;
          outcome = "existing_found";
          lookupStrategy = "sessionId";
          await this.emitConversationAndHistoryDebug({
            organizationId,
            conversation: resolved,
            sessionId,
            channel,
            outcome,
            lookupStrategy,
            fallbackUsed,
            reason,
            contextWindowLimit,
            currentMessage,
            debugContext,
          });
          return resolved;
        }
        fallbackUsed = true;
        reason = "no_matching_session_conversation";
      } else if (!conversationId) {
        reason = "no_conversation_or_session_identifier";
      }

      resolved = await db.conversation.create({
        data: {
          organizationId,
          ...(sessionId ? { sessionId } : {}),
          bookingState: {},
        },
        include: {
          messages: true,
        },
      });
      outcome = "created_new";
      lookupStrategy = sessionId ? "sessionId" : "create_new";

      await this.emitConversationAndHistoryDebug({
        organizationId,
        conversation: resolved,
        sessionId,
        channel,
        outcome,
        lookupStrategy,
        fallbackUsed,
        reason,
        contextWindowLimit,
        currentMessage,
        debugContext,
      });

      return resolved;
    } catch (err: unknown) {
      if (debugContext && isWhatsAppContextDebugEnabled()) {
        emitWhatsAppContextDebug("CONVERSATION_RESOLVED", {
          correlationId: debugContext.correlationId,
          clinicId: organizationId,
          conversationId: conversationId ?? null,
          channel: channel || "chat",
          outcome: "unresolved",
          lookupStrategy,
          fallbackUsed,
          reason: err instanceof Error ? err.message : String(err),
          sessionRef: sessionId ? hashDebugIdentifier(sessionId) : null,
        });
        emitWhatsAppContextDebug("HISTORY_RETRIEVED", {
          correlationId: debugContext.correlationId,
          conversationId: conversationId ?? null,
          retrievedCount: 0,
          orderedRoles: [],
          messageIds: [],
          timestamps: [],
          isEmpty: true,
          retrievalFailed: true,
          error: err instanceof Error ? err.message : String(err),
          truncationApplied: false,
          contextWindowLimit,
          currentMessageAlreadyInHistory: false,
          messageSummaries: [],
        });
      }
      throw err;
    }
  }

  private static async emitConversationAndHistoryDebug(params: {
    organizationId: string;
    conversation: {
      id: string;
      bookingState: unknown;
      messages: Array<{
        id: string;
        role: string;
        content: string;
        createdAt: Date;
        toolName: string | null;
      }>;
    };
    sessionId?: string;
    channel?: string;
    outcome: "existing_found" | "created_new";
    lookupStrategy: "conversationId" | "sessionId" | "create_new";
    fallbackUsed: boolean;
    reason: string | null;
    contextWindowLimit: number;
    currentMessage?: string;
    debugContext?: WhatsAppDebugContext;
  }): Promise<void> {
    const { debugContext } = params;
    if (!debugContext || !isWhatsAppContextDebugEnabled()) {
      return;
    }

    const { conversation } = params;
    const bookingState = (conversation.bookingState as BookingState) || {};
    debugContext.turnSummary.conversationId = conversation.id;
    debugContext.turnSummary.retrievedHistoryCount =
      conversation.messages.length;

    emitWhatsAppContextDebug("CONVERSATION_RESOLVED", {
      correlationId: debugContext.correlationId,
      clinicId: params.organizationId,
      conversationId: conversation.id,
      channel: params.channel || "chat",
      outcome: params.outcome,
      lookupStrategy: params.lookupStrategy,
      fallbackUsed: params.fallbackUsed,
      reason: params.reason,
      sessionRef: params.sessionId
        ? hashDebugIdentifier(params.sessionId)
        : null,
      bookingStateSummary: {
        status: bookingState.status ?? null,
        serviceId: bookingState.serviceId ?? null,
        serviceName: bookingState.serviceName ?? null,
        requestedDate: bookingState.requestedDate ?? null,
        lastOfferedSlotsCount: bookingState.lastOfferedSlots?.length ?? 0,
        selectedTimeDisplay: bookingState.selectedTimeDisplay ?? null,
      },
    });

    const totalPersistedCount = await db.conversationMessage.count({
      where: { conversationId: conversation.id },
    });

    const timestamps = conversation.messages.map((m) =>
      m.createdAt.toISOString(),
    );
    let chronologicalOrderVerified = true;
    for (let i = 1; i < conversation.messages.length; i++) {
      if (
        conversation.messages[i - 1].createdAt.getTime() >
        conversation.messages[i].createdAt.getTime()
      ) {
        chronologicalOrderVerified = false;
        break;
      }
    }

    const normalizedCurrent = params.currentMessage?.trim();
    const currentMessageAlreadyInHistory = Boolean(
      normalizedCurrent &&
      conversation.messages.some(
        (m) => m.role === "USER" && m.content.trim() === normalizedCurrent,
      ),
    );

    emitWhatsAppContextDebug("HISTORY_RETRIEVED", {
      correlationId: debugContext.correlationId,
      conversationId: conversation.id,
      retrievedCount: conversation.messages.length,
      totalPersistedCount,
      orderedRoles: conversation.messages.map((m) => m.role),
      messageIds: conversation.messages.map((m) => m.id),
      timestamps,
      chronologicalOrderVerified,
      isEmpty: conversation.messages.length === 0,
      retrievalFailed: false,
      truncationApplied: totalPersistedCount > conversation.messages.length,
      contextWindowLimit: params.contextWindowLimit,
      currentMessageAlreadyInHistory,
      messageSummaries: conversation.messages.map((m) => ({
        id: m.id,
        role: m.role,
        createdAt: m.createdAt.toISOString(),
        ...(m.toolName ? { toolName: m.toolName } : {}),
        preview: redactAndBoundPreview(m.content, 80),
      })),
    });
  }

  private static async verifyPersistedMessageRetrievable(
    conversationId: string,
    messageId: string,
  ): Promise<boolean> {
    try {
      const latestWindow = await db.conversationMessage.findMany({
        where: { conversationId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 20,
        select: { id: true },
      });
      return latestWindow.some((m) => m.id === messageId);
    } catch {
      return false;
    }
  }

  private static deduplicateSources(
    collectedSources: SourceCitation[],
  ): SourceCitation[] {
    const uniqueSources: SourceCitation[] = [];
    const seen = new Set<string>();
    for (const src of collectedSources) {
      const key = `${src.documentId}:${src.headingPath || ""}:${src.pageNumber || ""}`;
      if (!seen.has(key)) {
        seen.add(key);
        uniqueSources.push(src);
      }
    }
    return uniqueSources;
  }
}
