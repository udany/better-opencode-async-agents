import type { Plugin } from "@opencode/plugin";
import { BGAGENT_CHILD_BLOCKED } from "../constants";
import { currentRunOutcome, lastMessageOutcome, setTaskStatus, shortId } from "../helpers";
import { ERROR_MESSAGES, SUCCESS_MESSAGES } from "../prompts";
import { getPersistedTask, loadTasks, saveTask } from "../storage";
import { trace, traceError, traceTask } from "../trace";
import type {
  BackgroundTask,
  FilteredMessage,
  LaunchInput,
  MessageFilter,
  ModelRef,
  OpencodeClient,
  PersistedTask,
  SessionPermission,
  TaskMessage,
  TaskProgress,
} from "../types";
import { handleEvent, startEventSubscription } from "./events";
import { filterMessages } from "./messages";
import {
  forgetTaskNotifications,
  notifyParentSession,
  notifyTaskParked,
  recordTaskReport,
  resetNotificationState,
} from "./notifications";
import { pollRunningTasks, startPolling, stopPolling, updateTaskProgress } from "./polling";
import {
  cancelTask,
  captureTaskResult,
  captureTaskResultFromMessages,
  checkAndUpdateTaskStatus,
  checkSessionExists,
  clearAllTasks,
  getSessionPermissions,
  getTaskMessages,
  launchTask,
} from "./task-lifecycle";

// =============================================================================
// Task Event Types (for HTTP Status API SSE)
// =============================================================================

export type TaskEventType =
  | "task.created"
  | "task.updated"
  | "task.completed"
  | "task.error"
  | "task.cancelled";
export type TaskEventCallback = (eventType: TaskEventType, task: BackgroundTask) => void;

/**
 * Rebuilds the in-memory task shape from a persisted record.
 * Fields that were never persisted stay empty; the fields a reloaded task needs to be
 * listed, resumed and to notify its parent (parentAgent, batchId, startedAt) survive.
 */
function reconstructTask(sessionID: string, persisted: PersistedTask): BackgroundTask {
  return {
    sessionID,
    parentSessionID: persisted.parentSessionID,
    parentMessageID: "",
    parentAgent: persisted.parentAgent ?? "",
    description: persisted.description,
    prompt: "",
    agent: persisted.agent,
    status: persisted.status,
    startedAt: persisted.startedAt ?? persisted.createdAt,
    completedAt: persisted.completedAt,
    error: persisted.error,
    result: persisted.result,
    lastPromptMessageID: persisted.lastPromptMessageID,
    progress: persisted.progress,
    directory: persisted.directory,
    batchId: persisted.batchId ?? "",
    resumeCount: persisted.resumeCount ?? 0,
    isForked: persisted.isForked ?? false,
    kind: persisted.kind ?? "autonomous",
    model: persisted.model,
  };
}

/**
 * Compares two directory paths as the same place. Separators and case are not
 * identity on Windows, and the host has been seen to report `E:\a\b` and
 * `E:/a/b` for one directory.
 */
export function sameDirectory(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const normalise = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return normalise(a) === normalise(b);
}

/**
 * BackgroundManager class for managing background agent tasks.
 *
 * This class uses composition pattern - methods are extracted into separate files
 * that are imported and used by the main class. Private state remains in class instance.
 */
export class BackgroundManager {
  private ctx: OpencodeClient;
  private directory: string;
  private pollingInterval?: Timer;
  private eventAbort?: () => void;
  private currentBatchId: string | null = null;
  private tasks: Map<string, BackgroundTask> = new Map();
  private taskEventListeners: TaskEventCallback[] = [];

  constructor(ctx: Plugin.Context) {
    this.ctx = ctx;
    this.directory = ctx.location.directory;
    trace("manager.constructed", { directory: this.directory, traceFile: process.env.BGAGENT_TRACE });
    this.startEventSubscription();
    // Load persisted tasks asynchronously (fire and forget on startup)
    this.loadPersistedTasks();
  }

  /**
   * Stops the event stream and polling. Called when the plugin unloads.
   */
  dispose(): void {
    this.eventAbort?.();
    this.stopPolling();
  }

