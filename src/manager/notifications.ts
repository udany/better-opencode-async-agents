import { shortId } from "../helpers";
import { trace, traceError, traceTask } from "../trace";
import type { BackgroundTask, OpencodeClient } from "../types";

// =============================================================================
// Notification Deduplication State
// =============================================================================
//
// A notice is owed once per finished turn, not once per task. The earlier rule
// ("never send this kind twice for this session") survived a resume, because the
// state was only cleared by a timer, and it silenced every turn after the first
// one the task ever finished. Turn identity is what a notice is really about:
// the task keeps its session, and each resume starts a new turn.

type NotifyKind = "completed" | "error" | "cancelled";
const NOTIFY_PRIORITY: Record<NotifyKind, number> = {
  completed: 1,
  cancelled: 2,
  error: 3,
};

interface NotifyState {
  /** The turn this state describes: resume count plus the prompt that began it. */
  turn?: string;
  scheduledKind?: NotifyKind;
  sentKind?: NotifyKind;
  parkedTurn?: string;
  timer?: ReturnType<typeof setTimeout>;
  report?: { sentAt: number; message: string };
}

const notifyStateMap = new Map<string, NotifyState>();
const RECENT_REPORT_WINDOW_MS = 30_000;

/**
 * Identifies the turn a task is finishing.
 *
 * `lastPromptMessageID` is the message the turn started from, so it changes on
 * every resume and steer. `resumeCount` covers a turn whose prompt id could not
 * be read, and a task that never resumed keeps the constant "0:-".
 */
function turnKey(task: BackgroundTask): string {
  return `${task.resumeCount}:${task.lastPromptMessageID ?? "-"}`;
}

/** Returns the state for this task's current turn, discarding an older turn's. */
function stateForTurn(task: BackgroundTask): NotifyState {
  const turn = turnKey(task);
  const existing = notifyStateMap.get(task.sessionID) ?? {};
  if (existing.turn === turn) return existing;

  // A new turn starts with a clean notice record; a recent child report is
  // still worth carrying so the notice does not repeat what the parent read.
  if (existing.timer) clearTimeout(existing.timer);
  const fresh: NotifyState = { turn, report: existing.report };
  notifyStateMap.set(task.sessionID, fresh);
  return fresh;
}

/** Tell the parent that an idle task has no confirmed outcome and can be resumed. */
export async function notifyTaskParked(task: BackgroundTask, ctx: OpencodeClient): Promise<void> {
  const state = stateForTurn(task);
  if (state.parkedTurn === state.turn) {
    trace("notify.parked.skip", { reason: "already-sent-for-turn", ...traceTask(task) });
    return;
  }
  state.parkedTurn = state.turn;
  trace("notify.parked.send", { ...traceTask(task), parent: task.parentSessionID.slice(0, 14) });

  try {
    await ctx.session.prompt({
      sessionID: task.parentSessionID,
      text: `Task ${shortId(task.sessionID)} (${task.description}) is idle, but no terminal outcome or final result could be confirmed. It remains resumable; resume or nudge it to continue.`,
      delivery: "steer",
    });
    trace("notify.parked.sent", { ...traceTask(task) });
  } catch (error) {
    // Do not fail task handling when the parent session cannot be notified.
    traceError("notify.parked.error", error, traceTask(task));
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

  const state = stateForTurn(task);

  trace("notify.enter", {
    ...traceTask(task),
    kind,
    turn: state.turn,
    parent: task.parentSessionID.slice(0, 14),
    sentKind: state.sentKind,
    scheduledKind: state.scheduledKind,
    parkedTurn: state.parkedTurn,
    hasTimer: Boolean(state.timer),
  });

  // Already sent this kind for this turn → skip entirely
  if (state.sentKind === kind) {
    trace("notify.skip", { reason: "same-kind-sent", kind, ...traceTask(task) });
    return;
  }

  // Already sent a higher-priority kind for this turn → skip
  if (state.sentKind && NOTIFY_PRIORITY[state.sentKind] >= NOTIFY_PRIORITY[kind]) {
    trace("notify.skip", { reason: "higher-kind-sent", kind, sentKind: state.sentKind });
    return;
  }

  // Already scheduled this kind → skip (timer will fire)
  if (state.scheduledKind === kind) {
    trace("notify.skip", { reason: "same-kind-scheduled", kind });
    return;
  }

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
  if (state.scheduledKind && NOTIFY_PRIORITY[state.scheduledKind] >= NOTIFY_PRIORITY[kind]) {
    trace("notify.skip", { reason: "queued-kind-scheduled", kind, scheduledKind: state.scheduledKind });
    return;
  }

  state.scheduledKind = kind;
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
    trace("notify.timer.fire", { kind, ...traceTask(task), parent: task.parentSessionID.slice(0, 14) });

    try {
      // Send one factual status message to the parent session.
      await ctx.session.prompt({
        sessionID: task.parentSessionID,
        text: notification,
        delivery: "steer",
      });
      trace("notify.sent", { kind, ...traceTask(task) });
    } catch (error) {
      // Ignore notification errors
      traceError("notify.send.error", error, { kind, ...traceTask(task) });
    }
  }, 200);

  state.timer = timer;
  trace("notify.scheduled", { kind, ...traceTask(task) });
}

/** Records a child report so its nearby completion notice adds only new facts. */
export function recordTaskReport(taskSessionID: string, message: string): void {
  const state = notifyStateMap.get(taskSessionID) ?? {};
  state.report = { sentAt: Date.now(), message: message.trim() };
  notifyStateMap.set(taskSessionID, state);
  trace("notify.report.recorded", { task: taskSessionID.slice(0, 14), chars: message.trim().length });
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
  if (preserveReport && state?.report) {
    notifyStateMap.set(taskSessionID, { report: state.report });
  } else {
    notifyStateMap.delete(taskSessionID);
  }
  trace("notify.state.reset", {
    task: taskSessionID.slice(0, 14),
    preserveReport,
    hadState: Boolean(state),
    hadSentKind: state?.sentKind,
    hadParkedTurn: state?.parkedTurn,
  });
}

/** Forgets a task entirely, e.g. when its session was deleted. */
export function forgetTaskNotifications(taskSessionID: string): void {
  const state = notifyStateMap.get(taskSessionID);
  if (state?.timer) clearTimeout(state.timer);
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
