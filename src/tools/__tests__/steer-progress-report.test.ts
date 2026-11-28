import { describe, expect, mock, test } from "bun:test";
import { shortId } from "../../helpers";
import { BackgroundManager } from "../../manager";
import type { BackgroundTask, SessionPermission } from "../../types";
import { createBackgroundProgress } from "../progress";
import { createBackgroundReport } from "../report";
import { createBackgroundSteer } from "../steer";

const createMockTask = (overrides: Partial<BackgroundTask> = {}): BackgroundTask => ({
  sessionID: "ses_test123",
  parentSessionID: "ses_parent",
  parentMessageID: "msg_parent",
  parentAgent: "test-agent",
  description: "Test task",
  prompt: "Test prompt",
  agent: "explore",
  status: "running",
  startedAt: new Date().toISOString(),
  batchId: "batch_123",
  resumeCount: 0,
  isForked: false,
  kind: "autonomous",
  ...overrides,
});

describe("bgagent_steer", () => {
  const makeManager = (task?: BackgroundTask) => ({
    resolveTaskIdWithFallback: mock(() => Promise.resolve(task?.sessionID ?? null)),
    getTaskWithFallback: mock(() => Promise.resolve(task)),
    steerTask: mock(() => Promise.resolve()),
  });

  test("creates a tool with correct description", () => {
    const tool = createBackgroundSteer(makeManager());
    expect(tool.description).toContain("steering");
  });

  test("returns error when task not found", async () => {
    const tool = createBackgroundSteer(makeManager());
    const { content: result } = await tool.execute({ task_id: "nope", message: "hi" }, {} as any);
    expect(result).toContain("Task not found");
  });

  test("sends to a finished task instead of refusing", async () => {
    // The session outlives the turn: "completed" describes how the last turn
    // ended, so a message to a finished agent starts a new turn.
    const task = createMockTask({ status: "completed" });
    const manager = makeManager(task);
    const tool = createBackgroundSteer(manager);
    const { content: result } = await tool.execute(
      { task_id: task.sessionID, message: "one more thing" },
      {} as any
    );
    expect(result).toContain("Steering message sent");
    expect(manager.steerTask).toHaveBeenCalledWith(task, "one more thing", undefined);
  });

  test("steers a running task", async () => {
    const task = createMockTask({ status: "running" });
    const manager = makeManager(task);
    const tool = createBackgroundSteer(manager);
    const { content: result } = await tool.execute(
      { task_id: task.sessionID, message: "give status report" },
      {} as any
    );
    expect(result).toContain("Steering message sent");
    expect(manager.steerTask).toHaveBeenCalledWith(task, "give status report", undefined);
  });

  test("switches the model when model is provided", async () => {
    const task = createMockTask({ status: "running", model: { providerID: "a", modelID: "b" } });
    const manager = makeManager(task);
    const tool = createBackgroundSteer(manager);
    const { content: result } = await tool.execute(
      { task_id: task.sessionID, message: "continue", model: "opencode-go/deepseek-v4.1-flash" },
      {} as any
    );
    expect(result).toContain("Steering message sent");
    expect(manager.steerTask).toHaveBeenCalledWith(task, "continue", {
      providerID: "opencode-go",
      modelID: "deepseek-v4.1-flash",
    });
  });

  test("rejects an invalid model override", async () => {
    const task = createMockTask({ status: "running" });
    const manager = makeManager(task);
    const tool = createBackgroundSteer(manager);
    const { content: result } = await tool.execute(
      { task_id: task.sessionID, message: "continue", model: "no-slash" },
      {} as any
    );
    expect(result).toContain("Invalid model override");
    expect(manager.steerTask).not.toHaveBeenCalled();
  });

  test("attaches child sessionId to tool part metadata for UI navigation", async () => {
    const task = createMockTask({ status: "running" });
    const manager = makeManager(task);
    const tool = createBackgroundSteer(manager);
    const metadataMock = mock(() => {});
    const { content: result, metadata } = await tool.execute(
      { task_id: task.sessionID, message: "give status report" },
      { metadata: metadataMock } as any
    );
    expect(result).toContain("Steering message sent");
    expect(metadata).toEqual({
      title: `steer: ${task.description}`,
      sessionId: task.sessionID,
      parentSessionId: task.parentSessionID,
    });
  });
});

