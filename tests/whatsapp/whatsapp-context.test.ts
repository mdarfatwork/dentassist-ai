import assert from "node:assert";
import { pathToFileURL } from "node:url";
import { db } from "@/lib/db";
import { WhatsAppSessionManager } from "@/server/whatsapp/session-manager";
import { setAIProviderForTesting } from "@/lib/ai/provider";
import { type AIProvider, type ChatMessageParam } from "@/lib/ai/types";
import { ReceptionistService } from "@/lib/receptionist/service";
import { streamReceptionistResponse } from "@/lib/receptionist/langchain";

/**
 * Verifies WhatsApp multi-turn conversation-context retention, AI model input
 * serialization, cross-instance handler persistence, 3:30 slot matching,
 * history window ordering (>20 messages), tenant isolation, and web chatbot parity.
 */
export async function runWhatsAppContextTests() {
  console.log(
    "▶ Running WhatsApp Conversation Context & Booking Continuity Tests...",
  );

  const timestamp = Date.now();
  const testOrgAId = `test_wa_ctx_org_a_${timestamp}`;
  const testOrgBId = `test_wa_ctx_org_b_${timestamp}`;

  await db.organization.createMany({
    data: [
      {
        id: testOrgAId,
        name: "Harbor Dental Care",
        slug: `harbor-dental-${timestamp}`,
        timezone: "UTC",
      },
      {
        id: testOrgBId,
        name: "Summit Smile Studio",
        slug: `summit-smile-${timestamp}`,
        timezone: "America/Chicago",
      },
    ],
  });

  await db.dentist.create({
    data: {
      organizationId: testOrgAId,
      name: "Dr. Elena Carter",
      specialization: "General Dentistry",
    },
  });

  const cleaningServiceA = await db.service.create({
    data: {
      organizationId: testOrgAId,
      name: "Dental Cleaning",
      durationMinutes: 30,
      description: "Routine dental cleaning and polishing",
    },
  });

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
      organizationId: testOrgAId,
      dayOfWeek,
      isOpen: true,
      startTime: "09:00",
      endTime: "17:00",
    })),
  });

  await db.service.create({
    data: {
      organizationId: testOrgBId,
      name: "Teeth Whitening",
      durationMinutes: 45,
    },
  });

  const capturedModelInputs: ChatMessageParam[][] = [];
  const mockAIProvider: AIProvider = {
    providerName: "mock-whatsapp-context-test",
    async generateText(params) {
      capturedModelInputs.push(params.messages);
      return "I can help you with your Dental Cleaning appointment.";
    },
    async generateStructured<T>(params: {
      messages: ChatMessageParam[];
      schema?: { parse: (val: unknown) => T };
    }): Promise<T | null> {
      capturedModelInputs.push(params.messages);
      const lastUser =
        params.messages.filter((m) => m.role === "user").pop()?.content || "";
      const lower = lastUser.toLowerCase();

      let payload: Record<string, unknown>;
      if (lower.includes("cleaning")) {
        payload = {
          intent: "CHECK_AVAILABILITY",
          serviceName: "Dental Cleaning",
          dateReference: "tomorrow",
        };
      } else if (lower.includes("3:30")) {
        payload = {
          intent: "CHECK_AVAILABILITY",
          serviceName: null,
          dateReference: null,
          timePreference: { type: "exact", value: "3:30 PM" },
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

  try {
    const patientJid = "15557654321@s.whatsapp.net";
    const sentRepliesA: Array<{ jid: string; text: string }> = [];
    const mockSockA = {
      sendMessage: async (jid: string, content: { text: string }) => {
        sentRepliesA.push({ jid, text: content.text });
        return {};
      },
    };

    // 1. Handler instance 1 processes Turn 1: WhatsApp user selects Dental Cleaning
    const handlerInstance1 = WhatsAppSessionManager.createInstance();
    await handlerInstance1.handleIncomingMessages(testOrgAId, mockSockA, {
      type: "notify",
      messages: [
        {
          key: {
            fromMe: false,
            remoteJid: patientJid,
            id: `wa_ctx_msg_1_${timestamp}`,
          },
          message: {
            conversation: "I would like to book Dental Cleaning tomorrow",
          },
        },
      ],
    });

    assert.strictEqual(
      sentRepliesA.length,
      1,
      "Turn 1 must send an appointment slot reply on WhatsApp",
    );
    assert(
      sentRepliesA[0].text.includes("Dental Cleaning"),
      `Turn 1 reply must mention Dental Cleaning. Got: ${sentRepliesA[0].text}`,
    );
    assert(
      /\b9:00 AM\b|\b09:00 AM\b/.test(sentRepliesA[0].text),
      `Turn 1 reply must offer available appointment slots. Got: ${sentRepliesA[0].text}`,
    );
    console.log(
      "  ✔ Turn 1: WhatsApp user selected Dental Cleaning and received offered slots.",
    );

    // 2. Newly created handler instance processes Turn 2: user replies "3:30"
    const handlerInstance2 = WhatsAppSessionManager.createInstance();
    await handlerInstance2.handleIncomingMessages(testOrgAId, mockSockA, {
      type: "notify",
      messages: [
        {
          key: {
            fromMe: false,
            remoteJid: "15557654321:1@s.whatsapp.net", // Multi-device JID for same WhatsApp user
            id: `wa_ctx_msg_2_${timestamp}`,
          },
          message: {
            extendedTextMessage: { text: "3:30" },
          },
        },
      ],
    });

    assert.strictEqual(
      sentRepliesA.length,
      2,
      "Turn 2 must send a reply on WhatsApp",
    );
    assert(
      sentRepliesA[1].text.includes("Dental Cleaning"),
      `Turn 2 reply must recognize Dental Cleaning. Got: ${sentRepliesA[1].text}`,
    );
    assert(
      !sentRepliesA[1].text.includes(
        "Which dental service or treatment are you looking to book",
      ),
      "Turn 2 must NOT ask for the dental service again",
    );
    assert(
      sentRepliesA[1].text.includes("3:30 PM"),
      `Turn 2 reply must include 3:30 PM slots for Dental Cleaning. Got: ${sentRepliesA[1].text}`,
    );

    // 3. Inspect exact AI model input for Turn 2
    assert.strictEqual(
      capturedModelInputs.length,
      2,
      "Both Turn 1 and Turn 2 should invoke the AI provider",
    );
    const turn2ModelInput = capturedModelInputs[1];
    assert.strictEqual(turn2ModelInput[0].role, "system");
    assert(
      turn2ModelInput[0].content.includes("Dental Cleaning") &&
        turn2ModelInput[0].content.includes(cleaningServiceA.id),
      "Turn 2 system prompt bookingState must retain Dental Cleaning",
    );
    assert(
      turn2ModelInput.every(
        (m) =>
          m.role === "system" || m.role === "user" || m.role === "assistant",
      ),
      "Model input roles must all be valid OpenAI-compatible roles (never raw 'tool')",
    );

    const turn2UserMessages = turn2ModelInput.filter((m) => m.role === "user");
    assert.deepStrictEqual(
      turn2UserMessages.map((m) => m.content),
      ["I would like to book Dental Cleaning tomorrow", "3:30"],
      "Turn 2 model input must include the preceding user message and current '3:30' exactly once in chronological order",
    );

    const turn2AssistantMessages = turn2ModelInput.filter(
      (m) => m.role === "assistant",
    );
    assert(
      turn2AssistantMessages.length >= 1 &&
        turn2AssistantMessages.some(
          (m) =>
            m.content.includes("checkAvailability") &&
            m.content.includes("Dental Cleaning"),
        ),
      "Turn 2 model input must include preceding assistant response and checkAvailability tool call/result context",
    );

    // Verify persisted conversation state and messages in PostgreSQL
    const waConversations = await db.conversation.findMany({
      where: { organizationId: testOrgAId },
      include: {
        messages: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
      },
    });
    assert.strictEqual(
      waConversations.length,
      1,
      "Both WhatsApp turns for the same user must resolve to the same Conversation record",
    );
    assert.strictEqual(
      (waConversations[0].bookingState as { serviceId?: string }).serviceId,
      cleaningServiceA.id,
      "Persisted bookingState must retain Dental Cleaning serviceId",
    );
    assert(
      waConversations[0].messages.some((m) => m.role === "TOOL") &&
        waConversations[0].messages.filter((m) => m.role === "USER").length ===
          2 &&
        waConversations[0].messages.filter((m) => m.role === "ASSISTANT")
          .length === 2,
      "Conversation must persist USER, TOOL, and ASSISTANT messages across turns",
    );
    console.log(
      "  ✔ Turn 2: Model input verified (user, assistant, tool context, no duplicates) & Dental Cleaning retained across fresh handler instance.",
    );

    // 4. Turn 3 via another fresh handler instance: reply "3:30" when 3:30 PM is in offered slots
    const handlerInstance3 = WhatsAppSessionManager.createInstance();
    await handlerInstance3.handleIncomingMessages(testOrgAId, mockSockA, {
      type: "notify",
      messages: [
        {
          key: {
            fromMe: false,
            remoteJid: patientJid,
            id: `wa_ctx_msg_3_${timestamp}`,
          },
          message: {
            conversation: "3:30",
          },
        },
      ],
    });

    assert.strictEqual(sentRepliesA.length, 3);
    assert(
      sentRepliesA[2].text.includes("3:30 PM") &&
        sentRepliesA[2].text.includes("Dental Cleaning"),
      `Turn 3 deterministic slot selection must pick 3:30 PM for Dental Cleaning. Got: ${sentRepliesA[2].text}`,
    );
    console.log(
      "  ✔ Turn 3: Deterministic '3:30' slot match preserved Dental Cleaning across fresh handler instance.",
    );

    // 5. Verify >20 messages history window loads latest messages chronologically (not oldest 20)
    const longConvo = await db.conversation.create({
      data: {
        organizationId: testOrgAId,
        sessionId: `whatsapp:longhistory_${timestamp}@s.whatsapp.net`,
        bookingState: {
          serviceId: cleaningServiceA.id,
          serviceName: cleaningServiceA.name,
          requestedDate: "2026-11-27",
          dateDisplay: "Friday, November 27, 2026",
        },
      },
    });
    const baseTime = Date.now() - 60_000;
    for (let i = 1; i <= 24; i++) {
      await db.conversationMessage.create({
        data: {
          conversationId: longConvo.id,
          role: i % 2 === 1 ? "USER" : "ASSISTANT",
          content: `historical-turn-${i}`,
          createdAt: new Date(baseTime + i * 100),
        },
      });
    }
    capturedModelInputs.length = 0;
    await ReceptionistService.processMessage({
      organizationId: testOrgAId,
      sessionId: `whatsapp:longhistory_${timestamp}@s.whatsapp.net`,
      message: "3:30",
      channel: "chat",
    });
    const longConvoInput = capturedModelInputs[0];
    const longUserMsgs = longConvoInput
      .filter((m) => m.role === "user")
      .map((m) => m.content);
    assert(
      longUserMsgs.includes("historical-turn-23") &&
        longUserMsgs.includes("3:30") &&
        !longUserMsgs.includes("historical-turn-1"),
      `History retrieval must retain newest messages in chronological order when >20 messages exist. Got: ${JSON.stringify(longUserMsgs)}`,
    );
    console.log(
      "  ✔ Long conversation (>20 messages) retains latest history chronologically.",
    );

    // 6. Verify multi-tenant isolation on WhatsApp (same remoteJid, different clinic)
    const sentRepliesB: Array<{ jid: string; text: string }> = [];
    const mockSockB = {
      sendMessage: async (jid: string, content: { text: string }) => {
        sentRepliesB.push({ jid, text: content.text });
        return {};
      },
    };
    await handlerInstance3.handleIncomingMessages(testOrgBId, mockSockB, {
      type: "notify",
      messages: [
        {
          key: {
            fromMe: false,
            remoteJid: patientJid,
            id: `wa_ctx_msg_orgb_${timestamp}`,
          },
          message: {
            conversation: "Hello!",
          },
        },
      ],
    });
    assert.strictEqual(sentRepliesB.length, 1);
    assert(
      sentRepliesB[0].text.includes("Summit Smile Studio"),
      "Org B WhatsApp reply must stay strictly scoped to Org B",
    );
    console.log("  ✔ WhatsApp tenant isolation verified.");

    // 7. Verify existing web chatbot (ReceptionistService + streamReceptionistResponse) continues to work
    const webTurn1 = await ReceptionistService.processMessage({
      organizationId: testOrgAId,
      message: "I want Dental Cleaning tomorrow",
      channel: "chat",
    });
    assert(webTurn1.conversationId);
    assert(webTurn1.reply.includes("Dental Cleaning"));

    const webTurn2 = await ReceptionistService.processMessage({
      organizationId: testOrgAId,
      conversationId: webTurn1.conversationId,
      message: "3:30",
      channel: "chat",
    });
    assert.strictEqual(webTurn2.conversationId, webTurn1.conversationId);
    assert(
      webTurn2.reply.includes("Dental Cleaning") &&
        webTurn2.reply.includes("3:30 PM"),
      `Web chatbot Turn 2 must retain Dental Cleaning. Got: ${webTurn2.reply}`,
    );

    let streamConvId = "";
    let streamReply1 = "";
    for await (const ev of streamReceptionistResponse({
      organizationId: testOrgAId,
      message: "I want Dental Cleaning tomorrow",
    })) {
      if (ev.type === "done") {
        streamConvId = ev.conversationId;
        streamReply1 = ev.reply;
      }
    }
    assert(streamConvId.length > 0 && streamReply1.includes("Dental Cleaning"));

    let streamReply2 = "";
    for await (const ev of streamReceptionistResponse({
      organizationId: testOrgAId,
      conversationId: streamConvId,
      message: "3:30",
    })) {
      if (ev.type === "done") {
        streamReply2 = ev.reply;
      }
    }
    assert(
      streamReply2.includes("Dental Cleaning") &&
        streamReply2.includes("3:30 PM"),
      `Streaming web chatbot Turn 2 must retain Dental Cleaning. Got: ${streamReply2}`,
    );
    console.log("  ✔ Existing web chatbot (service + streaming) passed.");
  } finally {
    setAIProviderForTesting(null);
    await db.conversationMessage.deleteMany({
      where: {
        conversation: { organizationId: { in: [testOrgAId, testOrgBId] } },
      },
    });
    await db.conversation.deleteMany({
      where: { organizationId: { in: [testOrgAId, testOrgBId] } },
    });
    await db.whatsAppProcessedMessage.deleteMany({
      where: { organizationId: { in: [testOrgAId, testOrgBId] } },
    });
    await db.appointment.deleteMany({
      where: { organizationId: { in: [testOrgAId, testOrgBId] } },
    });
    await db.workingHours.deleteMany({
      where: { organizationId: { in: [testOrgAId, testOrgBId] } },
    });
    await db.dentist.deleteMany({
      where: { organizationId: { in: [testOrgAId, testOrgBId] } },
    });
    await db.service.deleteMany({
      where: { organizationId: { in: [testOrgAId, testOrgBId] } },
    });
    await db.organization.deleteMany({
      where: { id: { in: [testOrgAId, testOrgBId] } },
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
  runWhatsAppContextTests()
    .then(() => {
      console.log("\n✔ WhatsApp Conversation Context Test Suite Passed!\n");
      process.exit(0);
    })
    .catch((err) => {
      console.error(
        "\n❌ WhatsApp Conversation Context Test Suite Failed:",
        err,
      );
      process.exit(1);
    });
}
