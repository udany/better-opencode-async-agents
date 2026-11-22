import type { FilteredMessage, MessageFilter, TaskMessage } from "../types";

type AssistantPart = NonNullable<TaskMessage["content"]>[number];

function textOf(message: TaskMessage): string {
  if (typeof message.text === "string") return message.text;
  return "";
}

function partText(parts: AssistantPart[] | undefined): string {
  return (parts ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .filter((text) => text.length > 0)
    .join("\n");
}

function partThinking(parts: AssistantPart[] | undefined): AssistantPart[] {
  return (parts ?? []).filter((part) => part.type === "reasoning");
}

function partTools(parts: AssistantPart[] | undefined): AssistantPart[] {
  return (parts ?? []).filter((part) => part.type === "tool");
}

export function assignMessageIds(messages: TaskMessage[]): TaskMessage[] {
  return messages.map((message, index) => ({
    ...message,
    id: message?.id ?? `msg_${index}`,
  }));
}

export function filterMessages(messages: TaskMessage[], filter: MessageFilter): FilteredMessage[] {
  const includeThinking = filter.includeThinking === true;
  const includeToolResults = filter.includeToolResults === true;

  const withIds = assignMessageIds(messages);

  const sinceIndex = filter.sinceMessageId
    ? withIds.findIndex((message) => message?.id === filter.sinceMessageId)
    : -1;

  const sliced = sinceIndex >= 0 ? withIds.slice(sinceIndex + 1) : withIds;

  const filtered: FilteredMessage[] = [];

  for (const message of sliced) {
    if (message.type === "idle" || message.type === "compaction") continue;

    const isAssistant = message.type === "assistant";
    const tools = isAssistant ? partTools(message.content) : [];
    const thinking = isAssistant && includeThinking ? partThinking(message.content) : [];

    const text = isAssistant ? partText(message.content) : textOf(message);
    const thinkingText = thinking
      .map((part) => part.text ?? "")
      .filter((part) => part.length > 0)
      .join("\n");
    const limitedThinking =
      typeof filter.thinkingMaxChars === "number"
        ? thinkingText.slice(0, Math.max(0, filter.thinkingMaxChars))
        : thinkingText;

    if (!text && !limitedThinking && tools.length === 0) continue;

    const firstPart = isAssistant ? message.content?.[0]?.type : undefined;
    const type = firstPart === "reasoning" ? "thinking" : (firstPart ?? "text");

    const visibleTools = includeToolResults
      ? tools
      : tools.map((part) => ({ type: part.type, name: part.name }));

    filtered.push({
      id: message.id ?? "message",
      role: isAssistant ? "assistant" : message.type ?? "user",
      type,
      content: text || limitedThinking,
      thinking: limitedThinking || undefined,
      toolCalls: visibleTools.length > 0 ? visibleTools : undefined,
      timestamp:
        typeof message.time?.created === "number"
          ? new Date(message.time.created).toISOString()
          : undefined,
    });
  }

  if (typeof filter.messageLimit === "number" && filter.messageLimit >= 0) {
    return filtered.slice(-filter.messageLimit);
  }

  return filtered;
}