describe("bgagent_progress", () => {
  const taskWithProgress = createMockTask({
    status: "running",
    progress: {
      toolCalls: 3,
      toolCallsByName: { bash: 2, read: 1 },
      lastTools: ["grep", "read"],
      lastUpdate: new Date().toISOString(),
      phase: "tool",
      textCharCount: 42,
      streamFrame: 0,
      brailleFrame: 0,
      progressBarFrame: 0,
      waitingFrame: 0,
      toolFrame: 0,
    },
  });

  const makeManager = (task?: BackgroundTask, permissions: SessionPermission[] | null = []) => ({
    resolveTaskIdWithFallback: mock(() => Promise.resolve(task?.sessionID ?? null)),
    getTaskWithFallback: mock(() => Promise.resolve(task)),
    getTaskMessages: mock(() =>
      Promise.resolve([
        { type: "assistant", content: [{ type: "text", text: "latest output here" }] },
      ])
    ),
    getTaskPermissions: mock(() => Promise.resolve(permissions)),
  });

  test("creates a tool with correct description", () => {
    const tool = createBackgroundProgress(makeManager());
    expect(tool.description).toContain("progress");
  });

  test("returns error when task not found", async () => {
    const tool = createBackgroundProgress(makeManager());
    const { content: result } = await tool.execute({ task_id: "nope" }, {} as any);
    expect(result).toContain("Task not found");
  });

  test("returns compact metadata and tail", async () => {
    const tool = createBackgroundProgress(makeManager(taskWithProgress));
    const { content: result } = await tool.execute({ task_id: taskWithProgress.sessionID }, {} as any);
    expect(result).toContain("Status: running");
    expect(result).toContain("Phase: tool");
    expect(result).toContain("Tool calls: 3");
    expect(result).toContain("Last tools: grep > read");
    expect(result).toContain("Latest text:");
    expect(result).toContain("latest output here");
  });

  test("tail=0 omits latest text", async () => {
    const tool = createBackgroundProgress(makeManager(taskWithProgress));
    const { content: result } = await tool.execute({ task_id: taskWithProgress.sessionID, tail: 0 }, {} as any);
    expect(result).toContain("Tool calls: 3");
    expect(result).not.toContain("Latest text:");
  });

  test("shows the child's tool permissions", async () => {
    const permissions: SessionPermission[] = [
      { permission: "bgagent_task", action: "deny" },
      { permission: "bgagent_cancel", action: "deny" },
    ];
    const tool = createBackgroundProgress(makeManager(taskWithProgress, permissions));
    const { content: result } = await tool.execute(
      { task_id: taskWithProgress.sessionID, tail: 0 },
      {} as any
    );
    expect(result).toContain("Bgagent tools:");
    expect(result).toContain("bgagent_report"); // not denied => enabled
    expect(result).toContain("Blocked tools: bgagent_cancel, bgagent_task");
  });
});

describe("bgagent_report", () => {
  test("loads a moved child by session ID and forwards its report to the parent", async () => {
    const task = createMockTask({
      agent: "researcher",
      description: "Investigate the report path",
    });
    const prompt = mock(() => Promise.resolve());
    const lookup = mock(() => Promise.resolve(task));
    const manager = Object.assign(Object.create(BackgroundManager.prototype), {
      tasks: new Map(),
      getTaskWithFallback: lookup,
      ctx: { session: { prompt } },
    }) as BackgroundManager;
    const originalMessage = "Done.\nStill need Y; preserve punctuation: [] {} | V";

    const reportTool = createBackgroundReport(manager);
    const result = await reportTool.execute(
      { message: originalMessage },
      { sessionID: task.sessionID } as any
    );

    expect(result.content).toContain("Report sent to parent");
    expect(prompt).toHaveBeenCalledWith({
      sessionID: task.parentSessionID,
      text: `[Background agent report | task: ${shortId(task.sessionID)} | agent: ${task.agent} | description: ${task.description}]\n${originalMessage}`,
      delivery: "steer",
    });
    expect(lookup).toHaveBeenCalledWith(task.sessionID);
  });

  test("creates a tool with correct description", () => {
    const tool = createBackgroundReport({
      reportToParent: mock(() => Promise.resolve("ok")),
    });
    expect(tool.description).toContain("parent");
  });

  test("sends report and returns parent id", async () => {
    const report = mock(() => Promise.resolve("Report sent to parent\nParent: `ses_parent`"));
    const tool = createBackgroundReport({ reportToParent: report });
    const { content: result } = await tool.execute({ message: "done X, still need Y" }, {
      sessionID: "ses_child",
    } as any);
    expect(report).toHaveBeenCalledWith("ses_child", "done X, still need Y");
    expect(result).toContain("Report sent to parent");
  });

  test("surfaces reportNoParent from manager", async () => {
    const report = mock(() =>
      Promise.resolve(
        "This session is not a background task with a parent. bgagent_report is only available to child/background agents."
      )
    );
    const tool = createBackgroundReport({ reportToParent: report });
    const { content: result } = await tool.execute({ message: "hi" }, { sessionID: "ses_child" } as any);
    expect(result).toContain("not a background task with a parent");
  });
});
