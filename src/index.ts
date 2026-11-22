import { randomUUID } from "node:crypto";
import path from "node:path";
import { Plugin } from "@opencode/plugin";
import { BackgroundManager } from "./manager";
import { StatusApiServer } from "./server";
import {
  createBackgroundCancel,
  createBackgroundClear,
  createBackgroundFinish,
  createBackgroundList,
  createBackgroundOutput,
  createBackgroundProgress,
  createBackgroundRename,
  createBackgroundReport,
  createBackgroundSteer,
  createBackgroundTask,
} from "./tools";

// Re-export types for consumers
export type { BackgroundTask, BackgroundTaskStatus, TaskProgress, LaunchInput } from "./types";

// Tools a spawned agent must not call by default: orchestration tools would let
// a child launch more children or clear the parent's task list. `bgagent_report`
// is the child -> parent channel and stays available. Interactive tasks may also
// rename their own session and finish themselves.
const BLOCKED_IN_CHILD = [
  "bgagent_task",
  "bgagent_output",
  "bgagent_cancel",
  "bgagent_list",
  "bgagent_clear",
  "bgagent_steer",
  "bgagent_progress",
] as const;

/**
 * OpenCode Background Agent Plugin
 *
 * Provides tools for launching and managing asynchronous background tasks
 * that run in separate sessions while the main conversation continues.
 */
export default Plugin.define({
  id: "better-opencode-async-agents",
  async setup(ctx) {
    const instanceId = randomUUID();
    const instanceName = path.basename(ctx.location.directory);
    const manager = new BackgroundManager(ctx);

    // Start HTTP Status API server
    const server = await StatusApiServer.start(manager, {
      instanceId,
      instanceName,
      directory: ctx.location.directory,
    });

    const cleanup = () => {
      server?.stop();
      manager.dispose();
    };
    process.on("SIGINT", cleanup);
    process.on("SIGTERM", cleanup);
    process.on("exit", cleanup);

    await ctx.tool.transform((editor) => {
      editor.add(createBackgroundTask(manager));
      editor.add(createBackgroundOutput(manager));
      editor.add(createBackgroundCancel(manager));
      editor.add(createBackgroundList(manager));
      editor.add(createBackgroundClear(manager));
      editor.add(createBackgroundSteer(manager));
      editor.add(createBackgroundProgress(manager));
      editor.add(createBackgroundReport(manager));
      editor.add(createBackgroundRename(manager));
      editor.add(createBackgroundFinish(manager));
    });

    // Restrict orchestration tools inside a task's own session. V2 has no
    // per-prompt `tools` map, so the context hook removes them from the model
    // request instead. The parent session is not a task and keeps every tool.
    await ctx.session.hook("context", (event) => {
      const task = manager.getTask(event.sessionID);
      if (!task) return;

      for (const name of BLOCKED_IN_CHILD) {
        delete event.tools[name];
      }

      if (task.kind !== "interactive") {
        delete event.tools.bgagent_finish;
        delete event.tools.bgagent_rename;
      }
    });

    return () => {
      process.off("SIGINT", cleanup);
      process.off("SIGTERM", cleanup);
      process.off("exit", cleanup);
      cleanup();
    };
  },
});
