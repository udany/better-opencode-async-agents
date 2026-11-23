import { afterEach, describe, expect, test } from "bun:test";
import type { BackgroundTask } from "../../types";
import { notifyParentSession, notifyTaskParked, resetNotificationState } from "../notifications";
import { BackgroundManager } from "../index";
import { shortId } from "../../helpers";

function makeTask(overrides: Partial<BackgroundTask> = {}): BackgroundTask {
  return {
    sessionID: "ses_notify123456",
    parentSessionID: "ses_parent",
    parentMessageID: "msg_parent",
    parentAgent: "orchestrator",
    description: "Check the notification",
    prompt: "Do the check",
    agent: "build",
    status: "completed",
    startedAt: new Date(Date.now() - 2500).toISOString(),
    completedAt: new Date().toISOString(),
    batchId: "batch_1",
    resumeCount: 0,
    isForked: false,
    kind: "autonomous",
    progress: {
      toolCalls: 4,
      toolCallsByName: { read: 2, test: 2 },
      lastTools: ["read", "test"],
      lastUpdate: new Date().toISOString(),
      phase: "tool",
      textCharCount: 30,
      streamFrame: 0,
      brailleFrame: 0,
      progressBarFrame: 0,
      waitingFrame: 0,
      toolFrame: 0,
    },
    ...overrides,
  };
}

const waitForNotification = () => new Promise((resolve) => setTimeout(resolve, 250));

afterEach(() => {
  for (const id of ["ses_notify123456", "ses_report123456", "ses_parked123456"]) {
    resetNotificationState(id);
  }
});

describe("task notifications", () => {
  test("notifies once when a task is idle without an outcome, then permits completion", async () => {
    const task = makeTask({
      sessionID: "ses_parked123456",
      status: "completed",
    });
    const prompts: Array<{ text?: string }> = [];
    const ctx = {
      session: {
        prompt: async (input: { text?: string }) => {
          prompts.push(input);
        },
      },
    };

    await notifyTaskParked(task, ctx as never);
    await notifyTaskParked(task, ctx as never);
    notifyParentSession(task, ctx as never);
    await waitForNotification();

    expect(prompts).toHaveLength(2);
    expect(prompts[0]?.text).toContain("no terminal outcome or final result could be confirmed");
    expect(prompts[0]?.text).toContain("remains resumable");
    expect(prompts[1]?.text).toContain("Status: completed");
  });

  test.each(["completed", "error", "cancelled"] as const)(
    "reports only facts for a %s task",
    async (status) => {
      const task = makeTask({
        status,
        error: status === "error" ? "The fake child failed" : undefined,
        result: "The fake child finished its work.",
      });
      const prompts: Array<{ text?: string }> = [];
      const ctx = {
        session: {
          prompt: async (input: { text?: string }) => {
            prompts.push(input);
          },
        },
      };

      notifyParentSession(task, ctx as never);
      await waitForNotification();

      const text = prompts[0]?.text ?? "";
      expect(text).toContain(`Task ID: ${shortId(task.sessionID)}`);
      expect(text).toContain(`Description: ${task.description}`);
      expect(text).toContain(`Status: ${status}`);
      expect(text).toContain("Duration:");
      expect(text).toContain("Tool calls: 4");
      expect(text).toContain("Final message: The fake child finished its work.");
      expect(text).not.toContain("!");
      expect(text).not.toMatch(/WATCH OUT|WANT to|Use bgagent_output|Do not treat/i);
    }
  );

  test("does not repeat task identity or report text after a child report", async () => {
    const task = makeTask({
      sessionID: "ses_report123456",
      status: "running",
    });
    const prompts: Array<{ text?: string }> = [];
    const ctx = {
      session: {
        prompt: async (input: { text?: string }) => {
          prompts.push(input);
        },
      },
    };
    const manager = Object.assign(Object.create(BackgroundManager.prototype), {
      tasks: new Map([[task.sessionID, task]]),
      getTaskWithFallback: async () => task,
      getTaskMessages: async () => [
        { type: "assistant", content: [{ type: "text", text: "The tests passed." }] },
      ],
      persistTask: async () => {},
      emitTaskEvent: () => {},
      notifyParentSession: (completedTask: BackgroundTask, note?: string) =>
        notifyParentSession(completedTask, ctx as never, note),
      ctx,
    }) as BackgroundManager;

    await manager.reportToParent(task.sessionID, "The tests passed.");
    await manager.finishTask(task.sessionID);
    await waitForNotification();

    expect(prompts).toHaveLength(2);
    const report = prompts[0]?.text ?? "";
    const completion = prompts[1]?.text ?? "";
    const taskIdOccurrences = prompts
      .map((prompt) => prompt.text ?? "")
      .join("\n")
      .split(shortId(task.sessionID)).length - 1;

    expect(report).toContain(shortId(task.sessionID));
    expect(completion).not.toContain(shortId(task.sessionID));
    expect(taskIdOccurrences).toBe(1);
    expect(completion).toContain("Status: completed");
    expect(completion).toContain("Duration:");
    expect(completion).toContain("Tool calls: 4");
    expect(completion).not.toContain("The tests passed.");
    expect(completion).not.toContain("!");
    expect(completion).not.toMatch(/WATCH OUT|WANT to|Use bgagent_output|Do not treat/i);
  });
});
