import { describe, expect, test } from "bun:test";
import type { BackgroundTask, OpencodeClient } from "../../types";
import { launchTask, listAvailableAgents, watchPromptStart } from "../task-lifecycle";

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
  test("reads the SDK result envelope", async () => {
    const client = {
      app: { agents: async () => ({ data: [{ name: "athena" }, { name: "build" }] }) },
    };
    expect(await listAvailableAgents(client as never)).toEqual(["athena", "build"]);
  });

  test("accepts a bare array result", async () => {
    const client = { app: { agents: async () => [{ name: "athena" }] } };
    expect(await listAvailableAgents(client as never)).toEqual(["athena"]);
  });

  test("returns null when the API is unavailable or fails", async () => {
    expect(await listAvailableAgents({} as never)).toBeNull();
    const throwing = {
      app: {
        agents: async () => {
          throw new Error("not implemented");
        },
      },
    };
    expect(await listAvailableAgents(throwing as never)).toBeNull();
  });

  test("returns null for an empty list so launches are not blocked blindly", async () => {
    const client = { app: { agents: async () => ({ data: [] }) } };
    expect(await listAvailableAgents(client as never)).toBeNull();
  });
});

// =============================================================================
// launchTask — agent validation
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
    const client = {
      app: { agents: async () => ({ data: [{ name: "athena" }] }) },
      session: {
        create: async () => {
          created = true;
          return { data: { id: "ses_child" } };
        },
      },
    };

    await expect(
      launchTask(
        baseInput,
        new Map(),
        client as never,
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
    const client = {
      app: { agents: async () => ({ data: [{ name: "athena" }] }) },
      session: {
        create: async () => ({ data: { id: "ses_child" } }),
        get: async () => ({
          data: { model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" } },
        }),
        status: async () => ({ data: {} }),
        messages: async () => ({ data: [] }),
        promptAsync: async () => ({}),
      },
      config: { get: async () => ({ data: { agent: {} } }) },
    };

    const task = await launchTask(
      { ...baseInput, agent: "athena" },
      new Map(),
      client as never,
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
// watchPromptStart — silent prompt failure watchdog
// =============================================================================

describe("watchPromptStart", () => {
  test("fails the task when the session stays empty", async () => {
    const task = makeTask();
    const notified: BackgroundTask[] = [];
    const client = {
      session: {
        messages: async () => ({ data: [] }),
        status: async () => ({ data: {} }),
      },
    };

    await watchPromptStart(
      task,
      client as never,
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
    const client = {
      session: {
        messages: async () => ({ data: [{ info: { role: "user" }, parts: [] }] }),
        status: async () => ({ data: {} }),
      },
    };

    await watchPromptStart(
      task,
      client as never,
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

  test("does nothing while the session is busy, even with no message yet", async () => {
    const task = makeTask({ agent: "athena" });
    const client = {
      session: {
        messages: async () => ({ data: [] }),
        status: async () => ({ data: { ses_child: { type: "busy" } } }),
      },
    };

    await watchPromptStart(
      task,
      client as never,
      { notifyParentSession: () => {} },
      { timeoutMs: 120, pollMs: 10 }
    );

    expect(task.status).toBe("running");
  });

  test("fails the task when the session is deleted right after creation", async () => {
    const task = makeTask();
    const client = {
      session: {
        messages: async () => {
          throw new Error("Error fetching messages: Session not found: ses_child");
        },
        status: async () => ({ data: {} }),
      },
    };

    await watchPromptStart(
      task,
      client as never,
      { notifyParentSession: () => {} },
      { timeoutMs: 120, pollMs: 10 }
    );

    expect(task.status).toBe("error");
    expect(task.error).toContain("disappeared immediately");
  });

  test("does not judge when the session cannot be read for another reason", async () => {
    const task = makeTask();
    const client = {
      session: {
        messages: async () => {
          throw new Error("ECONNRESET");
        },
        status: async () => ({ data: {} }),
      },
    };

    await watchPromptStart(
      task,
      client as never,
      { notifyParentSession: () => {} },
      { timeoutMs: 120, pollMs: 10 }
    );

    expect(task.status).toBe("running");
  });

  test("leaves a task that completed during the wait alone", async () => {
    const task = makeTask({ agent: "athena" });
    const client = {
      session: {
        messages: async () => {
          task.status = "completed";
          return { data: [] };
        },
        status: async () => ({ data: {} }),
      },
    };

    await watchPromptStart(
      task,
      client as never,
      { notifyParentSession: () => {} },
      { timeoutMs: 100, pollMs: 10 }
    );

    expect(task.status).toBe("completed");
    expect(task.error).toBeUndefined();
  });
});