  /**
   * Registers a callback for task lifecycle events.
   * Returns an unsubscribe function.
   */
  onTaskEvent(callback: TaskEventCallback): () => void {
    this.taskEventListeners.push(callback);
    return () => {
      const index = this.taskEventListeners.indexOf(callback);
      if (index > -1) {
        this.taskEventListeners.splice(index, 1);
      }
    };
  }

  /**
   * Emits a task event to all registered listeners.
   */
  private emitTaskEvent(eventType: TaskEventType, task: BackgroundTask): void {
    for (const listener of this.taskEventListeners) {
      try {
        listener(eventType, task);
      } catch {
        // Ignore listener errors
      }
    }
  }

  /**
   * Loads persisted tasks from disk on startup.
   * Only loads metadata - full task state is reconstructed lazily.
   */
  private async loadPersistedTasks(): Promise<void> {
    try {
      const persisted = await loadTasks();
      // Note: We don't load into memory on startup to keep memory lean.
      // Tasks are loaded lazily via getTask() when needed.
      // This just validates the file is readable.
      trace("manager.persisted.loaded", {
        count: Object.keys(persisted).length,
        states: Object.entries(persisted).map(
          ([id, t]) => `${id.slice(4, 12)}:${t.status}:r${t.resumeCount ?? 0}`
        ),
      });
      console.log(
        `[opencode-background-task MANAGER] Loaded ${Object.keys(persisted).length} persisted tasks from disk`
      );
    } catch {
      // Ignore load errors - file may not exist yet
    }
  }

  // ===========================================================================
  // Public API
  // ===========================================================================

  async launch(input: LaunchInput): Promise<BackgroundTask> {
    const task = await launchTask(
      input,
      this.tasks,
      this.ctx,
      () => this.getOrCreateBatchId(),
      () => this.startPolling(),
      (t) => this.notifyParentSession(t),
      (eventType, t) => this.emitTaskEvent(eventType, t),
      (t) => this.persistTask(t) // Persist callback for immediate disk write
    );

    // Emit task created event for HTTP API
    this.emitTaskEvent("task.created", task);
    trace("task.launched", { ...traceTask(task), parent: task.parentSessionID.slice(0, 14) });

    return task;
  }

  /**
   * Persists a task to disk storage.
   * Public for use by resume operations.
   */
  /**
   * The event path's lookup.
   *
   * A directory is served by exactly one instance, and the process delivers every
   * session event to all of them, so an event is only acted on by the instance
   * that owns the directory that launched the task. Without this check every
   * instance that can read the shared task file announces the same finished turn,
   * and the parent receives the notice two or three times within the same
   * millisecond.
   *
   * A task whose owner cannot be established is not adopted: a missing notice can
   * be recovered by `bgagent_list`, a duplicate cannot be taken back.
   */
  async resolveEventTask(sessionID: string): Promise<BackgroundTask | undefined> {
    const inMemory = this.tasks.get(sessionID);
    if (inMemory) return inMemory;

    let persisted: PersistedTask | undefined;
    try {
      persisted = await getPersistedTask(sessionID);
    } catch {
      persisted = undefined;
    }
    if (!persisted) return undefined;

    const task = reconstructTask(sessionID, persisted);
    if (!(await this.ownsTask(task))) {
      trace("task.foreign", {
        task: sessionID.slice(0, 14),
        recorded: task.directory,
        mine: this.directory,
      });
      return undefined;
    }

    this.tasks.set(sessionID, task);
    trace("task.reloaded.from.disk", traceTask(task));
    return task;
  }

  /** Whether this instance is the one that should act on a task's events. */
  private async ownsTask(task: BackgroundTask): Promise<boolean> {
    if (task.directory) return sameDirectory(task.directory, this.directory);

    // Records written before the directory was persisted: the parent session
    // knows where it lives.
    try {
      const parent = await this.ctx.session.get({ sessionID: task.parentSessionID });
      const directory = (parent as { directory?: string }).directory;
      if (sameDirectory(directory, this.directory)) {
        task.directory = directory;
        return true;
      }
    } catch {
      // A parent that cannot be read leaves the owner unknown.
    }
    return false;
  }

