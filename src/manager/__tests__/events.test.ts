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
  { type: "user", text: "do the work" },
  {
    type: "assistant",
    content: [{ type: "text", text: "done" }],
    time: { created: 1, completed: 2 },
  },
  { type: "idle", outcome: "succeeded" },
];

const abortedMessages = [
  { type: "user", text: "do the work" },
  {
    type: "assistant",
    content: [{ type: "text", text: "partial work" }],
    time: { created: 1, completed: 2 },
  },
  { type: "idle", outcome: "interrupted" },
];

const failedMessages = [
  { type: "user", text: "do the work" },
  { type: "idle", outcome: "failed", error: { message: "provider error" } },
];

describe("handleEvent", () => {
  test("does not wipe tasks when the user presses ESC in the TUI", async () => {
    const task = makeTask();
    const { calls, callbacks } = makeCallbacks(task);

    await handleEvent(
      { type: "tui.command.execute", data: { command: "session.interrupt" } },
      callbacks
    );

    expect(calls.cleared).toBe(0);
    expect(task.status).toBe("running");
  });

  test("does not wipe tasks when the user switches conversations", async () => {
    const task = makeTask();
    const { calls, callbacks } = makeCallbacks(task);

    await handleEvent(
      { type: "tui.command.execute", data: { command: "session.switch" } },
      callbacks
    );

    expect(calls.cleared).toBe(0);
    expect(task.status).toBe("running");
  });

  test("records the error when the run failed", async () => {
    const task = makeTask();
    const { calls, callbacks } = makeCallbacks(task);

    await handleEvent(
      { type: "session.idle", data: { sessionID: task.sessionID } },
      {
        ...callbacks,
        getTaskMessages: async () => failedMessages,
      }
    );

    expect(task.status).toBe("error");
    expect(task.error).toBe("provider error");
    expect(calls.events).toEqual(["task.error"]);
    expect(calls.notified).toEqual([task]);
  });

  test("marks an interrupted task cancelled on idle instead of completed", async () => {
    const task = makeTask();
    const { calls, callbacks } = makeCallbacks(task);

    await handleEvent(
      { type: "session.idle", data: { sessionID: task.sessionID } },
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
      { type: "session.idle", data: { sessionID: task.sessionID } },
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
