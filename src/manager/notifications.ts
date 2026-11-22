import { shortId } from "../helpers";
import { NOTIFICATION_MESSAGES, SYSTEM_HINT_MESSAGES } from "../prompts";
import type { BackgroundTask, OpencodeClient } from "../types";

// =============================================================================
// Notification Deduplication State
// =============================================================================

type NotifyKind = "completed" | "error" | "cancelled";
const NOTIFY_PRIORITY: Record<NotifyKind, number> = {
  completed: 1,
  cancelled: 2,
  error: 3,
};

interface NotifyState {
  scheduledKind?: NotifyKind;
  sentKind?: NotifyKind;
  timer?: ReturnType<typeof setTimeout>;
}

const notifyStateMap = new Map<string, NotifyState>();

// =============================================================================
// Notification Functions
// =============================================================================

/**
 * Notifies the parent session when a background task completes, fails, or is cancelled.
 */
export function notifyParentSession(
  task: BackgroundTask,
  ctx: OpencodeClient,
  _directory: string,
  getTasksArray: () => BackgroundTask[],
  note?: string
): void {
  // --- DEDUPLICATION GUARD START ---
  const kind: NotifyKind =
    task.status === "error" ? "error" : task.status === "cancelled" ? "cancelled" : "completed";

  const state = notifyStateMap.get(task.sessionID) ?? {};

  // Already sent this kind → skip entirely
  if (state.sentKind === kind) return;

  // Already sent a higher-priority kind → skip
  if (state.sentKind && NOTIFY_PRIORITY[state.sentKind] >= NOTIFY_PRIORITY[kind]) return;

  // Already scheduled this kind → skip (timer will fire)
  if (state.scheduledKind === kind) return;

  // Higher priority incoming: cancel existing scheduled timer
  if (
    state.timer &&
    state.scheduledKind &&
    NOTIFY_PRIORITY[kind] > NOTIFY_PRIORITY[state.scheduledKind]
  ) {
    clearTimeout(state.timer);
    state.timer = undefined;
    state.scheduledKind = undefined;
  }

  // If something of equal or lower priority is already scheduled, skip
  if (state.scheduledKind && NOTIFY_PRIORITY[state.scheduledKind] >= NOTIFY_PRIORITY[kind]) return;

  state.scheduledKind = kind;
  notifyStateMap.set(task.sessionID, state);
  // --- DEDUPLICATION GUARD END ---

  const duration = formatDuration(
    new Date(task.startedAt),
    task.completedAt ? new Date(task.completedAt) : undefined
  );
  const stoppedManually = task.status === "cancelled" && task.error === "stopped manually";

  // Calculate batch progress
  const batchTasks = getTasksArray().filter((t) => t.batchId === task.batchId);
  const totalTasks = batchTasks.length;
  const completedTasks = batchTasks.filter(
    (t) => t.status === "completed" || t.status === "error" || t.status === "cancelled"
  ).length;
  const runningTasks = batchTasks.filter((t) => t.status === "running").length;

  // Build visible message
  const visibleStatus = stoppedManually
    ? NOTIFICATION_MESSAGES.visibleTaskStopped(task.description, duration)
    : task.status === "completed"
      ? NOTIFICATION_MESSAGES.visibleTaskCompleted(task.description, duration)
      : task.status === "error"
        ? NOTIFICATION_MESSAGES.visibleTaskFailed(task.description, duration)
        : NOTIFICATION_MESSAGES.visibleTaskCancelled(task.description, duration);
  const progressLine = NOTIFICATION_MESSAGES.taskProgressLine(completedTasks, totalTasks);
  const devIndicator =
    process.env.SUPERAGENTS_DEBUG === "1" ? ` ${NOTIFICATION_MESSAGES.devHintIndicator}` : "";
  const noteLine = note?.trim() ? `\n${note.trim()}` : "";
  const visibleMessage = `${visibleStatus}\n${progressLine}${noteLine}${devIndicator}`;

  // Build hidden hint based on batch status
  const taskShortId = shortId(task.sessionID);
  let hiddenHint: string;
  if (task.status === "error") {
    hiddenHint = SYSTEM_HINT_MESSAGES.errorHint(taskShortId, task.error || "Unknown error");
  } else if (stoppedManually) {
    hiddenHint = SYSTEM_HINT_MESSAGES.stoppedHint(taskShortId);
  } else if (runningTasks > 0) {
    hiddenHint = SYSTEM_HINT_MESSAGES.runningTasksHint(taskShortId);
  } else {
    hiddenHint = SYSTEM_HINT_MESSAGES.allTasksDoneHint(totalTasks);
  }

  const timer = setTimeout(async () => {
    // Mark as sent BEFORE the async call to prevent races
    state.sentKind = kind;
    state.timer = undefined;
    state.scheduledKind = undefined;

    try {
      // V2 has no hidden part inside a prompt: session.synthetic is a real
      // message the user sees. Send one steering message containing both the
      // user-facing status and the model hint instead of two turns.
      await ctx.session.prompt({
        sessionID: task.parentSessionID,
        text: `${visibleMessage}\n\n${hiddenHint}`,
        delivery: "steer",
      });
    } catch {
      // Ignore notification errors
    }

    // Clean up state after a delay (allow for resume resets)
    setTimeout(() => {
      notifyStateMap.delete(task.sessionID);
    }, 5000);
  }, 200);

  state.timer = timer;
}

/**
 * Resets the notification deduplication state for a task.
 * Call this when a task re-enters "running" state (e.g., resume).
 */
export function resetNotificationState(taskSessionID: string): void {
  const state = notifyStateMap.get(taskSessionID);
  if (state?.timer) {
    clearTimeout(state.timer);
  }
  notifyStateMap.delete(taskSessionID);
}

/**
 * Formats a duration between two dates as a human-readable string.
 */
function formatDuration(start: Date, end?: Date): string {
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
