import { shortId } from "../helpers";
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
  parkedNoticeSent?: boolean;
  timer?: ReturnType<typeof setTimeout>;
  cleanupTimer?: ReturnType<typeof setTimeout>;
  report?: { sentAt: number; message: string };
}

const notifyStateMap = new Map<string, NotifyState>();
const RECENT_REPORT_WINDOW_MS = 30_000;

/** Tell the parent that an idle task has no confirmed outcome and can be resumed. */
export async function notifyTaskParked(task: BackgroundTask, ctx: OpencodeClient): Promise<void> {
  const state = notifyStateMap.get(task.sessionID) ?? {};
  if (state.parkedNoticeSent) return;
  state.parkedNoticeSent = true;
  notifyStateMap.set(task.sessionID, state);

  try {
    await ctx.session.prompt({
      sessionID: task.parentSessionID,
      text: `Task ${shortId(task.sessionID)} (${task.description}) is idle, but no terminal outcome or final result could be confirmed. It remains resumable; resume or nudge it to continue.`,
      delivery: "steer",
    });
  } catch {
    // Do not fail task handling when the parent session cannot be notified.
  }
}

// =============================================================================
// Notification Functions
// =============================================================================

/**
 * Notifies the parent session when a background task completes, fails, or is cancelled.
 */
export function notifyParentSession(
  task: BackgroundTask,
  ctx: OpencodeClient,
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

  const recentReport =
    state.report && Date.now() - state.report.sentAt <= RECENT_REPORT_WINDOW_MS
      ? state.report
      : undefined;
  const finalMessage = (note?.trim() || task.result?.trim() || "").trim();
  const lines: string[] = [];
  if (!recentReport) {
    lines.push(`Task ID: ${shortId(task.sessionID)}`);
    lines.push(`Description: ${task.description}`);
  }
  lines.push(`Status: ${stoppedManually ? "cancelled (stopped manually)" : task.status}`);
  lines.push(`Duration: ${duration}`);
  lines.push(`Tool calls: ${task.progress?.toolCalls ?? "unknown"}`);
  if (task.error && !stoppedManually) lines.push(`Error: ${task.error}`);
  if (finalMessage && finalMessage !== recentReport?.message.trim()) {
    lines.push(`Final message: ${finalMessage}`);
  }
  const notification = lines.join("\n");

  const timer = setTimeout(async () => {
    // Mark as sent BEFORE the async call to prevent races
    state.sentKind = kind;
    state.timer = undefined;
    state.scheduledKind = undefined;

    try {
      // Send one factual status message to the parent session.
      await ctx.session.prompt({
        sessionID: task.parentSessionID,
        text: notification,
        delivery: "steer",
      });
    } catch {
      // Ignore notification errors
    }

    // Clean up state after a delay (allow for resume resets)
    state.cleanupTimer = setTimeout(() => {
      notifyStateMap.delete(task.sessionID);
    }, 5000);
  }, 200);

  state.timer = timer;
}

/** Records a child report so its nearby completion notice adds only new facts. */
export function recordTaskReport(taskSessionID: string, message: string): void {
  const state = notifyStateMap.get(taskSessionID) ?? {};
  state.report = { sentAt: Date.now(), message: message.trim() };
  notifyStateMap.set(taskSessionID, state);
}

/**
 * Resets the notification deduplication state for a task.
 * Call this when a task re-enters "running" state (e.g., resume).
 */
export function resetNotificationState(taskSessionID: string, preserveReport = false): void {
  const state = notifyStateMap.get(taskSessionID);
  if (state?.timer) {
    clearTimeout(state.timer);
  }
  if (state?.cleanupTimer) {
    clearTimeout(state.cleanupTimer);
  }
  if (preserveReport && state?.report) {
    notifyStateMap.set(taskSessionID, { report: state.report });
  } else {
    notifyStateMap.delete(taskSessionID);
  }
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
