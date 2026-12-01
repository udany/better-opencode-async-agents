import { describe, expect, mock, test } from "bun:test";
import type { BackgroundTask } from "../../types";
import { createBackgroundTask } from "../task";

function makeTask(overrides: Partial<BackgroundTask> = {}): BackgroundTask {
  return {
    sessionID: "ses_task1",
    parentSessionID: "ses_parent",
    parentMessageID: "msg_parent",
    parentAgent: "orchestrator",
    description: "old name",
    prompt: "",
    agent: "builder",
    status: "completed",
    startedAt: new Date().toISOString(),
    batchId: "batch_1",
    resumeCount: 1,
    isForked: false,
    kind: "autonomous",
    ...overrides,
  };
}

function makeManager(task: BackgroundTask) {
  const retitleTask = mock(async () => {});
  const sendResumePromptAsync = mock(async () => {});
  const manager = {
    getTask: () => task,
    resolveTaskId: () => task.sessionID,
    resolveTaskIdWithFallback: async () => task.sessionID,
    getTaskWithFallback: async () => task,
    persistTask: async () => {},
    checkSessionExists: async () => true,
    retitleTask,
    sendResumePromptAsync,
    launch: async () => task,
    getTaskSessionIds: () => [task.sessionID],
  };
  return { manager, retitleTask, sendResumePromptAsync };
}

describe("bgagent_task in resume mode", () => {
  test("passes prefix and description through to the rename", async () => {
    const task = makeTask();
    const { manager, retitleTask } = makeManager(task);
    const tool = createBackgroundTask(manager as never);

    const { content } = await tool.execute(
      {
        resume: task.sessionID,
        prompt: "the next piece",
        prefix: "❤️‍🔥🧪",
        description: "SPANDA-9 the next piece",
      },
      {} as never
    );

    expect(retitleTask).toHaveBeenCalledWith(task, {
      prefix: "❤️‍🔥🧪",
      description: "SPANDA-9 the next piece",
    });
    expect(content).not.toContain("ignored in resume mode");
  });

  test("warns only about the agent, which a session cannot change", async () => {
    const task = makeTask();
    const { manager } = makeManager(task);
    const tool = createBackgroundTask(manager as never);

    const { content } = await tool.execute(
      { resume: task.sessionID, prompt: "go on", agent: "someone-else" },
      {} as never
    );

    expect(content).toContain("agent is ignored in resume mode");
    expect(content).not.toContain("description");
  });

  test("a resume that names nothing new does not retitle", async () => {
    const task = makeTask();
    const { manager, retitleTask } = makeManager(task);
    const tool = createBackgroundTask(manager as never);

    await tool.execute({ resume: task.sessionID, prompt: "go on" }, {} as never);

    expect(retitleTask).toHaveBeenCalledTimes(0);
  });
});
