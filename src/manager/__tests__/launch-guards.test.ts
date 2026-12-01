import { describe, expect, test } from "bun:test";
import type { BackgroundTask, OpencodeClient } from "../../types";
import { launchTask, listAvailableAgents, watchPromptStart } from "../task-lifecycle";
import { pollRunningTasks } from "../polling";

// =============================================================================
// Fixtures
// =============================================================================

function makeTask(overrides: Partial<BackgroundTask> = {}): BackgroundTask {
  return {
    sessionID: "ses_child",
    parentSessionID: "ses_parent",
    parentMessageID: "msg_parent",
    parentAgent: "athena",
    description: "probe",
    prompt: "hi",
    agent: "build",
    status: "running",
    startedAt: new Date().toISOString(),
    batchId: "batch_1",
    resumeCount: 0,
    isForked: false,
    kind: "autonomous",
    model: { providerID: "opencode-go", modelID: "deepseek-v4.1-flash" },
    progress: {
      toolCalls: 0,
      toolCallsByName: {},
      lastTools: [],
      lastUpdate: new Date().toISOString(),
      phase: "waiting",
      textCharCount: 0,
      streamFrame: 0,
      brailleFrame: 0,
      waitingFrame: 0,
      toolFrame: 0,
      progressBarFrame: 0,
    },
    ...overrides,
  };
}

// =============================================================================
// listAvailableAgents
// =============================================================================

describe("listAvailableAgents", () => {
  test("reads the V2 agent list envelope", async () => {
    const ctx = {
      agent: { list: async () => ({ data: [{ id: "athena" }, { id: "build" }] }) },
    };
    expect(await listAvailableAgents(ctx as never)).toEqual(["athena", "build"]);
  });

  test("accepts a bare array result", async () => {
    const ctx = { agent: { list: async () => [{ id: "athena" }] } };
    expect(await listAvailableAgents(ctx as never)).toEqual(["athena"]);
  });

  test("returns null when the API is unavailable or fails", async () => {
    expect(await listAvailableAgents({} as never)).toBeNull();
    const throwing = {
      agent: {
        list: async () => {
          throw new Error("not implemented");
        },
      },
    };
    expect(await listAvailableAgents(throwing as never)).toBeNull();
  });

  test("returns null for an empty list so launches are not blocked blindly", async () => {
    const ctx = { agent: { list: async () => ({ data: [] }) } };
    expect(await listAvailableAgents(ctx as never)).toBeNull();
  });
});

// =============================================================================
// launchTask - agent validation
// =============================================================================

