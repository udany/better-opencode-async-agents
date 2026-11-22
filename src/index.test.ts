import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const home = join(import.meta.dir, "..", ".temp", "home");
mkdirSync(home, { recursive: true });
process.env.HOME = home;
process.env.USERPROFILE = home;

const { default: plugin } = await import("./index");

type Tool = {
  name: string;
  execute: (
    input: unknown,
    context: unknown
  ) => Promise<{ content: string; metadata?: Record<string, unknown> }>;
};

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function load(overrides: Record<string, unknown> = {}): Promise<Map<string, Tool>> {
  const tools = new Map<string, Tool>();
  const context = {
    location: { directory: "/test" },
    tool: {
      transform: async (callback: (editor: { add: (tool: Tool) => void }) => void) => {
        callback({ add: (tool) => tools.set(tool.name, tool) });
      },
    },
    session: {
      hook: async () => {},
      context: async () => [],
      get: async () => ({
        id: "ses_test123",
        model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
      }),
      create: async () => ({ id: "ses_test123" }),
      prompt: async () => ({}),
      synthetic: async () => ({}),
      interrupt: async () => ({}),
      update: async () => {},
      switchModel: async () => {},
      switchAgent: async () => {},
    },
    event: {
      subscribe: async function* () {
        // The manager keeps a subscription open; cleanup aborts it.
      },
    },
    agent: {
      list: async () => ({ data: [{ name: "explore" }, { name: "build" }] }),
    },
    ...overrides,
  };

  const cleanup = await plugin.setup(context as never);
  if (typeof cleanup === "function") cleanups.push(cleanup);
  return tools;
}

const toolContext = { sessionID: "parent", messageID: "msg", agent: "test", id: "call" };

describe("Background Agent Plugin", () => {
  test("exports a V2 definition", () => {
    expect(plugin.id).toBe("better-opencode-async-agents");
    expect(plugin.setup).toBeFunction();
  });

  test("registers every expected tool", async () => {
    const tools = await load();
    expect([...tools.keys()].sort()).toEqual([
      "bgagent_cancel",
      "bgagent_clear",
      "bgagent_finish",
      "bgagent_list",
      "bgagent_output",
      "bgagent_progress",
      "bgagent_rename",
      "bgagent_report",
      "bgagent_steer",
      "bgagent_task",
    ]);
  });

  test("returns a cleanup function", async () => {
    const tools = await load();
    expect(tools.size).toBe(10);
    expect(cleanups.length).toBe(1);
  });
});

describe("bgagent_task tool", () => {
  test("returns an error when agent is missing", async () => {
    const tools = await load();
    const result = await tools.get("bgagent_task")!.execute(
      { description: "test", prompt: "test", agent: "" },
      toolContext
    );

    expect(result.content).toContain("Agent parameter is required");
  });

  test("launches a task with valid parameters", async () => {
    const tools = await load();
    const result = await tools.get("bgagent_task")!.execute(
      { description: "test task", prompt: "do something", agent: "explore" },
      toolContext
    );

    expect(result.content).toContain("Background task launched");
    expect(result.content).toContain("Task ID:");
  });

  test("supports resume mode for an unknown task", async () => {
    const tools = await load();
    const result = await tools.get("bgagent_task")!.execute(
      { resume: "ses_nonexistent", description: "", prompt: "follow up", agent: "" },
      toolContext
    );

    expect(result.content).toContain("Task not found");
  });
});

describe("bgagent_output tool", () => {
  test("returns an error when task is not found", async () => {
    const tools = await load();
    const result = await tools.get("bgagent_output")!.execute(
      { task_id: "ses_nonexistent" },
      {}
    );

    expect(result.content).toContain("Task not found");
  });
});

describe("bgagent_list tool", () => {
  test("returns the empty message when there are no tasks", async () => {
    const tools = await load();
    const result = await tools.get("bgagent_list")!.execute({}, {});

    expect(result.content).toContain("No background tasks found");
  });
});

describe("bgagent_clear tool", () => {
  test("returns the empty message when there is nothing to clear", async () => {
    const tools = await load();
    const result = await tools.get("bgagent_clear")!.execute({}, {});

    expect(result.content).toContain("No background tasks to clear");
  });
});
