import { afterEach, describe, expect, test } from "bun:test";
import type { BackgroundTask } from "../../types";
import { handleEvent } from "../events";
import { notifyParentSession, notifyTaskParked, resetNotificationState } from "../notifications";

// These cover the two failures that made a long-lived agent look dead:
// a notice that was owed for a second turn, and a task that vanished from
// memory because an unrelated session was deleted.

const waitForNotification = () => new Promise((resolve) => setTimeout(resolve, 250));

function makeTask(overrides: Partial<BackgroundTask> = {}): BackgroundTask {
  return {
    sessionID: "ses_turn123456",
    parentSessionID: "ses_parent",
    parentMessageID: "msg_parent",
    parentAgent: "orchestrator",
    description: "second turn",
    prompt: "do the work",
    agent: "build",
    status: "completed",
    startedAt: new Date(Date.now() - 2000).toISOString(),
    completedAt: new Date().toISOString(),
    batchId: "batch_1",
    resumeCount: 1,
    isForked: false,
    kind: "autonomous",
    ...overrides,
  };
}

function makeCtx(prompts: Array<{ text?: string }>) {
  return {
    session: {
      prompt: async (input: { text?: string }) => {
        prompts.push(input);
      },
    },
  };
}

const TURN_A = "msg_prompt_a";
const TURN_B = "msg_prompt_b";

afterEach(() => {
  for (const id of ["ses_turn123456", "ses_turn654321"]) resetNotificationState(id);
});

describe("notices are owed per turn", () => {
  test("a second turn notifies even though the first turn of the same kind did", async () => {
    const prompts: Array<{ text?: string }> = [];
    const ctx = makeCtx(prompts);
    const task = makeTask({ lastPromptMessageID: TURN_A });

    notifyParentSession(task, ctx as never);
    await waitForNotification();

    // The next turn of the same task reuses the session but is a new turn.
    task.status = "completed";
    task.resumeCount = 2;
    task.lastPromptMessageID = TURN_B;

    notifyParentSession(task, ctx as never);
    await waitForNotification();

    expect(prompts).toHaveLength(2);
    expect(prompts[0]?.text).toContain("Status: completed");
    expect(prompts[1]?.text).toContain("Status: completed");
  });

  test("the same turn still notifies only once", async () => {
    const prompts: Array<{ text?: string }> = [];
    const ctx = makeCtx(prompts);
    const task = makeTask({ lastPromptMessageID: TURN_A });

    notifyParentSession(task, ctx as never);
    notifyParentSession(task, ctx as never);
    await waitForNotification();

    expect(prompts).toHaveLength(1);
  });

  test("the parked notice is owed once per turn, not once per session", async () => {
    const prompts: Array<{ text?: string }> = [];
    const ctx = makeCtx(prompts);
    const task = makeTask({ status: "running", lastPromptMessageID: TURN_A });

    await notifyTaskParked(task, ctx as never);
    await notifyTaskParked(task, ctx as never);

    task.resumeCount = 2;
    task.lastPromptMessageID = TURN_B;
    await notifyTaskParked(task, ctx as never);

    expect(prompts).toHaveLength(2);
  });
});

describe("session deletion", () => {
  test("drops only the tasks the deleted session launched", async () => {
    const mine = makeTask({ sessionID: "ses_turn123456", parentSessionID: "ses_parent_a" });
    const theirs = makeTask({ sessionID: "ses_turn654321", parentSessionID: "ses_parent_b" });
    const tasks = new Map([
      [mine.sessionID, mine],
      [theirs.sessionID, theirs],
    ]);
    const dropped: string[] = [];

    await handleEvent(
      { type: "session.deleted", data: { sessionID: "ses_parent_a" } },
      {
        getTasksArray: () => [...tasks.values()],
        dropTask: (sessionID: string) => {
          dropped.push(sessionID);
          tasks.delete(sessionID);
        },
        notifyParentSession: () => {},
        persistTask: () => {},
      }
    );

    // The other parent's child was still running; wiping the map aborted it.
    expect(dropped).toEqual([mine.sessionID]);
    expect(tasks.has(theirs.sessionID)).toBe(true);
    expect(theirs.status).toBe("completed");
  });
});

describe("task recovery after a restart", () => {
  test("an event for a task this process no longer holds still notifies", async () => {
    const task = makeTask({ status: "resumed", lastPromptMessageID: "prompt_1" });
    const notified: BackgroundTask[] = [];

    await handleEvent(
      { type: "session.idle", data: { sessionID: task.sessionID } },
      {
        getTasksArray: () => [],
        resolveTask: async (sessionID: string) =>
          sessionID === task.sessionID ? task : undefined,
        notifyParentSession: (t: BackgroundTask) => {
          notified.push(t);
        },
        persistTask: () => {},
        getTaskMessages: async () =>
          [
            { id: "prompt_1", type: "user", text: "do the work" },
            { type: "assistant", content: [{ type: "text", text: "done" }] },
            { id: "idle_1", type: "idle", outcome: "succeeded" },
          ] as never,
      }
    );

    expect(task.status).toBe("completed");
    expect(notified).toEqual([task]);
  });
});
