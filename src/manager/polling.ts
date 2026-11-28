import {
  COMPLETION_DISPLAY_DURATION,
  STREAMING_FRAMES,
  TOOL_FRAMES,
  WAITING_FRAMES,
  WAITING_FRAME_INTERVAL,
} from "../constants";
import { countToolCalls, currentRunOutcome, lastMessageOutcome, setTaskStatus } from "../helpers";
import { trace, traceError, traceTask } from "../trace";
import type { BackgroundTask, OpencodeClient, TaskMessage, TaskPhase } from "../types";
import { captureTaskResultFromMessages } from "./task-lifecycle";

/**
 * FALLBACK & PROGRESS MECHANISM: Polling for task status updates.
 *
 * Primary completion detection is event-based (session.idle events).
 * Polling serves two purposes:
 * 1. Fallback for when events are missed (e.g., during reconnection)
 * 2. Progress updates for the toast display (tool calls, etc.)
 *
 * Progress updates are polled every 100ms. Terminal-state history checks are
 * limited to COMPLETION_FALLBACK_INTERVAL_MS because terminal events are primary.
 */
const POLLING_INTERVAL_MS = 100;
export const COMPLETION_FALLBACK_INTERVAL_MS = 5000;

export function startPolling(
  pollingInterval: Timer | undefined,
  pollFn: () => void
): Timer | undefined {
  if (pollingInterval) return pollingInterval;
  trace("poll.start", { intervalMs: POLLING_INTERVAL_MS });

  return setInterval(() => {
    pollFn();
  }, POLLING_INTERVAL_MS);
}

/**
 * Stop polling for task status updates.
 *
 * Clears the polling interval.
 */
export function stopPolling(pollingInterval: Timer | undefined): void {
  trace("poll.stop", { hadInterval: Boolean(pollingInterval) });
  if (pollingInterval) {
    clearInterval(pollingInterval);
  }
}

/**
 * FALLBACK: Poll running/resumed tasks to check their status and progress.
 *
 * Primary completion detection is via session.idle events. This polling
 * function serves as a fallback mechanism when events are missed.
 *
 * V2 writes an `idle` message with an `outcome` when a run ends, so the poll
 * reads the session's messages instead of a separate status map.
 */