describe("launchTask agent validation", () => {
  const baseInput = {
    description: "probe",
    prompt: "hi",
    agent: "build",
    parentSessionID: "ses_parent",
    parentMessageID: "msg_parent",
    parentAgent: "athena",
  };

  test("rejects an agent the project cannot launch, before creating a session", async () => {
    let created = false;
    const ctx = {
      agent: { list: async () => ({ data: [{ id: "athena" }] }) },
      session: {
        create: async () => {
          created = true;
          return { id: "ses_child" };
        },
      },
    };

    await expect(
      launchTask(
        baseInput,
        new Map(),
        ctx as never,
        () => "batch_1",
        () => {},
        () => {},
        () => {},
        () => {},
        async () => {}
      )
    ).rejects.toThrow(/Agent "build" is not available in this project/);

    expect(created).toBe(false);
  });

  test("launches when the agent is available", async () => {
    const ctx = {
      location: { directory: "E:\\repo" },
      agent: { list: async () => ({ data: [{ id: "athena" }] }) },
      session: {
        create: async () => ({ id: "ses_child" }),
        get: async () => ({ model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" } }),
        context: async () => [],
        prompt: async () => ({}),
      },
    };

    const task = await launchTask(
      { ...baseInput, agent: "athena" },
      new Map(),
      ctx as never,
      () => "batch_1",
      () => {},
      () => {},
      () => {},
      () => {},
      async () => {}
    );

    expect(task.sessionID).toBe("ses_child");
    expect(task.agent).toBe("athena");
  });
});

// =============================================================================
// watchPromptStart - silent prompt failure watchdog
// =============================================================================

describe("watchPromptStart", () => {
  test("fails the task when the session stays empty", async () => {
    const task = makeTask();
    const notified: BackgroundTask[] = [];
    const ctx = {
      session: {
        context: async () => [],
      },
    };

    await watchPromptStart(
      task,
      ctx as never,
      { notifyParentSession: (t) => notified.push(t) },
      { timeoutMs: 60, pollMs: 10 }
    );

    expect(task.status).toBe("error");
    expect(task.error).toContain("never received the prompt");
    expect(task.error).toContain('agent "build"');
    expect(notified).toHaveLength(1);
    expect(task.completedAt).toBeTruthy();
  });

  test("does nothing when the first message lands", async () => {
    const task = makeTask({ agent: "athena" });
    const ctx = {
      session: {
        context: async () => [{ type: "user", text: "hi" }],
      },
    };

    await watchPromptStart(
      task,
      ctx as never,
      {
        notifyParentSession: () => {
          throw new Error("should not notify");
        },
      },
      { timeoutMs: 200, pollMs: 10 }
    );

    expect(task.status).toBe("running");
    expect(task.error).toBeUndefined();
  });

  test("fails the task when the session is deleted right after creation", async () => {
    const task = makeTask();
    const ctx = {
      session: {
        context: async () => {
          throw new Error("Session not found: ses_child");
        },
      },
    };

    await watchPromptStart(
      task,
      ctx as never,
      { notifyParentSession: () => {} },
      { timeoutMs: 120, pollMs: 10 }
    );

    expect(task.status).toBe("error");
    expect(task.error).toContain("disappeared immediately");
  });

  test("does not judge when the session cannot be read for another reason", async () => {
    const task = makeTask();
    const ctx = {
      session: {
        context: async () => {
          throw new Error("ECONNRESET");
        },
      },
    };

    await watchPromptStart(
      task,
      ctx as never,
      { notifyParentSession: () => {} },
      { timeoutMs: 120, pollMs: 10 }
    );

    expect(task.status).toBe("running");
  });

  test("leaves a task that completed during the wait alone", async () => {
    const task = makeTask({ agent: "athena" });
    const ctx = {
      session: {
        context: async () => {
          task.status = "completed";
          return [];
        },
      },
    };

    await watchPromptStart(
      task,
      ctx as never,
      { notifyParentSession: () => {} },
      { timeoutMs: 100, pollMs: 10 }
    );

    expect(task.status).toBe("completed");
    expect(task.error).toBeUndefined();
  });
});

describe("child completion", () => {
  test("does not finish when an assistant turn ends with a tool call", async () => {
    const task = makeTask();
    const tasks = new Map([[task.sessionID, task]]);
    const toolCallTurn = [
      { type: "user", text: "inspect the repository" },
      {
        type: "assistant",
        time: { created: 1, completed: 2 },
        content: [{ type: "tool", name: "todowrite", state: { status: "completed" } }],
      },
    ];

    await pollRunningTasks(
      {} as never,
      tasks,
      async () => {},
      () => {},
      () => {},
      () => {},
      () => [task],
      async () => toolCallTurn as never
    );

    expect(task.status).toBe("running");
    expect(task.completedAt).toBeUndefined();
  });

  test("finishes when the fake child records a successful idle outcome", async () => {
    const task = makeTask({ lastPromptMessageID: "prompt_1" });
    const tasks = new Map([[task.sessionID, task]]);

    await pollRunningTasks(
      {} as never,
      tasks,
      async () => {},
      () => {},
      () => {},
      () => {},
      () => [task],
      async () =>
        [
          { type: "user", id: "prompt_1", text: "do the work" },
          { type: "assistant", content: [{ type: "text", text: "finished" }] },
          { type: "idle", outcome: "succeeded" },
        ] as never
    );

    expect(task.status).toBe("completed");
  });
});
