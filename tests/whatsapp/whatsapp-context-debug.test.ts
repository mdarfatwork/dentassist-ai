import assert from "node:assert";
import { pathToFileURL } from "node:url";
import { db } from "@/lib/db";
import { env } from "@/config/env";
import { WhatsAppSessionManager } from "@/server/whatsapp/session-manager";
import {
  WHATSAPP_CONTEXT_DEBUG_PREFIX,
  emitWhatsAppContextDebug,
  isWhatsAppContextDebugEnabled,
} from "@/lib/whatsapp/context-debug";
import { setAIProviderForTesting } from "@/lib/ai/provider";
import { type AIProvider, type ChatMessageParam } from "@/lib/ai/types";
import { ReceptionistService } from "@/lib/receptionist/service";

interface CapturedDebugEntry {
  event: string;
  correlationId?: string | null;
  [key: string]: unknown;
}

function parseDebugLines(lines: string[]): CapturedDebugEntry[] {
  return lines
    .filter((line) => line.startsWith(WHATSAPP_CONTEXT_DEBUG_PREFIX))
    .map((line) => {
      const jsonPart = line.slice(WHATSAPP_CONTEXT_DEBUG_PREFIX.length).trim();
      return JSON.parse(jsonPart) as CapturedDebugEntry;
    });
}

