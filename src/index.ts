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

import { BGAGENT_CHILD_BLOCKED } from "./constants";
import { claimInstance } from "./instance-registry";
import { trace } from "./trace";

/**
 * Reads the stamp written by `scripts/write-build-info.mjs` next to the bundle.
 *
 * Loaded plugins run from `dist/`, so a source fix that was never rebuilt keeps
 * behaving like the old code. Printing this at setup makes that visible.
 */
async function readBuildInfo(): Promise<Record<string, unknown> | null> {
  try {
    return (await Bun.file(new URL("./build-info.json", import.meta.url)).json()) as Record<
      string,
      unknown
    >;
  } catch {
    return null;
  }
}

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
    const build = await readBuildInfo();
    trace("plugin.setup", { instanceId, directory: ctx.location.directory, build });
    console.log(
      `[bgagent] ${build ? `${build.name}@${build.version} ${build.sha ?? "no-git"}${build.dirty ? "+dirty" : ""} built ${build.builtAt}` : "build stamp missing"}`
    );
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
    // A second setup for the same directory must stop the first instance, not
    // run beside it: two managers announce the same finished turn twice.
    const release = claimInstance(ctx.location.directory, cleanup);
    process.on("SIGINT", release);
    process.on("SIGTERM", release);
    process.on("exit", release);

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
    await ctx.session.hook("context", async (event) => {
      // A moved child may be handled by a new manager. Rehydrate its policy
      // from the session-ID keyed task record instead of the previous cwd.
      const task = await manager.getTaskWithFallback(event.sessionID);
      if (!task) return;

      for (const name of BGAGENT_CHILD_BLOCKED) {
        delete event.tools[name];
      }

      if (task.kind !== "interactive") {
        delete event.tools.bgagent_finish;
        delete event.tools.bgagent_rename;
      }
    });

    return () => {
      process.off("SIGINT", release);
      process.off("SIGTERM", release);
      process.off("exit", release);
      release();
    };
  },
});
