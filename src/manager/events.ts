import { lastAssistantMessageWasAborted, setTaskStatus } from "../helpers";
import type { BackgroundTask } from "../types";
import { captureTaskResult, captureTaskResultFromMessages } from "./task-lifecycle";

// =============================================================================
// Event Handling Functions
// =============================================================================

/**
 * Starts the event subscription to listen for session events.
 * Automatically reconnects on errors or stream closure.
 */
export async function startEventSubscription(
  client: {
    event: {
      subscribe: () => Promise<{
        stream: AsyncIterable<{ type: string; properties?: Record<string, unknown> }>;
      }>;
    };
  },
  handleEvent: (event: {
    type: string;
    properties?: Record<string, unknown>;
  }) => void | Promise<void>
): Promise<void> {
  try {
    const subscription = await client.event.subscribe();
    // Process events in background
    (async () => {
      for await (const event of subscription.stream) {
        await handleEvent(event);
      }
    })().catch(() => {
      // Stream ended, try to reconnect
      setTimeout(() => startEventSubscription(client, handleEvent), 1000);
    });
  } catch {
    // Failed to subscribe, retry
    setTimeout(() => startEventSubscription(client, handleEvent), 1000);
  }
}

/**
 * Handles incoming events and triggers appropriate actions.
 * Primary completion detection mechanism via session.idle events.
 */
export async function handleEvent(
  event: {
    type: string;
    properties?: Record<string, unknown>;
  },
  callbacks: {
    clearAllTasks: () => void;
    getTasksArray: () => BackgroundTask[];
    notifyParentSession: (task: BackgroundTask) => void;
    persistTask: (task: BackgroundTask) => void;
    emitTaskEvent?: (
      eventType: "task.completed" | "task.error" | "task.cancelled",
      task: BackgroundTask
    ) => void;
    getTaskMessages?: (sessionID: string) => Promise<
      Array<{
        info?: {
          role?: string;
          error?: { name?: string };
          time?: { created?: number; completed?: number };
        };
        parts?: Array<{ type?: string; text?: string }>;
      }>
    >;
  }
): Promise<void> {
  const { clearAllTasks, getTasksArray, notifyParentSession, persistTask, emitTaskEvent, getTaskMessages } =
    callbacks;
  const props = event.properties;

  // NOTE: task bookkeeping is deliberately NOT tied to TUI key commands
  // (session.new / session.switch / session.select / prompt.clear / session.interrupt).
  // Those fire when the user looks at or leaves a conversation, and clearing on them
  // aborted every background task and then dropped it from memory, so `bgagent_list`
  // showed nothing even though the task's session still existed. A task whose session
  // is aborted is handled below by `session.error`; orphan cleanup belongs to the poll
  // loop (parent session gone) and to `session.deleted`.

  // Clear if parent session is deleted
  if (event.type === "session.deleted") {
    const info = props?.info as { id?: string } | undefined;
    if (!info?.id) return;

    // Check if this is a parent session being deleted
    const affectedTasks = getTasksArray().filter((t) => t.parentSessionID === info.id);
    if (affectedTasks.length > 0) {
      clearAllTasks();
      return;
    }

    // Also handle if it's a background task's session
    const task = getTasksArray().find((t) => t.sessionID === info.id);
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

  // A manually interrupted run (ESC / session.abort) emits `session.error` with
  // MessageAbortedError. It is a cancellation, not a completion — record the reason so
  // the notification tells the parent it was stopped instead of "finished".
  if (event.type === "session.error") {
    const sessionID = props?.sessionID as string | undefined;
    if (!sessionID) return;

    const task = getTasksArray().find((t) => t.sessionID === sessionID);
    if (!task) return;
    if (task.status !== "running" && task.status !== "resumed") return;

    const error = props?.error as { name?: string } | undefined;
    if (error?.name !== "MessageAbortedError") return;

    setTaskStatus(task, "cancelled", {
      error: "stopped manually",
      persistFn: persistTask,
      emitFn: emitTaskEvent,
    });
    notifyParentSession(task);
    return;
  }

  if (event.type === "session.idle") {
    const sessionID = props?.sessionID as string | undefined;
    if (!sessionID) return;

    const task = getTasksArray().find((t) => t.sessionID === sessionID);
    if (!task) return;

    // Interactive sessions complete only when the agent calls bgagent_finish —
    // going idle just means "waiting for the user", so never auto-complete them.
    if (task.kind === "interactive") return;

    // Complete running and resumed tasks on idle. Resumed tasks are deliberately
    // NOT completed by the poll loop (its "missing status + existing assistant
    // message" fallback would false-complete them), so the idle event is their
    // completion signal.
    if (task.status !== "running" && task.status !== "resumed") return;

    // An abort also ends in `session.idle`. Check the messages first: the aborted
    // assistant message carries MessageAbortedError, and event order is not guaranteed
    // (idle may arrive before session.error).
    if (getTaskMessages) {
      try {
        const messages = await getTaskMessages(task.sessionID);
        if (lastAssistantMessageWasAborted(messages)) {
          setTaskStatus(task, "cancelled", {
            error: "stopped manually",
            persistFn: persistTask,
            emitFn: emitTaskEvent,
          });
          notifyParentSession(task);
          return;
        }
        // Capture the result from these messages so we do not fetch them twice.
        captureTaskResultFromMessages(task, messages);
      } catch {
        // Fall back to the normal capture path below.
        await captureTaskResult(task, getTaskMessages);
      }
    }
    setTaskStatus(task, "completed", { persistFn: persistTask, emitFn: emitTaskEvent });
    // Trigger notification immediately on event-based completion
    notifyParentSession(task);
  }
}
