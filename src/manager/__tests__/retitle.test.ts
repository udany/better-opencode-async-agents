import { describe, expect, test } from "bun:test";
import type { BackgroundTask } from "../../types";
import { BackgroundManager } from "../index";

function makeTask(overrides: Partial<BackgroundTask> = {}): BackgroundTask {
  return {
    sessionID: "ses_retitle1",
    parentSessionID: "ses_parent",
    parentMessageID: "msg_parent",
    parentAgent: "orchestrator",
    description: "old name",
    prompt: "",
    agent: "builder",
    status: "completed",
    startedAt: new Date().toISOString(),
    batchId: "batch_1",
    resumeCount: 3,
    isForked: false,
    kind: "autonomous",
    ...overrides,
  };
}

function makeManager(task: BackgroundTask, currentTitle: string | null) {
  const updates: Array<{ sessionID: string; title: string }> = [];
  const persisted: BackgroundTask[] = [];
  const manager = Object.assign(Object.create(BackgroundManager.prototype), {
    tasks: new Map([[task.sessionID, task]]),
    ctx: {
      session: {
        get: async () => {
          if (currentTitle === null) throw new Error("session gone");
          return { title: currentTitle };
        },
        update: async (input: { sessionID: string; title: string }) => {
          updates.push(input);
        },
      },
    },
    persistTask: async (t: BackgroundTask) => {
      persisted.push(t);
    },
  }) as BackgroundManager;
  return { manager, updates, persisted };
}

describe("retitling a resumed task", () => {
  test("a new description keeps the prefix the session already carries", async () => {
    const task = makeTask({ description: "old name" });
    const { manager, updates } = makeManager(task, "❤️‍🔥🧪 old name");

    await manager.retitleTask(task, { description: "the next piece" });

    expect(updates).toEqual([{ sessionID: task.sessionID, title: "❤️‍🔥🧪 the next piece" }]);
    expect(task.description).toBe("the next piece");
  });

  test("a new prefix keeps the description", async () => {
    const task = makeTask({ description: "old name" });
    const { manager, updates } = makeManager(task, "❤️‍🔥🧪 old name");

    await manager.retitleTask(task, { prefix: "🎤" });

    expect(updates).toEqual([{ sessionID: task.sessionID, title: "🎤old name" }]);
    expect(task.description).toBe("old name");
  });

  test("both replace both", async () => {
    const task = makeTask({ description: "old name" });
    const { manager, updates } = makeManager(task, "❤️‍🔥🧪 old name");

    await manager.retitleTask(task, { prefix: "🎤🌜", description: "SPANDA-9 new work" });

    expect(updates).toEqual([{ sessionID: task.sessionID, title: "🎤🌜SPANDA-9 new work" }]);
    expect(task.description).toBe("SPANDA-9 new work");
  });

  test("nothing changes when the title would stay the same", async () => {
    const task = makeTask({ description: "old name" });
    const { manager, updates, persisted } = makeManager(task, "❤️‍🔥🧪 old name");

    await manager.retitleTask(task, { description: "old name" });

    expect(updates).toEqual([]);
    expect(persisted).toEqual([]);
  });

  test("an unreadable session still takes the caller's values", async () => {
    const task = makeTask({ description: "old name" });
    const { manager, updates } = makeManager(task, null);

    await manager.retitleTask(task, { description: "renamed anyway" });

    expect(updates).toEqual([{ sessionID: task.sessionID, title: "renamed anyway" }]);
    expect(task.description).toBe("renamed anyway");
  });
});
