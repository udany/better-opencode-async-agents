import { countToolCalls, currentRunOutcome, lastMessageOutcome, setTaskStatus } from "../helpers";
import { trace, traceError, traceTask } from "../trace";
import type { BackgroundTask, OpencodeClient, TaskMessage } from "../types";
import { captureTaskResultFromMessages } from "./task-lifecycle";
// =============================================================================
// Event Handling Functions
// =============================================================================

type PluginEvent = {
  type: string;
  data?: Record<string, unknown>;
};

export interface EventCallbacks {
  getTasksArray: () => BackgroundTask[];
  /**
   * Loads a task that this process does not hold in memory. After a restart the
   * task map starts empty, so without this every event for a still-running task
   * is dropped and its parent is never told.
   */
  resolveTask?: (sessionID: string) => Promise<BackgroundTask | undefined>;
  /** Removes one task from memory without touching any other task. */
  dropTask?: (sessionID: string) => void;
  /** Removes the tasks launched by one parent session. */
  dropTasksForParent?: (parentSessionID: string) => void;
  notifyParentSession: (task: BackgroundTask) => void;
  notifyParkedParentSession?: (task: BackgroundTask) => void | Promise<void>;
  persistTask: (task: BackgroundTask) => void;
  emitTaskEvent?: (
    eventType: "task.completed" | "task.error" | "task.cancelled",
    task: BackgroundTask
  ) => void;
  getTaskMessages?: (sessionID: string) => Promise<TaskMessage[]>;
}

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
  let attempt = 0;

  const run = async (): Promise<void> => {
    while (!controller.signal.aborted) {
      attempt++;
      trace("events.subscribe.attempt", { attempt });
      try {
        trace("events.subscribed", { attempt });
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
        trace("events.stream.ended", { attempt });
      } catch (error) {
        // Stream ended or failed; retry below unless the plugin unloaded.
        traceError("events.stream.error", error, { attempt });
      }

      if (controller.signal.aborted) return;
      trace("events.resubscribe", { attempt, waitMs: 1000 });
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    trace("events.subscription.aborted", { attempt });
  };

  void run();
  return () => {
    trace("events.subscription.disposed", { attempt });
    controller.abort();
  };
}

/** Finds the task a session event refers to, loading it from disk if needed. */
async function findTask(
  sessionID: string,
  callbacks: EventCallbacks
): Promise<BackgroundTask | undefined> {
  const inMemory = callbacks.getTasksArray().find((t) => t.sessionID === sessionID);
  if (inMemory) return inMemory;

  const loaded = await callbacks.resolveTask?.(sessionID);
  if (loaded) {
    trace("events.task.recovered", { ...traceTask(loaded), session: sessionID.slice(0, 14) });
  }
  return loaded;
}

/**
 * Handles incoming events and triggers appropriate actions.
 * Primary completion detection uses session.execution terminal events.
 * session.idle remains a fallback for SDK versions that emit only idle.
 */
export async function handleEvent(event: PluginEvent, callbacks: EventCallbacks): Promise<void> {
  const data = event.data ?? {};

  // NOTE: task bookkeeping is deliberately NOT tied to TUI key commands.
  // Those fire when the user looks at or leaves a conversation, and clearing on
  // them aborted every background task and then dropped it from memory.

  // Clear if parent session is deleted
  if (event.type === "session.deleted") {
    const sessionID = data.sessionID as string | undefined;
    if (!sessionID) return;
    trace("events.session.deleted", {
      session: sessionID.slice(0, 14),
      taskCount: callbacks.getTasksArray().length,
    });

    // Only the tasks this session launched stop being observable. Dropping the
    // whole map here used to abort every running child in the process because
    // one unrelated session was deleted from the UI.
    const affected = callbacks.getTasksArray().filter((t) => t.parentSessionID === sessionID);
    if (affected.length > 0) {
      trace("events.parent.deleted", {
        parent: sessionID.slice(0, 14),
        dropped: affected.map((t) => t.sessionID.slice(4, 12)),
      });
      for (const task of affected) callbacks.dropTask?.(task.sessionID);
      return;
    }

    // Also handle if it's a background task's session
    const task = await findTask(sessionID, callbacks);
    if (!task) return;

    if (task.status === "running" || task.status === "resumed") {
      setTaskStatus(task, "cancelled", {
        error: "Session deleted",
        persistFn: callbacks.persistTask,
        emitFn: callbacks.emitTaskEvent,
      });
    }
    return;
  }

  if (
    event.type === "session.idle" ||
    event.type === "session.execution.succeeded" ||
    event.type === "session.execution.failed" ||
    event.type === "session.execution.interrupted"
  ) {
    await finishTaskFromEvent(event, callbacks);
  }
}

async function finishTaskFromEvent(
  event: PluginEvent,
  callbacks: EventCallbacks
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
  trace("events.received", {
    type: event.type,
    session: sessionID,
    reason: typeof data.reason === "string" ? data.reason : undefined,
    taskCount: getTasksArray().length,
  });
  if (!sessionID) return;

  const task = await findTask(sessionID, callbacks);
  if (!task) {
    // The session the event names is not a task here and is not on disk as one.
    trace("events.task.missing", {
      session: sessionID.slice(0, 14),
      type: event.type,
      knownTasks: getTasksArray().map((t) => t.sessionID.slice(0, 14)),
    });
    return;
  }
  if (task.kind === "interactive") {
    trace("events.skip", { reason: "interactive", ...traceTask(task), type: event.type });
    return;
  }
  if (task.status !== "running" && task.status !== "resumed") {
    trace("events.skip", { reason: "not-active", ...traceTask(task), type: event.type });
    return;
  }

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
        const last = messages[messages.length - 1];
        const promptIndex = task.lastPromptMessageID
          ? messages.findIndex((m) => m.id === task.lastPromptMessageID && m.type === "user")
          : -1;
        trace("events.classified", {
          ...traceTask(task),
          messageCount: messages.length,
          lastType: last?.type,
          lastOutcome: last?.outcome,
          promptIndex,
          outcome: outcome ?? "none",
        });
      }
    } catch (error) {
      // The event still establishes that execution ended. A missing history
      // read can hide the final text, but must not hide the completion notice.
      traceError("events.messages.error", error, traceTask(task));
    }
  }

  if (!outcome) {
    trace("events.parked", { ...traceTask(task), type: event.type });
    if (event.type === "session.idle") await notifyParkedParentSession?.(task);
    return;
  }
  // A history read can overlap a later resume or another terminal event.
  if (task.status !== "running" && task.status !== "resumed") {
    trace("events.skip", { reason: "finished-during-read", ...traceTask(task), outcome });
    return;
  }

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
  // The notice is meant to be factual. A task loaded from disk carries the tool
  // count from its last save, which is stale for a turn that ran tools after it.
  if (messages?.length && task.progress) task.progress.toolCalls = countToolCalls(messages);
  trace("events.terminal", { ...traceTask(task), outcome, source: event.type });
  notifyParentSession(task);
}