export async function pollRunningTasks(
  ctx: OpencodeClient,
  tasks: Map<string, BackgroundTask>,
  updateTaskProgress: (task: BackgroundTask) => Promise<void>,
  notifyParentSession: (task: BackgroundTask) => void,
  clearAllTasks: () => void,
  stopPolling: () => void,
  getTasksArray: () => BackgroundTask[],
  getTaskMessages?: (sessionID: string) => Promise<TaskMessage[]>,
  persistTask?: (task: BackgroundTask) => void,
  emitTaskEvent?: (
    eventType: "task.completed" | "task.error" | "task.cancelled",
    task: BackgroundTask
  ) => void
): Promise<void> {
  try {
    const now = Date.now();
    traceTick(getTasksArray());

    // The parent-readability check that used to live here called
    // `clearAllTasks()` on any read failure. One failed request for one
    // session therefore stopped polling and dropped every task in the process,
    // which silenced notifications for children that were still running. A
    // deleted parent is handled by its own `session.deleted` event, and that
    // event drops only the tasks that parent launched.

    for (const task of tasks.values()) {
      if (task.status !== "running" && task.status !== "resumed") continue;

      // Interactive sessions complete only via bgagent_finish, not on idle.
      if (task.kind === "interactive") {
        await updateTaskProgress(task);
        continue;
      }

      if (
        task.lastCompletionCheckAt !== undefined &&
        now - task.lastCompletionCheckAt < COMPLETION_FALLBACK_INTERVAL_MS
      ) {
        await updateTaskProgress(task);
        continue;
      }

      task.lastCompletionCheckAt = now;
      if (!getTaskMessages) {
        await updateTaskProgress(task);
        continue;
      }

      let messages: TaskMessage[];
      try {
        messages = await getTaskMessages(task.sessionID);
      } catch (error) {
        traceError("poll.messages.error", error, traceTask(task));
        await updateTaskProgress(task);
        continue;
      }

      // An event and this poll can both observe the same idle. Only the first
      // caller that still sees an active task may perform the terminal transition.
      if (task.status !== "running" && task.status !== "resumed") continue;
      const outcome = task.lastPromptMessageID
        ? currentRunOutcome(messages, task.lastPromptMessageID)
        : task.resumeCount === 0
          ? lastMessageOutcome(messages)
          : undefined;
      const last = messages[messages.length - 1];
      trace("poll.classified", {
        ...traceTask(task),
        messageCount: messages.length,
        lastType: last?.type,
        lastOutcome: last?.outcome,
        outcome: outcome ?? "none",
      });
      if (outcome && task.progress) task.progress.toolCalls = countToolCalls(messages);

      if (outcome === "interrupted") {
        setTaskStatus(task, "cancelled", {
          error: "stopped manually",
          persistFn: persistTask,
          emitFn: emitTaskEvent,
        });
        notifyParentSession(task);
        continue;
      }

      if (outcome === "failed") {
        const idle = [...messages].reverse().find((message) => message.type === "idle");
        setTaskStatus(task, "error", {
          error: idle?.error?.message ?? "The task failed.",
          persistFn: persistTask,
          emitFn: emitTaskEvent,
        });
        notifyParentSession(task);
        continue;
      }

      if (outcome === "succeeded") {
        captureTaskResultFromMessages(task, messages);
        setTaskStatus(task, "completed", { persistFn: persistTask, emitFn: emitTaskEvent });
        notifyParentSession(task);
        continue;
      }

      await updateTaskProgress(task);
    }

    // Check if any running or resumed tasks remain
    const hasRunningTasks = getTasksArray().some(
      (t) => t.status === "running" || t.status === "resumed"
    );

    // Clean up old completed tasks when no running tasks (only after result retrieved)
    if (!hasRunningTasks) {
      for (const [taskId, task] of tasks) {
        if (task.status !== "running" && task.completedAt) {
          if (
            task.resultRetrievedAt &&
            now - new Date(task.resultRetrievedAt).getTime() > COMPLETION_DISPLAY_DURATION
          ) {
            tasks.delete(taskId);
          }
        }
      }
    }

    // Check if we should continue polling
    const hasActiveOrRecentTasks = getTasksArray().some((t) => {
      if (t.status === "running" || t.status === "resumed") return true;
      if (t.completedAt) {
        const completedTime = new Date(t.completedAt).getTime();
        return now - completedTime <= COMPLETION_DISPLAY_DURATION;
      }
      return false;
    });

    if (!hasActiveOrRecentTasks) {
      trace("poll.loop.end", { reason: "no-active-or-recent-tasks" });
      stopPolling();
      return;
    }
  } catch (error) {
    // Ignore polling errors
    traceError("poll.error", error);
  }
}

/** Heartbeat throttle: one poll summary every 5s, not one per 100ms tick. */
let lastTickTraceAt = 0;

function traceTick(tasks: BackgroundTask[]): void {
  const now = Date.now();
  if (now - lastTickTraceAt < 5000) return;
  lastTickTraceAt = now;
  trace("poll.tick", {
    taskCount: tasks.length,
    active: tasks.filter((t) => t.status === "running" || t.status === "resumed").length,
    states: tasks.map((t) => `${t.sessionID.slice(4, 12)}:${t.status}:r${t.resumeCount}`),
  });
}

/**
 * Update task progress information.
 *
 * Fetches messages from the task's session and updates:
 * - Tool call count
 * - Last 3 tools used
 * - Last update timestamp
 * - Current phase (waiting / streaming / tool)
 * - Per-phase animation frames
 */
