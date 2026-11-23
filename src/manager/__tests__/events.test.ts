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
    parked: [] as BackgroundTask[],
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
      notifyParkedParentSession: (t: BackgroundTask) => {
        calls.parked.push(t);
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
  { id: "prompt_1", type: "user", text: "do the work" },
  {
    type: "assistant",
    content: [{ type: "text", text: "done" }],
    time: { created: 1, completed: 2 },
  },
  { id: "idle_1", type: "idle", outcome: "succeeded" },
];

const abortedMessages = [
  { id: "prompt_1", type: "user", text: "do the work" },
  {
    type: "assistant",
    content: [{ type: "text", text: "partial work" }],
    time: { created: 1, completed: 2 },
  },
  { id: "idle_1", type: "idle", outcome: "interrupted" },
];

const failedMessages = [
  { id: "prompt_1", type: "user", text: "do the work" },
  { id: "idle_1", type: "idle", outcome: "failed", error: { message: "provider error" } },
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
    const task = makeTask({ lastPromptMessageID: "prompt_1" });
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
    const task = makeTask({ lastPromptMessageID: "prompt_1" });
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
    const task = makeTask({ lastPromptMessageID: "prompt_1" });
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

  test("surfaces idle without an outcome while keeping the task resumable", async () => {
    const task = makeTask({ lastPromptMessageID: "prompt_1" });
    const { calls, callbacks } = makeCallbacks(task);

    await handleEvent(
      { type: "session.idle", data: { sessionID: task.sessionID } },
      {
        ...callbacks,
        getTaskMessages: async () => [
          { id: "prompt_1", type: "user", text: "do the work" },
          { id: "assistant_1", type: "assistant", content: [{ type: "text", text: "partial" }] },
        ],
      }
    );

    expect(task.status).toBe("running");
    expect(calls.parked).toEqual([task]);
    expect(calls.notified).toHaveLength(0);
    expect(calls.events).toHaveLength(0);
  });

  test("notifies exactly once when the same completion event is delivered twice", async () => {
    const task = makeTask({ lastPromptMessageID: "prompt_1" });
    const { calls, callbacks } = makeCallbacks(task);

    await handleEvent(
      { type: "session.idle", data: { sessionID: task.sessionID } },
      {
        ...callbacks,
        getTaskMessages: async () => normalMessages,
      }
    );
    await handleEvent(
      { type: "session.idle", data: { sessionID: task.sessionID } },
      {
        ...callbacks,
        getTaskMessages: async () => normalMessages,
      }
    );

    expect(task.status).toBe("completed");
    expect(calls.notified).toHaveLength(1);
  });

  test.each(["running", "resumed"] as const)(
    "notifies a %s task from the terminal event without a report or history read",
    async (status) => {
      const task = makeTask({
        status,
        resumeCount: status === "resumed" ? 1 : 0,
        lastPromptMessageID: "prompt_latest",
      });
      const { calls, callbacks } = makeCallbacks(task);

      await handleEvent(
        {
          type: "session.execution.succeeded",
          data: { sessionID: task.sessionID },
        },
        callbacks
      );

      expect(task.status).toBe("completed");
      expect(calls.notified).toEqual([task]);
    }
  );
});