export async function runWhatsAppContextDebugTests() {
  console.log("▶ Running WhatsApp AI Context Debug Mode Validation Tests...");

  // 1. Default disabled behavior
  const originalDebugEnv = process.env.WHATSAPP_AI_CONTEXT_DEBUG;
  delete process.env.WHATSAPP_AI_CONTEXT_DEBUG;
  assert.strictEqual(
    env.WHATSAPP_AI_CONTEXT_DEBUG,
    false,
    "env.WHATSAPP_AI_CONTEXT_DEBUG must default to false",
  );
  assert.strictEqual(
    isWhatsAppContextDebugEnabled(),
    false,
    "Debug mode must be disabled by default",
  );

  const capturedLines: string[] = [];
  const originalConsoleLog = console.log;

  const timestamp = Date.now();
  const testOrgId = `test_wa_dbg_org_${timestamp}`;
  const patientJid = "919876543210@s.whatsapp.net";

  await db.organization.create({
    data: {
      id: testOrgId,
      name: "Kolkata Smile Dental",
      slug: `kolkata-smile-${timestamp}`,
      timezone: "Asia/Kolkata",
    },
  });

  await db.dentist.create({
    data: {
      organizationId: testOrgId,
      name: "Dr. Arjun Sen",
      specialization: "General Dentistry",
    },
  });

  await db.service.create({
    data: {
      organizationId: testOrgId,
      name: "Dental Cleaning",
      durationMinutes: 30,
      description: "Routine oral prophylaxis",
    },
  });

  // 09:00-11:30 UTC maps to 2:30 PM - 5:00 PM IST (2:30 PM, 3:00 PM, 3:30 PM, 4:00 PM, 4:30 PM)
  await db.workingHours.createMany({
    data: (
      [
        "MONDAY",
        "TUESDAY",
        "WEDNESDAY",
        "THURSDAY",
        "FRIDAY",
        "SATURDAY",
        "SUNDAY",
      ] as const
    ).map((dayOfWeek) => ({
      organizationId: testOrgId,
      dayOfWeek,
      isOpen: true,
      startTime: "09:00",
      endTime: "11:30",
    })),
  });

  const mockAIProvider: AIProvider = {
    providerName: "mock-debug-ai",
    async generateText() {
      return "I can assist you with your Dental Cleaning appointment.";
    },
    async generateStructured<T>(params: {
      messages: ChatMessageParam[];
      schema?: { parse: (val: unknown) => T };
    }): Promise<T | null> {
      const lastUser =
        params.messages.filter((m) => m.role === "user").pop()?.content || "";
      const lower = lastUser.toLowerCase();

      let payload: Record<string, unknown>;
      if (lower.includes("dental service")) {
        payload = { intent: "SERVICE_CATALOG" };
      } else if (lower.includes("cleaning")) {
        payload = {
          intent: "CHECK_AVAILABILITY",
          serviceName: "Dental Cleaning",
          dateReference: "2026-11-30",
        };
      } else if (lower.includes("2:30")) {
        payload = {
          intent: "CHECK_AVAILABILITY",
          timePreference: { type: "exact", value: "2:30 PM" },
        };
      } else {
        payload = {
          intent: "GENERAL_QUESTION",
          unstructuredQuery: lastUser,
        };
      }

      return params.schema ? params.schema.parse(payload) : (payload as T);
    },
  };

  setAIProviderForTesting(mockAIProvider);

  const sentDisabled: string[] = [];
  const sentEnabled: string[] = [];
  const handler = WhatsAppSessionManager.createInstance();

  try {
    // 2. Verify zero debug logs emitted when disabled
    console.log = (...args: unknown[]) => {
      capturedLines.push(args.map(String).join(" "));
    };

    emitWhatsAppContextDebug("SHOULD_NOT_LOG", { test: true });

    await handler.handleIncomingMessages(
      testOrgId,
      {
        sendMessage: async (_jid, content) => {
          sentDisabled.push(content.text);
          return {};
        },
      },
      {
        type: "notify",
        messages: [
          {
            key: {
              fromMe: false,
              remoteJid: patientJid,
              id: `dbg_off_1_${timestamp}`,
            },
            message: { conversation: "Hello" },
          },
        ],
      },
    );

    const disabledDebugEntries = parseDebugLines(capturedLines);
    assert.strictEqual(
      disabledDebugEntries.length,
      0,
      "Diagnostic helper and WhatsApp flow must emit 0 debug logs when disabled",
    );
    assert.strictEqual(sentDisabled.length, 1);

    // Clear conversation before running full 4-turn scenario with debug enabled
    await db.conversationMessage.deleteMany({
      where: { conversation: { organizationId: testOrgId } },
    });
    await db.conversation.deleteMany({
      where: { organizationId: testOrgId },
    });

    // 3. Enable debug mode and replay the 4-turn booking scenario
    process.env.WHATSAPP_AI_CONTEXT_DEBUG = "true";
    assert.strictEqual(isWhatsAppContextDebugEnabled(), true);
    capturedLines.length = 0;

    const mockSockEnabled = {
      sendMessage: async (_jid: string, content: { text: string }) => {
        sentEnabled.push(content.text);
        return {};
      },
    };

    const turns = [
      { id: `dbg_on_1_${timestamp}`, text: "Hello" },
      {
        id: `dbg_on_2_${timestamp}`,
        text: "What are the dental service you offers",
      },
      {
        id: `dbg_on_3_${timestamp}`,
        text: "I want book a appointment for dental cleaning",
      },
      { id: `dbg_on_4_${timestamp}`, text: "2:30" },
    ];

    for (const turn of turns) {
      await handler.handleIncomingMessages(testOrgId, mockSockEnabled, {
        type: "notify",
        messages: [
          {
            key: {
              fromMe: false,
              remoteJid: patientJid,
              id: turn.id,
            },
            message: { conversation: turn.text },
          },
        ],
      });
    }

    assert.strictEqual(sentEnabled.length, 4);
    assert.strictEqual(
      sentEnabled[0],
      sentDisabled[0],
      "Debug mode must not change normal chatbot reply behavior",
    );
    assert(sentEnabled[2].includes("2:30 PM"));
    assert(sentEnabled[3].includes("Dental Cleaning"));

    // Also run a follow-up non-fastpath turn to test MODEL_INPUT_PREPARED with prior booking context + PII redaction
    await handler.handleIncomingMessages(testOrgId, mockSockEnabled, {
      type: "notify",
      messages: [
        {
          key: {
            fromMe: false,
            remoteJid: patientJid,
            id: `dbg_on_5_${timestamp}`,
          },
          message: {
            conversation:
              "Can I check another time? Please note alice@example.com",
          },
        },
      ],
    });

    // Web chatbot call must NOT emit WhatsApp debug logs even while flag is true
    const beforeWebCount = parseDebugLines(capturedLines).length;
    await ReceptionistService.processMessage({
      organizationId: testOrgId,
      message: "Hello",
      channel: "chat",
    });
    const afterWebCount = parseDebugLines(capturedLines).length;
    assert.strictEqual(
      afterWebCount,
      beforeWebCount,
      "Unrelated web chatbot calls must not emit WhatsApp context debug logs",
    );

    const allDebugText = capturedLines
      .filter((l) => l.startsWith(WHATSAPP_CONTEXT_DEBUG_PREFIX))
      .join("\n");
    assert(
      !allDebugText.includes("919876543210") &&
        !allDebugText.includes("alice@example.com"),
      "Debug logs must never expose raw phone numbers, JIDs, or email addresses",
    );

    const entries = parseDebugLines(capturedLines);
    const eventsSeen = new Set(entries.map((e) => e.event));
    for (const requiredEvent of [
      "TURN_START",
      "INCOMING_EVENT",
      "MESSAGE_PARSED",
      "CONVERSATION_RESOLVED",
      "HISTORY_RETRIEVED",
      "MODEL_INPUT_PREPARED",
      "AI_EXECUTION_START",
      "AI_EXECUTION_COMPLETE",
      "TOOL_EXECUTION",
      "FAST_PATH_RETURN",
      "RESPONSE_PERSISTED",
      "OUTBOUND_DELIVERY",
      "TURN_END",
    ]) {
      assert(
        eventsSeen.has(requiredEvent),
        `Expected debug event ${requiredEvent} to be emitted`,
      );
    }

    // Verify per-turn correlation and checkpoint propagation
    const turnStarts = entries.filter((e) => e.event === "TURN_START");
    const turnEnds = entries.filter((e) => e.event === "TURN_END");
    assert.strictEqual(turnStarts.length, 5);
    assert.strictEqual(turnEnds.length, 5);

    const uniqueSenderRefs = new Set(
      turnEnds.map((e) => {
        const resolved = entries.find(
          (x) =>
            x.event === "CONVERSATION_RESOLVED" &&
            x.correlationId === e.correlationId,
        );
        return resolved?.sessionRef;
      }),
    );
    assert.strictEqual(
      uniqueSenderRefs.size,
      1,
      "All 5 WhatsApp turns for the same sender must share one hashed sessionRef",
    );

    // Fast-path 2 ("2:30") matched on Turn 4; Turn 5 had email so Fast-path 3 intercepted it.
    // Let's verify MODEL_INPUT_PREPARED on Turn 3 (which invoked the LLM with full prior history)
    const turn3ModelInput = entries.find(
      (e) =>
        e.event === "MODEL_INPUT_PREPARED" &&
        e.correlationId === turnEnds[2].correlationId,
    );
    assert(turn3ModelInput, "Turn 3 must log MODEL_INPUT_PREPARED");
    assert.strictEqual(turn3ModelInput.currentMessageAppearsOnce, true);

    // Send Turn 6 with a question that bypasses all fast-paths to verify MODEL_INPUT_PREPARED retains Dental Cleaning
    await handler.handleIncomingMessages(testOrgId, mockSockEnabled, {
      type: "notify",
      messages: [
        {
          key: {
            fromMe: false,
            remoteJid: patientJid,
            id: `dbg_on_6_${timestamp}`,
          },
          message: {
            conversation: "Actually, what are your clinic hours on Monday?",
          },
        },
      ],
    });
    const postTurn6Entries = parseDebugLines(capturedLines);
    const postTurn6Ends = postTurn6Entries.filter(
      (e) => e.event === "TURN_END",
    );
    const turn6ModelInput = postTurn6Entries.find(
      (e) =>
        e.event === "MODEL_INPUT_PREPARED" &&
        e.correlationId === postTurn6Ends[5].correlationId,
    );
    assert(turn6ModelInput, "Turn 6 must log MODEL_INPUT_PREPARED");
    assert.strictEqual(turn6ModelInput.hasServiceSelectionContext, true);
    assert.strictEqual(turn6ModelInput.currentMessageAppearsOnce, true);

    console.log = originalConsoleLog;
    console.log(
      "  ✔ Debug flag default-off, zero-output-when-disabled, checkpoint coverage, correlation, redaction, and behavior parity passed.",
    );
  } finally {
    console.log = originalConsoleLog;
    if (originalDebugEnv === undefined) {
      delete process.env.WHATSAPP_AI_CONTEXT_DEBUG;
    } else {
      process.env.WHATSAPP_AI_CONTEXT_DEBUG = originalDebugEnv;
    }
    setAIProviderForTesting(null);

    await db.conversationMessage.deleteMany({
      where: { conversation: { organizationId: testOrgId } },
    });
    await db.conversation.deleteMany({
      where: { organizationId: testOrgId },
    });
    await db.whatsAppProcessedMessage.deleteMany({
      where: { organizationId: testOrgId },
    });
    await db.workingHours.deleteMany({
      where: { organizationId: testOrgId },
    });
    await db.dentist.deleteMany({
      where: { organizationId: testOrgId },
    });
    await db.service.deleteMany({
      where: { organizationId: testOrgId },
    });
    await db.organization.deleteMany({
      where: { id: testOrgId },
    });
  }
}

const isDirectRun =
  typeof process !== "undefined" &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  if (typeof process.loadEnvFile === "function") {
    try {
      process.loadEnvFile(".env");
    } catch {}
    try {
      process.loadEnvFile(".env.local");
    } catch {}
  }
  runWhatsAppContextDebugTests()
    .then(() => {
      console.log("\n✔ WhatsApp Context Debug Test Suite Passed!\n");
      process.exit(0);
    })
    .catch((err) => {
      console.error("\n❌ WhatsApp Context Debug Test Suite Failed:", err);
      process.exit(1);
    });
}
