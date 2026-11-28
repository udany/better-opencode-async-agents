// =============================================================================
// Trace
// =============================================================================
//
// A JSONL trace of the task lifecycle, written to disk when `BGAGENT_TRACE`
// names a file. It exists because the plugin had no way to answer "why did this
// task never notify its parent?": completion is decided by an event, a poll and
// a dedupe guard that all live in process memory, so a missed notice left no
// evidence anywhere. A trace answers it after the fact, survives a restart, and
// can be read while the process that wrote it is still running.
//
// Disabled unless the variable is set, so a normal run pays one env lookup.
//
// Why this buffers and rewrites instead of appending: the plugin host does not
// expose `node:fs` — `appendFileSync` and `writeFileSync` are undefined there,
// so a synchronous append fails invisibly and the trace looks disabled. The one
// writer that works in that host is `Bun.write`, which replaces a file whole.

const TRACE_FILE = process.env.BGAGENT_TRACE?.trim();

/** Cap: a trace that grows without bound becomes a problem of its own. */
const MAX_CHARS = 4_000_000;

let sequence = 0;
let buffered = "";
let flushing = false;
let failureReported = false;

export function traceEnabled(): boolean {
  return Boolean(TRACE_FILE);
}

function reportFailure(error: unknown): void {
  if (failureReported) return;
  failureReported = true;
  // console.log, not console.warn: the host drops warn, so a failure reported
  // there is invisible exactly when it matters.
  console.log(
    `[bgagent trace] cannot write ${TRACE_FILE}: ${error instanceof Error ? error.message : String(error)}`
  );
}

async function flush(): Promise<void> {
  if (flushing || !TRACE_FILE) return;
  flushing = true;
  try {
    if (buffered.length > MAX_CHARS) {
      // Keep the newest half; the beginning of a long trace is the least useful
      // part once the file has wrapped.
      buffered = buffered.slice(buffered.length - Math.floor(MAX_CHARS / 2));
    }
    await Bun.write(TRACE_FILE, buffered);
  } catch (error) {
    reportFailure(error);
  } finally {
    flushing = false;
  }
}

/**
 * Appends one line to the trace.
 *
 * Never throws: a trace that can break the task it observes is worse than no
 * trace.
 */
export function trace(event: string, data?: Record<string, unknown>): void {
  if (!TRACE_FILE) return;
  const line = JSON.stringify({
    t: new Date().toISOString(),
    seq: ++sequence,
    pid: process.pid,
    ev: event,
    ...data,
  });
  buffered += `${line}\n`;
  void flush();
}

/** Records an error on an observed path without changing its behaviour. */
export function traceError(event: string, error: unknown, data?: Record<string, unknown>): void {
  if (!TRACE_FILE) return;
  const message = error instanceof Error ? error.message : String(error);
  const name = error instanceof Error ? error.name : undefined;
  trace(event, { ...data, error: message, errorName: name });
}

/** Summarises a task for a trace line without dumping its prompt or result. */
export function traceTask(task: {
  sessionID: string;
  status: string;
  resumeCount?: number;
  kind?: string;
  lastPromptMessageID?: string;
}): Record<string, unknown> {
  return {
    task: task.sessionID.slice(0, 14),
    status: task.status,
    resumeCount: task.resumeCount ?? 0,
    taskKind: task.kind ?? "autonomous",
    promptId: task.lastPromptMessageID,
  };
}