export async function updateTaskProgress(
  task: BackgroundTask,
  ctx: OpencodeClient
): Promise<void> {
  try {
    const messages = (await ctx.session.context({
      sessionID: task.sessionID,
    })) as TaskMessage[];

    let toolCalls = 0;
    const toolCallsByName: Record<string, number> = {};
    const allTools: string[] = [];
    let totalTextCharCount = 0;
    let hasAnyAssistantContent = false;

    for (const message of messages) {
      if (message.type !== "assistant") continue;

      for (const part of message.content ?? []) {
        if (part.type === "tool" && part.name) {
          toolCalls++;
          toolCallsByName[part.name] = (toolCallsByName[part.name] ?? 0) + 1;
          allTools.push(part.name);
          hasAnyAssistantContent = true;
        } else if (part.type === "text" && part.text && part.text.length > 0) {
          totalTextCharCount += part.text.length;
          hasAnyAssistantContent = true;
        }
      }
    }

    // Determine phase based on activity delta, not message part order.
    // Using last-part-type causes 'tool' to dominate because assistant messages
    // typically end with a tool call part. Instead, compare tool count changes:
    //   - No assistant content at all → waiting
    //   - Tool count increased since last poll → tool (actively calling tools)
    //   - Otherwise → streaming (LLM generating text / idle between actions)
    const prevToolCallsForPhase = task.progress?.toolCalls ?? 0;
    let phase: TaskPhase;
    if (!hasAnyAssistantContent) {
      phase = "waiting";
    } else if (toolCalls > prevToolCallsForPhase) {
      phase = "tool";
    } else {
      phase = "streaming";
    }

    // Initialize progress if needed
    if (!task.progress) {
      task.progress = {
        toolCalls: 0,
        toolCallsByName: {},
        lastTools: [],
        lastUpdate: new Date().toISOString(),
        phase: "waiting",
        textCharCount: 0,
        streamFrame: 0,
        waitingFrame: 0,
        toolFrame: 0,
        brailleFrame: 0,
        progressBarFrame: 0,
      };
    }

    // Auto-advance braille spinner every poll for active phases.
    if (phase !== "waiting") {
      task.progress.brailleFrame =
        ((task.progress.brailleFrame ?? 0) + 1) % STREAMING_FRAMES.length;
    }

    // Advance progress bar on state-change events only.
    const prevPhase = task.progress._prevPhase;
    const prevToolCalls = task.progress.toolCalls;
    const prevTextChars = task.progress.textCharCount;
    const hasEvent =
      phase !== prevPhase || toolCalls !== prevToolCalls || totalTextCharCount !== prevTextChars;
    if (hasEvent && phase !== "waiting") {
      task.progress.progressBarFrame =
        ((task.progress.progressBarFrame ?? 0) + 1) % TOOL_FRAMES.length;
    }
    task.progress._prevPhase = phase;

    // Advance waiting frame by poll interval when waiting.
    if (phase === "waiting") {
      const waitPollCount = (task.progress._waitPollCount ?? 0) + 1;
      task.progress._waitPollCount = waitPollCount;
      if (waitPollCount >= WAITING_FRAME_INTERVAL) {
        task.progress.waitingFrame =
          ((task.progress.waitingFrame ?? 0) + 1) % WAITING_FRAMES.length;
        task.progress._waitPollCount = 0;
      }
    } else {
      task.progress._waitPollCount = 0;
    }

    // Update all progress fields
    task.progress.toolCalls = toolCalls;
    task.progress.toolCallsByName = toolCallsByName;
    task.progress.lastTools = allTools.slice(-3);
    task.progress.lastUpdate = new Date().toISOString();
    task.progress.phase = phase;
    task.progress.textCharCount = totalTextCharCount;
  } catch {
    // Ignore progress update errors
  }
}

/**
 * Format a duration between two dates as a human-readable string.
 *
 * Examples:
 * - "5s" (5 seconds)
 * - "2m 30s" (2 minutes 30 seconds)
 * - "1h 15m 20s" (1 hour 15 minutes 20 seconds)
 */
export function formatDuration(start: Date, end?: Date): string {
  const duration = (end ?? new Date()).getTime() - start.getTime();
  const seconds = Math.floor(duration / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);

  if (hours > 0) {
    return `${hours}h ${minutes % 60}m ${seconds % 60}s`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds % 60}s`;
  }
  return `${seconds}s`;
}
