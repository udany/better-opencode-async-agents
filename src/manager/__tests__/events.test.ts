import { describe, expect, mock, test } from "bun:test";
import type { BackgroundTask } from "../../types";
import { handleEvent } from "../events";

function makeTask(overrides: Partial<BackgroundTask> = {}): BackgroundTask {
  return {
    sessionID: "ses_child",
    parentSessionID: "ses_parent",
    parentMessageID: "msg_parent",
    parentAgent: "orchestrator",
    description: "hung agent",
    prompt: "do the work",
    agent: "build",
    status: "running",
    startedAt: new Date().toISOString(),
    batchId: "batch_1",
    resumeCount: 0,
    isForked: false,
    kind: "autonomous",
    ...overrides,
  };
}

function makeCallbacks(task: BackgroundTask) {
  const calls = {
    cleared: 0,
    notified: [] as BackgroundTask[],
    persisted: [] as BackgroundTask[],
    events: [] as string[],
  };
  return {
    calls,
    callbacks: {
      clearAllTasks: () => {
        calls.cleared++;
      },
      getTasksArray: () => [task],
      notifyParentSession: (t: BackgroundTask) => {
        calls.notified.push(t);
      },
      persistTask: (t: BackgroundTask) => {
        calls.persisted.push(t);
      },
      emitTaskEvent: (eventType: string) => {
        calls.events.push(eventType);
      },
    },
  };
}

const normalMessages = [
  { info: { role: "user" }, parts: [{ type: "text", text: "do the work" }] },
  {
    info: { role: "assistant", time: { created: 1, completed: 2 } },
    parts: [{ type: "text", text: "done" }],
  },
];

const abortedMessages = [
  { info: { role: "user" }, parts: [{ type: "text", text: "do the work" }] },
  {
    info: {
      role: "assistant",
      error: { name: "MessageAbortedError" },
      time: { created: 1, completed: 2 },
    },
    parts: [{ type: "text", text: "partial work" }],
  },
];

describe("handleEvent", () => {
  test("does not wipe tasks when the user presses ESC in the TUI", async () => {
    const task = makeTask();
    const { calls, callbacks } = makeCallbacks(task);

    await handleEvent(
      { type: "tui.command.execute", properties: { command: "session.interrupt" } },
      callbacks
    );

    expect(calls.cleared).toBe(0);
    expect(task.status).toBe("running");
  });

  test("does not wipe tasks when the user switches conversations", async () => {
    const task = makeTask();
    const { calls, callbacks } = makeCallbacks(task);

    await handleEvent(
      { type: "tui.command.execute", properties: { command: "session.switch" } },
      callbacks
    );

    expect(calls.cleared).toBe(0);
    expect(task.status).toBe("running");
  });

  test("marks a manually aborted task cancelled from session.error", async () => {
    const task = makeTask();
    const { calls, callbacks } = makeCallbacks(task);

    await handleEvent(
      {
        type: "session.error",
        properties: { sessionID: task.sessionID, error: { name: "MessageAbortedError" } },
      },
      callbacks
    );

    expect(task.status).toBe("cancelled");
    expect(task.error).toBe("stopped manually");
    expect(calls.events).toEqual(["task.cancelled"]);
    expect(calls.notified).toEqual([task]);
    expect(calls.persisted).toEqual([task]);
  });

  test("marks an aborted task cancelled on idle instead of completed", async () => {
    const task = makeTask();
    const { calls, callbacks } = makeCallbacks(task);

    await handleEvent(
      { type: "session.idle", properties: { sessionID: task.sessionID } },
      {
        ...callbacks,
        getTaskMessages: async () => abortedMessages,
      }
    );

    expect(task.status).toBe("cancelled");
    expect(task.error).toBe("stopped manually");
    expect(calls.events).toEqual(["task.cancelled"]);
    expect(calls.notified).toEqual([task]);
  });

  test("completes a task that went idle after a normal answer", async () => {
    const task = makeTask();
    const { calls, callbacks } = makeCallbacks(task);

    await handleEvent(
      { type: "session.idle", properties: { sessionID: task.sessionID } },
      {
        ...callbacks,
        getTaskMessages: async () => normalMessages,
      }
    );

    expect(task.status).toBe("completed");
    expect(task.result).toBe("done");
    expect(calls.events).toEqual(["task.completed"]);
    expect(calls.notified).toEqual([task]);
  });
});
