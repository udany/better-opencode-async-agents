import { currentRunOutcome, lastMessageOutcome, setTaskStatus } from "../helpers";
import type { BackgroundTask, OpencodeClient, TaskMessage } from "../types";
import { captureTaskResultFromMessages } from "./task-lifecycle";

// =============================================================================
// Event Handling Functions
// =============================================================================

type PluginEvent = {
  type: string;
  data?: Record<string, unknown>;
};

/**
 * Starts the event subscription to listen for session events.
 * V2 exposes the public event stream as an async iterable; the returned
 * function aborts the subscription when the plugin unloads.
 */
export function startEventSubscription(
  ctx: OpencodeClient,
  handleEvent: (event: PluginEvent) => void | Promise<void>
): () => void {
  const controller = new AbortController();

  const run = async (): Promise<void> => {
    while (!controller.signal.aborted) {
      try {
        for await (const event of ctx.event.subscribe({
          signal: controller.signal,
          types: [
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
            "session.idle",
            "session.deleted",
          ],
        })) {
          await handleEvent(event as unknown as PluginEvent);
        }
      } catch {
        // Stream ended or failed; retry below unless the plugin unloaded.
      }

      if (controller.signal.aborted) return;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  };

  void run();
  return () => controller.abort();
}

/**
 * Handles incoming events and triggers appropriate actions.
 * Primary completion detection uses session.execution terminal events.
 * session.idle remains a fallback for SDK versions that emit only idle.
 */
export async function handleEvent(
  event: PluginEvent,
  callbacks: {
    clearAllTasks: () => void;
    getTasksArray: () => BackgroundTask[];
    notifyParentSession: (task: BackgroundTask) => void;
    notifyParkedParentSession?: (task: BackgroundTask) => void | Promise<void>;
    persistTask: (task: BackgroundTask) => void;
    emitTaskEvent?: (
      eventType: "task.completed" | "task.error" | "task.cancelled",
      task: BackgroundTask
    ) => void;
    getTaskMessages?: (sessionID: string) => Promise<TaskMessage[]>;
  }
): Promise<void> {
  const {
    clearAllTasks,
    getTasksArray,
    notifyParentSession,
    notifyParkedParentSession,
    persistTask,
    emitTaskEvent,
    getTaskMessages,
  } = callbacks;
  const data = event.data ?? {};

  // NOTE: task bookkeeping is deliberately NOT tied to TUI key commands.
  // Those fire when the user looks at or leaves a conversation, and clearing on
  // them aborted every background task and then dropped it from memory.

  // Clear if parent session is deleted
  if (event.type === "session.deleted") {
    const sessionID = data.sessionID as string | undefined;
    if (!sessionID) return;

    // Check if this is a parent session being deleted
    const affectedTasks = getTasksArray().filter((t) => t.parentSessionID === sessionID);
    if (affectedTasks.length > 0) {
      clearAllTasks();
      return;
    }

    // Also handle if it's a background task's session
    const task = getTasksArray().find((t) => t.sessionID === sessionID);
    if (!task) return;

    if (task.status === "running") {
      setTaskStatus(task, "cancelled", {
        error: "Session deleted",
        persistFn: persistTask,
        emitFn: emitTaskEvent,
      });
    }
    return;
  }

  if (event.type === "session.idle") {
    await finishTaskFromEvent(event, callbacks);
  } else if (
    event.type === "session.execution.succeeded" ||
    event.type === "session.execution.failed" ||
    event.type === "session.execution.interrupted"
  ) {
    await finishTaskFromEvent(event, callbacks);
  }
}

async function finishTaskFromEvent(
  event: PluginEvent,
  callbacks: {
    getTasksArray: () => BackgroundTask[];
    notifyParentSession: (task: BackgroundTask) => void;
    notifyParkedParentSession?: (task: BackgroundTask) => void | Promise<void>;
    persistTask: (task: BackgroundTask) => void;
    emitTaskEvent?: (
      eventType: "task.completed" | "task.error" | "task.cancelled",
      task: BackgroundTask
    ) => void;
    getTaskMessages?: (sessionID: string) => Promise<TaskMessage[]>;
  }
): Promise<void> {
  const {
    getTasksArray,
    notifyParentSession,
    notifyParkedParentSession,
    persistTask,
    emitTaskEvent,
    getTaskMessages,
  } = callbacks;
  const data = event.data ?? {};
  const sessionID = data.sessionID as string | undefined;
  if (!sessionID) return;

  const task = getTasksArray().find((candidate) => candidate.sessionID === sessionID);
  if (!task || task.kind === "interactive") return;
  if (task.status !== "running" && task.status !== "resumed") return;

  let outcome: "succeeded" | "failed" | "interrupted" | undefined;
  if (event.type === "session.execution.succeeded") {
    outcome = "succeeded";
  } else if (event.type === "session.execution.failed") {
    outcome = "failed";
  } else if (event.type === "session.execution.interrupted") {
    outcome = "interrupted";
  }

  let messages: TaskMessage[] | undefined;
  if (getTaskMessages) {
    try {
      messages = await getTaskMessages(sessionID);
      // session.idle has no outcome in its event payload. Use history to
      // classify it; execution terminal events do not depend on history.
      if (event.type === "session.idle") {
        outcome = task.lastPromptMessageID
          ? currentRunOutcome(messages, task.lastPromptMessageID)
          : task.resumeCount === 0
            ? lastMessageOutcome(messages)
            : undefined;
      }
    } catch {
      // The event still establishes that execution ended. A missing history
      // read can hide the final text, but must not hide the completion notice.
    }
  }

  if (!outcome) {
    if (event.type === "session.idle") await notifyParkedParentSession?.(task);
    return;
  }
  // A history read can overlap a later resume or another terminal event.
  if (task.status !== "running" && task.status !== "resumed") return;

  if (outcome === "interrupted") {
    setTaskStatus(task, "cancelled", {
      error:
        event.type === "session.idle" ||
        (event.type === "session.execution.interrupted" && data.reason === "user")
          ? "stopped manually"
          : "The task was interrupted.",
      persistFn: persistTask,
      emitFn: emitTaskEvent,
    });
  } else if (outcome === "failed") {
    const error =
      event.type === "session.execution.failed" &&
      typeof data.error === "object" &&
      data.error !== null &&
      "message" in data.error &&
      typeof data.error.message === "string"
        ? data.error.message
        : messages
          ? [...messages].reverse().find((message) => message.type === "idle")?.error?.message ??
            "The task failed."
          : "The task failed.";
    setTaskStatus(task, "error", { error, persistFn: persistTask, emitFn: emitTaskEvent });
  } else {
    if (messages) captureTaskResultFromMessages(task, messages);
    setTaskStatus(task, "completed", { persistFn: persistTask, emitFn: emitTaskEvent });
  }
  notifyParentSession(task);
}
