import { describe, expect, test } from "bun:test";
import type { FilteredMessage, MessageFilter, TaskMessage } from "../../types";
import { assignMessageIds, filterMessages } from "../messages";

const textMessage = (role: "user" | "assistant", text: string): TaskMessage =>
  role === "user"
    ? { type: "user", text }
    : { type: "assistant", content: [{ type: "text", text }] };

const thinkingMessage = (text: string): TaskMessage => ({
  type: "assistant",
  content: [{ type: "reasoning", text }],
});

const toolMessage = (name: string, result: string): TaskMessage => ({
  type: "assistant",
  content: [
    {
      type: "tool",
      name,
      state: { status: "completed", input: {}, content: [{ type: "text", text: result }] },
    },
  ],
});

const toIds = (messages: FilteredMessage[]): string[] => messages.map((message) => message.id);

const runFilter = (messages: TaskMessage[], filter: MessageFilter = {}): FilteredMessage[] =>
  filterMessages(messages, filter);

describe("messages", () => {
  describe("assignMessageIds", () => {
    test("assigns msg_N IDs to messages without IDs", () => {
      const messages = [textMessage("user", "Hello"), textMessage("assistant", "Hi there")];
      const result = assignMessageIds(messages);

      expect(result[0]?.id).toBe("msg_0");
      expect(result[1]?.id).toBe("msg_1");
    });

    test("preserves existing IDs", () => {
      const messages = [
        { id: "msg_existing", ...textMessage("user", "Hello") },
        textMessage("assistant", "Hi there"),
      ];
      const result = assignMessageIds(messages);

      expect(result[0]?.id).toBe("msg_existing");
      expect(result[1]?.id).toBe("msg_1");
    });
  });

  describe("filterMessages", () => {
    test("returns all messages for an empty filter", () => {
      const messages = [
        textMessage("user", "Q1"),
        textMessage("assistant", "A1"),
        textMessage("user", "Q2"),
      ];
      const result = runFilter(messages);

      expect(result).toHaveLength(3);
      expect(toIds(result)).toEqual(["msg_0", "msg_1", "msg_2"]);
      expect(result.map((message) => message.content)).toEqual(["Q1", "A1", "Q2"]);
    });

    test("maps V2 roles and content into the FilteredMessage shape", () => {
      const messages = [textMessage("user", "Question"), textMessage("assistant", "Answer")];
      const result = runFilter(messages);

      expect(result[0]?.role).toBe("user");
      expect(result[0]?.type).toBe("text");
      expect(result[0]?.content).toBe("Question");
      expect(result[1]?.role).toBe("assistant");
      expect(result[1]?.type).toBe("text");
      expect(result[1]?.content).toBe("Answer");
    });

    test("returns only messages after sinceMessageId when ID exists", () => {
      const messages = [
        textMessage("user", "Q1"),
        textMessage("assistant", "A1"),
        textMessage("user", "Q2"),
        textMessage("assistant", "A2"),
      ];
      const result = runFilter(messages, { sinceMessageId: "msg_1" });

      expect(result).toHaveLength(2);
      expect(toIds(result)).toEqual(["msg_2", "msg_3"]);
      expect(result.map((message) => message.content)).toEqual(["Q2", "A2"]);
    });

    test("returns all messages when sinceMessageId does not exist", () => {
      const messages = [textMessage("user", "Q1"), textMessage("assistant", "A1")];
      const result = runFilter(messages, { sinceMessageId: "msg_999" });

      expect(result).toHaveLength(2);
      expect(toIds(result)).toEqual(["msg_0", "msg_1"]);
    });

    test("omits reasoning when includeThinking is false", () => {
      const messages = [
        textMessage("user", "Q1"),
        thinkingMessage("private chain of thought"),
        textMessage("assistant", "A1"),
      ];
      const result = runFilter(messages);

      expect(result).toHaveLength(2);
      expect(result.every((message) => message.type !== "thinking")).toBe(true);
    });

    test("preserves reasoning when includeThinking is true", () => {
      const messages = [thinkingMessage("private chain of thought"), textMessage("assistant", "A1")];
      const result = runFilter(messages, { includeThinking: true });

      expect(result).toHaveLength(2);
      expect(result[0]?.type).toBe("thinking");
      expect(result[0]?.content).toBe("private chain of thought");
    });

    test("keeps a tool call but omits its result by default", () => {
      const messages = [
        textMessage("assistant", "I will run a tool"),
        toolMessage("read", "tool output payload"),
        textMessage("assistant", "Done"),
      ];
      const result = runFilter(messages);
      const tool = result.find((message) => message.type === "tool");

      expect(result).toHaveLength(3);
      expect(tool?.toolCalls).toEqual([{ type: "tool", name: "read" }]);
    });

    test("includes the tool result when includeToolResults is true", () => {
      const messages = [toolMessage("read", "tool output payload"), textMessage("assistant", "Done")];
      const result = runFilter(messages, { includeToolResults: true });
      const tool = result.find((message) => message.type === "tool");

      expect(result).toHaveLength(2);
      expect(tool?.toolCalls?.[0]?.state?.content).toEqual([
        { type: "text", text: "tool output payload" },
      ]);
    });

    test("truncates thinking content with thinkingMaxChars", () => {
      const thinkingText = "abcdefghijklmnopqrstuvwxyz";
      const result = runFilter([thinkingMessage(thinkingText)], {
        includeThinking: true,
        thinkingMaxChars: 10,
      });

      expect(result).toHaveLength(1);
      expect(result[0]?.type).toBe("thinking");
      expect(result[0]?.content.length).toBe(10);
      expect(result[0]?.content).toBe("abcdefghij");
    });

    test("returns only the last N messages with messageLimit", () => {
      const messages = [
        textMessage("user", "Q1"),
        textMessage("assistant", "A1"),
        textMessage("user", "Q2"),
        textMessage("assistant", "A2"),
        textMessage("user", "Q3"),
      ];
      const result = runFilter(messages, { messageLimit: 2 });

      expect(result).toHaveLength(2);
      expect(toIds(result)).toEqual(["msg_3", "msg_4"]);
      expect(result.map((message) => message.content)).toEqual(["A2", "Q3"]);
    });

    test("applies combined filters in pipeline order", () => {
      const messages = [
        textMessage("user", "Q0"),
        thinkingMessage("thought-1"),
        textMessage("assistant", "A1"),
        thinkingMessage("thought-2"),
        textMessage("assistant", "A2"),
      ];
      const result = runFilter(messages, {
        sinceMessageId: "msg_0",
        includeThinking: true,
        messageLimit: 2,
      });

      expect(result).toHaveLength(2);
      expect(toIds(result)).toEqual(["msg_3", "msg_4"]);
      expect(result.map((message) => message.type)).toEqual(["thinking", "text"]);
      expect(result.map((message) => message.content)).toEqual(["thought-2", "A2"]);
    });
  });
});