  async persistTask(task: BackgroundTask): Promise<void> {
    // A record written before the directory was persisted adopts the instance
    // that first saves it, and that instance owns its events from then on.
    task.directory = task.directory ?? this.directory;
    const persisted: PersistedTask = {
      description: task.description,
      agent: task.agent,
      parentSessionID: task.parentSessionID,
      parentAgent: task.parentAgent,
      createdAt: task.startedAt,
      status: task.status,
      resumeCount: task.resumeCount,
      isForked: task.isForked,
      kind: task.kind,
      // Extended fields for HTTP Status API
      completedAt: task.completedAt,
      error: task.error,
      result: task.result,
      lastPromptMessageID: task.lastPromptMessageID,
      progress: task.progress,
      directory: task.directory,
      startedAt: task.startedAt,
      batchId: task.batchId,
      model: task.model,
    };
    try {
      await saveTask(task.sessionID, persisted);
    } catch {
      // Log but don't fail - persistence is best-effort
      console.warn(`[opencode-background-task MANAGER] Failed to persist task ${task.sessionID}`);
    }
  }

  async cancelTask(taskId: string): Promise<void> {
    const task = this.tasks.get(taskId);
    await cancelTask(taskId, this.tasks, this.ctx);
    // Emit cancelled event if task was found and cancelled
    if (task) {
      // The cancelled state must outlive this process: without persisting it, a task
      // stopped just before a restart came back as "running" and looked dead-but-listed.
      await this.persistTask(task);
      this.emitTaskEvent("task.cancelled", task);
      this.notifyParentSession(task);
    }
  }

  /**
   * Clears all tasks from memory (for UI cleanup).
   * Does NOT delete from disk - tasks remain resumable.
   */
  clearAllTasks(): void {
    trace("tasks.clear", {
      taskCount: this.tasks.size,
      states: this.getAllTasks().map((t) => `${t.sessionID.slice(4, 12)}:${t.status}`),
    });
    clearAllTasks(this.tasks, this.ctx, () => this.stopPolling());
    // Note: Does NOT delete from disk per design doc
  }

  /**
   * Permanently deletes a task from both memory and disk.
   * Use for explicit cleanup when task is no longer needed.
   */
  async deleteTask(sessionID: string): Promise<void> {
    // Remove from memory
    this.tasks.delete(sessionID);

    // Remove from disk
    try {
      const { deletePersistedTask } = await import("../storage");
      await deletePersistedTask(sessionID);
    } catch {
      // Ignore deletion errors
    }
  }

  getTask(id: string): BackgroundTask | undefined {
    return this.tasks.get(id);
  }

