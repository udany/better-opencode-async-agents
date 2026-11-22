import { lastMessageOutcome, setTaskStatus } from "../helpers";
import type { BackgroundTask, OpencodeClient, TaskMessage } from "../types";
import { captureTaskResult, captureTaskResultFromMessages } from "./task-lifecycle";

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
          types: ["session.idle", "session.deleted"],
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
 * Primary completion detection mechanism via session.idle events.
 */
export async function handleEvent(
  event: PluginEvent,
  callbacks: {
    clearAllTasks: () => void;
    getTasksArray: () => BackgroundTask[];
    notifyParentSession: (task: BackgroundTask) => void;
    persistTask: (task: BackgroundTask) => void;
    emitTaskEvent?: (
      eventType: "task.completed" | "task.error" | "task.cancelled",
      task: BackgroundTask
    ) => void;
    getTaskMessages?: (sessionID: string) => Promise<TaskMessage[]>;
  }
): Promise<void> {
  const { clearAllTasks, getTasksArray, notifyParentSession, persistTask, emitTaskEvent, getTaskMessages } =
    callbacks;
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
    const sessionID = data.sessionID as string | undefined;
    if (!sessionID) return;

    const task = getTasksArray().find((t) => t.sessionID === sessionID);
    if (!task) return;

    // Interactive sessions complete only when the agent calls bgagent_finish —
    // going idle just means "waiting for the user", so never auto-complete them.
    if (task.kind === "interactive") return;

    // Complete running and resumed tasks on idle. Resumed tasks are deliberately
    // NOT completed by the poll loop, so the idle event is their completion signal.
    if (task.status !== "running" && task.status !== "resumed") return;

    // The idle message records how the run ended: succeeded, failed or
    // interrupted. Read it before deciding, because an interrupted run also
    // produces a plain session.idle event.
    if (getTaskMessages) {
      try {
        const messages = await getTaskMessages(task.sessionID);
        const outcome = lastMessageOutcome(messages);

        if (outcome === "interrupted") {
          setTaskStatus(task, "cancelled", {
            error: "stopped manually",
            persistFn: persistTask,
            emitFn: emitTaskEvent,
          });
          notifyParentSession(task);
          return;
        }

        if (outcome === "failed") {
          const idle = [...messages].reverse().find((message) => message.type === "idle");
          setTaskStatus(task, "error", {
            error: idle?.error?.message ?? "The task failed.",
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