  /**
   * Finds all tasks matching a given prefix.
   * Returns tasks sorted by creation time (most recent first).
   */
  findTasksByPrefix(prefix: string): BackgroundTask[] {
    // Normalize prefix to include ses_ if user omitted it
    const normalizedPrefix = prefix.startsWith("ses_") ? prefix : `ses_${prefix}`;
    const matching: BackgroundTask[] = [];
    for (const [id] of this.tasks) {
      if (id.startsWith(normalizedPrefix)) {
        const task = this.tasks.get(id);
        if (task) {
          matching.push(task);
        }
      }
    }
    // Sort by most recent first
    return matching.sort(
      (a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime()
    );
  }

  /**
   * Resolves a task ID or prefix to a full session ID (memory only).
   * Accepts full ID, short ID, or any unique prefix.
   * On ambiguous prefix, returns most recently created task.
   * @returns Full session ID or null if not found
   */
  resolveTaskId(idOrPrefix: string): string | null {
    // Direct lookup first (exact match)
    if (this.tasks.has(idOrPrefix)) {
      return idOrPrefix;
    }

    // Also try with ses_ prefix for direct match (if user omitted it)
    const withPrefix = idOrPrefix.startsWith("ses_") ? idOrPrefix : `ses_${idOrPrefix}`;
    if (withPrefix !== idOrPrefix && this.tasks.has(withPrefix)) {
      return withPrefix;
    }

    // Prefix matching
    const matching = this.findTasksByPrefix(idOrPrefix);
    if (matching.length === 0) {
      return null;
    }

    // Return most recent if multiple matches (design decision 3)
    const firstMatch = matching[0];
    return firstMatch ? firstMatch.sessionID : null;
  }

  /**
   * Resolves a task ID or prefix to a full session ID, checking disk if not in memory.
   * Use this for resume operations where task may have been cleaned from memory.
   * @returns Full session ID or null if not found
   */
  async resolveTaskIdWithFallback(idOrPrefix: string): Promise<string | null> {
    // First try memory
    const memoryResult = this.resolveTaskId(idOrPrefix);
    if (memoryResult) {
      return memoryResult;
    }

    // Check disk for persisted tasks
    try {
      const persisted = await loadTasks();
      const persistedIds = Object.keys(persisted);

      // Direct match on disk
      if (persistedIds.includes(idOrPrefix)) {
        return idOrPrefix;
      }

      // Also try with ses_ prefix for direct match (if user omitted it)
      const withPrefix = idOrPrefix.startsWith("ses_") ? idOrPrefix : `ses_${idOrPrefix}`;
      if (withPrefix !== idOrPrefix && persistedIds.includes(withPrefix)) {
        return withPrefix;
      }

      // Prefix matching on disk (use normalized prefix)
      const normalizedPrefix = idOrPrefix.startsWith("ses_") ? idOrPrefix : `ses_${idOrPrefix}`;
      const matching = persistedIds
        .filter((id) => id.startsWith(normalizedPrefix))
        .map((id) => ({ id, task: persisted[id] }))
        .filter(
          (item): item is { id: string; task: NonNullable<typeof item.task> } =>
            item.task !== undefined
        )
        .sort(
          (a, b) => new Date(b.task.createdAt).getTime() - new Date(a.task.createdAt).getTime()
        );

      if (matching.length > 0 && matching[0]) {
        return matching[0].id;
      }
    } catch {
      // Ignore disk read errors
    }

    return null;
  }

  /**
   * Gets a task, checking disk if not in memory.
   * Use this for operations that need to work with persisted tasks.
   */
  async getTaskWithFallback(id: string): Promise<BackgroundTask | undefined> {
    // First check memory
    const memoryTask = this.tasks.get(id);
    if (memoryTask) {
      return memoryTask;
    }

    // Check disk
    try {
      const persisted = await getPersistedTask(id);
      if (persisted) {
        const task = reconstructTask(id, persisted);
        // Add to memory cache
        this.tasks.set(id, task);
        trace("task.reloaded.from.disk", { ...traceTask(task) });
        return task;
      }
    } catch (error) {
      // Ignore disk read errors
      traceError("task.reload.error", error, { task: id.slice(0, 14) });
    }

    trace("task.lookup.miss", { task: id.slice(0, 14) });
    return undefined;
  }

  /**
   * Lists the tasks whose parent is `parentSessionID`, including tasks that exist only
   * on disk.
   *
   * Why disk is read: the task map is process memory, so after an OpenCode restart a
   * task that is still resumable is invisible to `bgagent_list` — the orchestrator then
   * reads "no tasks" as "the agent died". Records are loaded on demand (not at startup)
   * so one instance never holds tasks that belong to another project; the task file is
   * shared per user.
   *
   * A persisted task that says "running" cannot be running in this process: it predates
   * the restart or was dropped from memory. Its status is rebuilt from the session's own
   * messages so the list reports what actually happened.
   */
  async getTasksForParent(parentSessionID: string): Promise<BackgroundTask[]> {
    const known = new Set(this.tasks.keys());
    try {
      const persisted = await loadTasks();
      for (const [sessionID, record] of Object.entries(persisted)) {
        if (known.has(sessionID) || record.parentSessionID !== parentSessionID) continue;
        const task = reconstructTask(sessionID, record);
        if (task.status === "running" || task.status === "resumed") {
          await this.reconcileLoadedTask(task);
        }
        this.tasks.set(sessionID, task);
      }
    } catch {
      // Disk is best-effort; tasks already in memory are still returned.
    }
    return this.getAllTasks().filter((t) => t.parentSessionID === parentSessionID);
  }

  /**
   * Rebuilds the status of a task loaded from disk from the session's own messages.
   *
   * Only called for a task that is not in memory, so it cannot be judged by the live
   * event/poll paths. A trailing user message means a turn was injected and may still
   * be in flight, so the task is left running; otherwise the last message decides:
   * aborted → cancelled (the user stopped it), completed → completed with its text as
   * the result, and an assistant message that is still streaming leaves it running.
   */
  private async reconcileLoadedTask(task: BackgroundTask): Promise<void> {
    try {
      const messages = await this.getTaskMessages(task.sessionID);
      const last = messages[messages.length - 1];

      if (!last) {
        task.status = "cancelled";
        task.error = "The run produced no output and did not survive the restart.";
      } else if (last.type === "user") {
        return;
      } else if (last.type === "idle") {
        if (task.resumeCount > 0 && !task.lastPromptMessageID) return;
        const outcome = task.lastPromptMessageID
          ? currentRunOutcome(messages, task.lastPromptMessageID)
          : lastMessageOutcome(messages);
        if (!outcome) return;
        if (outcome === "interrupted") {
          task.status = "cancelled";
          task.error = "stopped manually";
        } else if (outcome === "failed") {
          task.status = "error";
          task.error = last.error?.message ?? "The task failed.";
        } else {
          task.status = "completed";
          captureTaskResultFromMessages(task, messages);
        }
      } else {
        return;
      }

      task.completedAt = task.completedAt ?? new Date().toISOString();
      await this.persistTask(task);
    } catch {
      // The session cannot be read: it was deleted, so the task cannot be running.
      task.status = "error";
      task.error = "The task's session could not be read after the OpenCode restart.";
      task.completedAt = task.completedAt ?? new Date().toISOString();
      await this.persistTask(task);
    }
  }

  getAllTasks(): BackgroundTask[] {
    return Array.from(this.tasks.values());
  }

  /**
   * Gets all task session IDs (full IDs) for collision-free short ID generation.
   */
  getTaskSessionIds(): string[] {
    return Array.from(this.tasks.keys());
  }

  async getTaskMessages(sessionID: string): Promise<TaskMessage[]> {
    return getTaskMessages(sessionID, this.ctx);
  }

  async getFilteredMessages(sessionID: string, filter: MessageFilter): Promise<FilteredMessage[]> {
    const rawMessages = await this.getTaskMessages(sessionID);
    return filterMessages(rawMessages, filter);
  }

  async checkAndUpdateTaskStatus(
    task: BackgroundTask,
    skipNotification = false
  ): Promise<BackgroundTask> {
    const previousStatus = task.status;
    const updatedTask = await checkAndUpdateTaskStatus(
      task,
      this.ctx,
      (t) => this.notifyParentSession(t),
      skipNotification,
      (sessionID) => this.getTaskMessages(sessionID),
      (eventType, t) => this.emitTaskEvent(eventType, t)
    );

    // Persist status change to disk
    if (updatedTask.status !== previousStatus) {
      await this.persistTask(updatedTask);
    }

    return updatedTask;
  }

  async checkSessionExists(sessionID: string): Promise<boolean> {
    return checkSessionExists(sessionID, this.ctx);
  }

  /**
   * Gets the session's tool permission entries (deny list) for a task.
   * Lets the orchestrator see which tools a spawned child is actually allowed to use.
   * Returns null when the session (or its permissions) cannot be read.
   */
  async getTaskPermissions(sessionID: string): Promise<SessionPermission[] | null> {
    const task = this.tasks.get(sessionID);
    if (task) {
      // V2 blocks child tools in the per-request context hook, not in session
      // permissions. Report the same policy here so bgagent_progress does not
      // claim a child can launch tasks or clear the parent's list.
      const blocked: string[] = [...BGAGENT_CHILD_BLOCKED];
      if (task.kind !== "interactive") {
        blocked.push("bgagent_finish", "bgagent_rename");
      }
      return blocked.map((permission) => ({
        permission,
        pattern: "*",
        action: "deny" as const,
      }));
    }
    return getSessionPermissions(sessionID, this.ctx);
  }

  /**
   * Wait for a single task to complete (used by background_output with block=true).
   * Returns the task or null if not found.
   */
  async waitForTask(taskId: string, timeoutMs: number): Promise<BackgroundTask | null> {
    const results = await this.waitForTasks([taskId], timeoutMs);
    return results.get(taskId) ?? null;
  }

  /**
   * Wait for multiple tasks to complete (used by background_block tool).
   * Returns a Map of task_id -> task (or null if not found).
   */
  async waitForTasks(
    taskIds: string[],
    timeoutMs: number
  ): Promise<Map<string, BackgroundTask | null>> {
    const results = new Map<string, BackgroundTask | null>();
    const startTime = Date.now();
    const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    while (Date.now() - startTime < timeoutMs) {
      let allDone = true;

      for (const taskId of taskIds) {
        const task = this.tasks.get(taskId);
        if (!task) {
          results.set(taskId, null);
          continue;
        }

        // Check if task is done (completed, error, or cancelled)
        if (task.status === "completed" || task.status === "error" || task.status === "cancelled") {
          results.set(taskId, task);
        } else {
          allDone = false;
        }
      }

      if (allDone) {
        break;
      }

      await delay(500);
    }

    // Fill in any remaining tasks
    for (const taskId of taskIds) {
      if (!results.has(taskId)) {
        results.set(taskId, this.tasks.get(taskId) ?? null);
      }
    }

    return results;
  }

  async sendResumePromptAsync(
    task: BackgroundTask,
    message: string,
    _toolContext?: { sessionID: string; messageID: string; agent: string },
    model?: ModelRef
  ): Promise<void> {
    // Reset notification state so the resumed task can send a fresh completion
    // notification when its resumed turn finishes.
    resetNotificationState(task.sessionID);

    // The prompt API returns its inbox message as soon as it is queued; it does
    // not wait for the agent turn. Save that ID so event and poll completion
    // checks can distinguish this turn from older idle records.
    if (model) {
      task.model = model;
      await this.ctx.session.switchModel({
        sessionID: task.sessionID,
        model: { providerID: model.providerID, id: model.modelID },
      });
    }
    const queuedPrompt = await this.ctx.session.prompt({
      sessionID: task.sessionID,
      text: message,
      delivery: "steer",
    });
    task.lastPromptMessageID = queuedPrompt.id;
    await this.persistTask(task);
    trace("resume.prompt.queued", {
      ...traceTask(task),
      queuedId: queuedPrompt?.id,
      returnedKeys: Object.keys(queuedPrompt ?? {}),
    });
  }

  // ===========================================================================
  // Steer / Report (child->parent) methods
  // ===========================================================================

  /**
   * Sends a steering message to a task (fire-and-forget).
   * The task's agent reads it at its next step and changes course.
   *
   * A finished task is revived into a new turn instead of refusing: the session
   * is the durable thing and "completed" only records how the last turn ended,
   * so a message to a finished agent is a message to a live agent that happens
   * to be idle. `resume` does the same thing; the two tools differ in what they
   * say, not in what a new turn costs.
   */
  async steerTask(task: BackgroundTask, message: string, model?: ModelRef): Promise<void> {
    const wasActive = task.status === "running" || task.status === "resumed";
    if (!wasActive) {
      task.status = "resumed";
      task.completedAt = undefined;
      task.result = undefined;
      task.resumeCount++;
      trace("steer.revived", traceTask(task));
    }
    // Until the new prompt is queued, no idle record may complete this turn.
    task.lastPromptMessageID = undefined;
    task.lastCompletionCheckAt = undefined;

    resetNotificationState(task.sessionID);
    if (model) {
      task.model = model;
      await this.ctx.session.switchModel({
        sessionID: task.sessionID,
        model: { providerID: model.providerID, id: model.modelID },
      });
    }
    const queuedPrompt = await this.ctx.session.prompt({
      sessionID: task.sessionID,
      text: message,
      delivery: "steer",
    });
    task.lastPromptMessageID = queuedPrompt.id;
    await this.persistTask(task);
    trace("steer.prompt.queued", {
      ...traceTask(task),
      queuedId: queuedPrompt?.id,
      returnedKeys: Object.keys(queuedPrompt ?? {}),
    });
  }

  /**
   * Child -> parent channel. Called from within a child/background agent.
   * Sends a compact report/question to the task's parent session (fire-and-forget),
   * so the parent is updated WITHOUT dumping the child's full history into its context.
   */
  async reportToParent(childSessionID: string, message: string): Promise<string> {
    const task = await this.getTaskWithFallback(childSessionID);
    if (!task || !task.parentSessionID) {
      return ERROR_MESSAGES.reportNoParent;
    }
    await this.ctx.session.prompt({
      sessionID: task.parentSessionID,
      text: `[Background agent report | task: ${shortId(task.sessionID)} | agent: ${task.agent} | description: ${task.description}]\n${message}`,
      delivery: "steer",
    });
    recordTaskReport(task.sessionID, message);
    return SUCCESS_MESSAGES.reportSent(task.parentSessionID.slice(0, 8));
  }

  /**
   * Renames a session (by session ID) and, if it belongs to a task, keeps the
   * task description in sync and persists it. Callable for any session — the
   * orchestrator renames a task session, or an agent renames its own session.
   */
  async renameSession(sessionID: string, title: string): Promise<void> {
    await this.ctx.session.update({ sessionID, title });
    const task = this.tasks.get(sessionID);
    if (task) {
      task.description = title;
      await this.persistTask(task);
    }
  }

  /**
   * Applies a new prefix and/or description to a task by renaming its session.
   *
   * The title is `prefix + description` and the record keeps the plain
   * description, so a later retitle can still tell the two apart. Whichever part
   * the caller omits is taken from what the session already has: a resume that
   * only changes the description keeps the prefix the session was launched with.
   */
  async retitleTask(
    task: BackgroundTask,
    identity: { prefix?: string; description?: string }
  ): Promise<void> {
    const nextDescription = identity.description?.trim() || task.description;

    let currentTitle = "";
    try {
      const session = await this.ctx.session.get({ sessionID: task.sessionID });
      currentTitle = (session as { title?: string }).title ?? "";
    } catch {
      // A session that cannot be read still gets the caller's values.
    }

    // The stored description is the part after the prefix, so what the title
    // carries before it is the prefix this session already has.
    const currentPrefix = currentTitle.endsWith(task.description)
      ? currentTitle.slice(0, currentTitle.length - task.description.length)
      : "";
    const nextPrefix = identity.prefix !== undefined ? identity.prefix : currentPrefix;
    const title = `${nextPrefix}${nextDescription}`;

    if (title === currentTitle && nextDescription === task.description) return;

    await this.ctx.session.update({ sessionID: task.sessionID, title });
    task.description = nextDescription;
    await this.persistTask(task);
    trace("task.retitled", { ...traceTask(task), title });
  }

  /**
   * Explicitly completes an interactive task (child calls bgagent_finish).
   * Optionally hands a summary message to the parent, then notifies it.
   */
  async finishTask(childSessionID: string, message?: string): Promise<string> {
    const task = this.tasks.get(childSessionID);
    if (!task) return ERROR_MESSAGES.finishNoParent;
    if (task.status !== "running" && task.status !== "resumed") {
      return ERROR_MESSAGES.finishNotRunning(task.status);
    }
    resetNotificationState(task.sessionID, true);
    await captureTaskResult(task, (sessionID) => this.getTaskMessages(sessionID));
    setTaskStatus(task, "completed", {
      persistFn: (t) => void this.persistTask(t),
      emitFn: (eventType, t) => this.emitTaskEvent(eventType, t),
    });
    this.notifyParentSession(task, message);
    return SUCCESS_MESSAGES.finished(shortId(task.sessionID));
  }

  // ===========================================================================
  // Private Methods
  // ===========================================================================

  private getOrCreateBatchId(): string {
    const runningTasks = this.getAllTasks().filter((t) => t.status === "running");
    const firstRunning = runningTasks[0];
    if (firstRunning?.batchId) {
      this.currentBatchId = firstRunning.batchId;
      return this.currentBatchId;
    }
    this.currentBatchId = `batch_${Date.now()}`;
    return this.currentBatchId;
  }

  private startPolling(): void {
    if (this.pollingInterval) return;
    this.pollingInterval = startPolling(this.pollingInterval, () => this.pollRunningTasks());
  }

  private stopPolling(): void {
    stopPolling(this.pollingInterval);
    this.pollingInterval = undefined;
  }

  private async pollRunningTasks(): Promise<void> {
    await pollRunningTasks(
      this.ctx,
      this.tasks,
      (task) => this.updateTaskProgressWithEvent(task),
      (task) => this.notifyParentSession(task),
      () => this.clearAllTasks(),
      () => this.stopPolling(),
      () => this.getAllTasks(),
      (sessionID) => this.getTaskMessages(sessionID),
      (task) => void this.persistTask(task),
      (eventType, task) => this.emitTaskEvent(eventType, task)
    );
  }

  /**
   * Updates task progress and emits task.updated event if progress changed.
   */
  private async updateTaskProgressWithEvent(task: BackgroundTask): Promise<void> {
    const previousToolCalls = task.progress?.toolCalls ?? 0;
    const previousPhase = task.progress?.phase;
    const previousTextCharCount = task.progress?.textCharCount ?? 0;
    await updateTaskProgress(task, this.ctx);
    const currentToolCalls = task.progress?.toolCalls ?? 0;
    const currentPhase = task.progress?.phase;
    const currentTextCharCount = task.progress?.textCharCount ?? 0;

    // Emit task.updated when progress meaningfully changed
    if (
      currentToolCalls > previousToolCalls ||
      currentPhase !== previousPhase ||
      currentTextCharCount > previousTextCharCount
    ) {
      this.emitTaskEvent("task.updated", task);
    }
  }

  private notifyParentSession(task: BackgroundTask, note?: string): void {
    notifyParentSession(task, this.ctx, note);
  }

  private startEventSubscription(): void {
    this.eventAbort = startEventSubscription(this.ctx, (event) =>
      handleEvent(event, {
        getTasksArray: () => this.getAllTasks(),
        resolveTask: (sessionID) => this.resolveEventTask(sessionID),
        dropTask: (sessionID) => this.dropTask(sessionID),
        dropTasksForParent: (parentSessionID) => this.dropTasksForParent(parentSessionID),
        notifyParentSession: (task) => this.notifyParentSession(task),
        notifyParkedParentSession: (task) => notifyTaskParked(task, this.ctx),
        persistTask: (task) => void this.persistTask(task),
        emitTaskEvent: (eventType, task) => this.emitTaskEvent(eventType, task),
        getTaskMessages: (sessionID) => this.getTaskMessages(sessionID),
      })
    );
  }

  /**
   * Forgets one task without disturbing the others. Used when the task's parent
   * session is deleted: the children of every other parent keep running.
   */
  private dropTask(sessionID: string): void {
    const task = this.tasks.get(sessionID);
    this.tasks.delete(sessionID);
    forgetTaskNotifications(sessionID);
    trace("task.dropped", {
      task: sessionID.slice(0, 14),
      status: task?.status,
      remaining: this.tasks.size,
    });
    const stillActive = this.getAllTasks().some(
      (t) => t.status === "running" || t.status === "resumed"
    );
    if (!stillActive) this.stopPolling();
  }

  private dropTasksForParent(parentSessionID: string): void {
    for (const [sessionID, task] of [...this.tasks]) {
      if (task.parentSessionID === parentSessionID) this.dropTask(sessionID);
    }
  }
}
