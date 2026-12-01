import {
  type SessionMessage,
  formatMessagesAsContext,
  processMessagesForFork,
  toForkMessages,
} from "../fork";
import {
  extractFinalAssistantText,
  currentRunOutcome,
  formatModel,
  lastMessageOutcome,
  parseModelRef,
  setTaskStatus,
} from "../helpers";
import { trace, traceError, traceTask } from "../trace";
import {
  ERROR_MESSAGES,
  INTERACTIVE_INSTRUCTIONS,
  buildForkPreamble,
} from "../prompts";
import type {
  BackgroundTask,
  LaunchInput,
  OpencodeClient,
  SessionPermission,
  TaskMessage,
} from "../types";

/**
 * Resolves the model to use for a launched background task session.
 * - If the caller passes `model` ("provider/model-id"), parse it into { providerID, modelID }.
 * - Otherwise inherit the current model of the parent conversation (the session that launched
 *   the task), so background tasks use the same model as the orchestrator by default.
 * Returns undefined when there is no explicit override and the parent model cannot be read,
 * letting OpenCode fall back to its default resolution.
 */
export async function resolveLaunchModel(
  ctx: OpencodeClient,
  input: { model?: string; parentSessionID: string }
): Promise<{ providerID: string; modelID: string } | undefined> {
  if (input.model) {
    return parseModelRef(input.model);
  }
  try {
    const parent = await ctx.session.get({ sessionID: input.parentSessionID });
    const model = parent.model;
    if (model?.providerID && model?.id) {
      return { providerID: model.providerID, modelID: model.id };
    }
  } catch {
    // Ignore — fall back to OpenCode's default model resolution.
  }
  return undefined;
}

/**
 * Resolves the session title prefix for a background task session.
 * The launching agent decides via `prefix` (LaunchInput.titlePrefix): when it is
 * undefined the descriptive defaults apply ("Background: " / "Background (forked): ");
 * when provided — including an empty string to omit the prefix — it is used verbatim.
 */
export function resolveTitlePrefix(prefix: string | undefined, fork: boolean): string {
  if (prefix === undefined) return fork ? "Background (forked): " : "Background: ";
  return prefix;
}

// =============================================================================
// Launch guards
// =============================================================================

/** How long the post-launch watchdog waits for the first message to land. */
const PROMPT_START_TIMEOUT_MS = 12_000;
/** Interval between watchdog checks. */
const PROMPT_START_POLL_MS = 500;

/**
 * Lists the agents OpenCode accepts as the `agent` of a message in this project.
 *
 * The per-project agent list matters because a disabled or misspelled agent is NOT
 * rejected by session.create nor by prompt_async: OpenCode answers the launch with
 * 204 and only resolves the agent later, inside a forked fiber. When that resolution
 * dies, the child session stays empty and the failure surfaces only in the server log
 * ("prompt_async failed"). Checking here turns that silent death into a real error.
 *
 * @returns Agent names, or null when the list cannot be read — in that case the
 *   caller must rely on `watchPromptStart` instead of blocking the launch.
 */
export async function listAvailableAgents(ctx: OpencodeClient): Promise<string[] | null> {
  try {
    const result = await ctx.agent.list();
    const data = Array.isArray(result) ? result : result.data;
    if (!Array.isArray(data)) return null;

    const ids = data
      .map((entry) => (entry as { id?: unknown } | null)?.id)
      .filter((id): id is string => typeof id === "string" && id.trim().length > 0);

    return ids.length > 0 ? ids : null;
  } catch {
    return null;
  }
}

/**
 * V2 does not expose the live session-status map to plugins. A prompt is
 * admitted by writing its user message before execution starts, so the
 * watchdog below can rely on the presence of messages alone.
 */
async function isSessionBusy(_sessionID: string, _ctx: OpencodeClient): Promise<boolean> {
  return false;
}

/**
 * Watches a freshly launched task for the "session created, prompt never landed"
 * failure mode — the one that leaves a child session empty and the task stuck as
 * "running" forever.
 *
 * Why this exists: OpenCode 1.19+ accepts prompt_async with 204 and resolves the
 * agent and the model *after* answering, inside a forked fiber. A rejection there
 * (unknown/disabled agent, unknown model) never reaches the caller's promise, so
 * `.catch()` on promptAsync is dead code for this class of failure. The only visible
 * signal is the absence of messages.
 *
 * The watchdog waits up to `timeoutMs` for the first message. If none appears and the
 * session never becomes busy, the task is marked as failed and the parent is notified.
 */
export async function watchPromptStart(
  task: BackgroundTask,
  client: OpencodeClient,
  hooks: {
    notifyParentSession: (task: BackgroundTask) => void;
    emitTaskEvent?: (
      eventType: "task.completed" | "task.error" | "task.cancelled",
      task: BackgroundTask
    ) => void;
    persistTask?: (task: BackgroundTask) => Promise<void>;
  },
  options?: { timeoutMs?: number; pollMs?: number }
): Promise<void> {
  const timeoutMs = options?.timeoutMs ?? PROMPT_START_TIMEOUT_MS;
  const pollMs = options?.pollMs ?? PROMPT_START_POLL_MS;
  const deadline = Date.now() + timeoutMs;

  /**
   * "started" — at least one message landed (the prompt was accepted).
   * "empty"   — the session exists and holds no messages.
   * "gone"    — the session was deleted right after being created.
   * "unknown" — the session cannot be read for another reason; do not judge.
   */
  type PromptState = "started" | "empty" | "gone" | "unknown";

  const readState = async (): Promise<PromptState> => {
    try {
      const messages = await getTaskMessages(task.sessionID, client);
      return messages.length > 0 ? "started" : "empty";
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      return /not found|não encontrad/i.test(text) ? "gone" : "unknown";
    }
  };

  const fail = (reason: string): void => {
    setTaskStatus(task, "error", {
      error: reason,
      persistFn: (t) => void hooks.persistTask?.(t),
      emitFn: hooks.emitTaskEvent,
    });
    hooks.notifyParentSession(task);
  };

  const neverStarted = () =>
    ERROR_MESSAGES.promptNeverStarted(task.agent, task.model ? formatModel(task.model) : undefined);

  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));

    // Finished, cancelled or resumed meanwhile — completion paths own it now.
    if (task.status !== "running") return;

    const state = await readState();
    if (state === "started" || state === "unknown") return;
    if (state === "gone") return fail(ERROR_MESSAGES.promptSessionGone(task.agent));
    if (await isSessionBusy(task.sessionID, client)) return;
  }

  if (task.status !== "running") return;

  const finalState = await readState();
  if (finalState === "started" || finalState === "unknown") return;
  if (finalState === "gone") return fail(ERROR_MESSAGES.promptSessionGone(task.agent));
  if (await isSessionBusy(task.sessionID, client)) return;

  fail(neverStarted());
}

export async function launchTask(
  input: LaunchInput,
  tasks: Map<string, BackgroundTask>,
  ctx: OpencodeClient,
  getOrCreateBatchId: () => string,
  startPolling: () => void,
  notifyParentSession: (task: BackgroundTask) => void,
  emitTaskEvent?: (
    eventType: "task.completed" | "task.error" | "task.cancelled",
    task: BackgroundTask
  ) => void,
  persistTask?: (task: BackgroundTask) => Promise<void>
): Promise<BackgroundTask> {
  if (!input.agent || input.agent.trim() === "") {
    throw new Error("Agent parameter is required");
  }

  // Fail fast on an agent this project cannot launch. Without this, the session is
  // created and then dies silently inside prompt_async (see watchPromptStart).
  // V2 exposes agent IDs (`build`) and display names (`Build`); the session API
  // takes the ID, so resolve the caller's spelling to the ID first.
  const availableAgents = await listAvailableAgents(ctx);
  let agentID = input.agent;
  if (availableAgents) {
    const match = availableAgents.find(
      (id) => id.toLowerCase() === input.agent.toLowerCase()
    );
    if (!match) {
      throw new Error(ERROR_MESSAGES.agentUnavailable(input.agent, availableAgents));
    }
    agentID = match;
  }

  // Session title prefix. The caller (the launching agent) decides whether and
  // which prefix to use via LaunchInput.titlePrefix. When omitted, fall back to
  // the descriptive defaults below; when provided (including "" for no prefix),
  // it wins.
  const titlePrefix = resolveTitlePrefix(input.titlePrefix, input.fork ?? false);

  // Resolve the model up-front so it is stored on the task and visible to the
  // orchestrator. Invalid overrides throw here (before a session is created).
  const launchModel = await resolveLaunchModel(ctx, input);

  let sessionID: string;
  try {
    const created = await ctx.session.create({
      title: `${titlePrefix}${input.description}`,
      agent: agentID,
      ...(launchModel
        ? { model: { providerID: launchModel.providerID, id: launchModel.modelID } }
        : {}),
    });
    sessionID = created.id;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to create background session: ${message}`);
  }

  // Fork mode: inject the parent's messages as a synthetic message. V2 does not
  // expose session.fork to plugins, so this is the supported context-copy path.
  if (input.fork) {
    try {
      const parentMessages = (await ctx.session.context({
        sessionID: input.parentSessionID,
      })) as TaskMessage[];
      const forkedMessages: SessionMessage[] = toForkMessages(parentMessages);

      if (forkedMessages.length > 0) {
        const { messages: processedMessages, stats } = processMessagesForFork(forkedMessages);
        const contextText = formatMessagesAsContext(processedMessages, stats);

        if (contextText) {
          const preamble = buildForkPreamble(stats);
          await ctx.session.synthetic({
            sessionID,
            text: `${preamble}\n\n${contextText}`,
          });
        }
      }
    } catch {
      // Continue without inherited context if reading the parent fails.
    }
  }
  const batchId = getOrCreateBatchId();

  const task: BackgroundTask = {
    sessionID,
    parentSessionID: input.parentSessionID,
    parentMessageID: input.parentMessageID,
    parentAgent: input.parentAgent,
    description: input.description,
    prompt: input.prompt,
    agent: agentID,
    status: "running",
    startedAt: new Date().toISOString(),
    batchId,
    resumeCount: 0,
    isForked: input.fork ?? false,
    kind: input.interactive ? "interactive" : "autonomous",
    directory: ctx.location.directory,
    model: launchModel,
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
  };

  // Track original parent session to detect session changes
  tasks.set(task.sessionID, task);

  // Persist task to disk immediately to ensure it's available
  // even if the plugin is re-instantiated (Linux-specific issue)
  if (persistTask) {
    await persistTask(task);
  }

  startPolling();

  // The child's tool access is restricted per model request by the context hook
  // in index.ts, using the task kind and the child's agent. Interactive tasks
  // additionally allow finish and rename.
  const promptText = input.interactive
    ? `${input.prompt}\n\n${INTERACTIVE_INSTRUCTIONS}`
    : input.prompt;

  try {
    const queuedPrompt = await ctx.session.prompt({ sessionID, text: promptText });
    task.lastPromptMessageID = queuedPrompt.id;
    await persistTask?.(task);
    trace("launch.prompt.queued", {
      ...traceTask(task),
      queuedId: queuedPrompt?.id,
      returnedKeys: Object.keys(queuedPrompt ?? {}),
      parent: task.parentSessionID.slice(0, 14),
    });
  } catch (error) {
    const existingTask = tasks.get(task.sessionID);
    if (existingTask) {
      existingTask.status = "error";
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (errorMessage.includes("agent.name") || errorMessage.includes("undefined")) {
        existingTask.error = `Agent "${input.agent}" not found. Make sure the agent is registered.`;
      } else {
        existingTask.error = errorMessage;
      }
      existingTask.completedAt = new Date().toISOString();
      emitTaskEvent?.("task.error", existingTask);
      notifyParentSession(existingTask);
    }
  }

  // The rejection above only fires for transport-level errors. Agent/model
  // rejections happen inside the server after the 204, so watch for the first
  // message landing and fail the task if it never does.
  void watchPromptStart(task, ctx, { notifyParentSession, emitTaskEvent, persistTask });

  return task;
}

/**
 * Cancel a running task.
 *
 * Aborts the background session and marks the task as cancelled.
 */
export async function cancelTask(
  taskId: string,
  tasks: Map<string, BackgroundTask>,
  client: OpencodeClient
): Promise<void> {
  const task = tasks.get(taskId);

  if (!task) {
    throw new Error(`Task not found: ${taskId}`);
  }

  if (task.status !== "running" && task.status !== "resumed") {
    throw new Error(
      `Cannot cancel task: current status is "${task.status}". Only active tasks can be cancelled.`
    );
  }

  void client.session.interrupt({ sessionID: task.sessionID }).catch(() => {});

  task.status = "cancelled";
  task.completedAt = new Date().toISOString();
}

/**
 * Get messages from a task's session.
 */
export async function getTaskMessages(
  sessionID: string,
  ctx: OpencodeClient
): Promise<TaskMessage[]> {
  const messages = await ctx.session.context({ sessionID });
  return messages as TaskMessage[];
}

/**
 * Stores the final assistant text of an already-fetched message list on the task.
 * Split out from `captureTaskResult` so callers that had to fetch the messages anyway
 * (to decide whether the run was aborted) do not fetch them a second time.
 */
export function captureTaskResultFromMessages(
  task: BackgroundTask,
  messages: TaskMessage[]
): void {
  let currentRunMessages = messages;
  if (task.lastPromptMessageID) {
    const promptIndex = messages.findIndex(
      (message) => message.id === task.lastPromptMessageID && message.type === "user"
    );
    if (promptIndex < 0) return;
    currentRunMessages = messages.slice(promptIndex + 1);
  }
  const text = extractFinalAssistantText(currentRunMessages);
  if (text) task.result = text;
}

/**
 * Captures a task's final result text and stores it on the task, so `bgagent_output`
 * does not have to reconstruct it from messages later (which breaks when the session's
 * last assistant message is tool-only, or when the session is later deleted).
 * Best-effort: on failure the task keeps no result and output falls back to lazy extraction.
 */
export async function captureTaskResult(
  task: BackgroundTask,
  getMessages: (sessionID: string) => Promise<TaskMessage[]>
): Promise<void> {
  try {
    const messages = await getMessages(task.sessionID);
    captureTaskResultFromMessages(task, messages);
  } catch {
    // Leave task.result unset; formatTaskResult will fall back to lazy extraction.
  }
}

/**
 * Check and update task status.
 *
 * If the task's session is idle, marks the task as completed and notifies the parent session.
 * Uses a fallback mechanism: if session status isn't in the response, checks for assistant
 * messages to detect completion (session might have finished and no longer appear in status).
 *
 * @param skipNotification - If true, skip sending notification to parent session.
 *   Use this when the parent is blocked waiting for a tool result (e.g., background_output with block=true).
 * @param getTaskMessages - Function to get messages from a session (for fallback detection).
 * @param persistTask - Optional callback to persist task changes immediately.
 * @param sendPendingResumeAsync - Optional callback to execute queued resume prompts.
 */
export async function checkAndUpdateTaskStatus(
  task: BackgroundTask,
  _ctx: OpencodeClient,
  notifyParentSession: (task: BackgroundTask) => void,
  skipNotification = false,
  getTaskMessages?: (sessionID: string) => Promise<TaskMessage[]>,
  emitTaskEvent?: (
    eventType: "task.completed" | "task.error" | "task.cancelled",
    task: BackgroundTask
  ) => void,
  persistTask?: (task: BackgroundTask) => Promise<void>
): Promise<BackgroundTask> {
  if (task.status !== "running" && task.status !== "resumed") {
    return task;
  }

  // Interactive sessions complete only via bgagent_finish, never on idle.
  if (task.kind === "interactive") {
    return task;
  }

  if (!getTaskMessages) {
    return task;
  }

  let messages: TaskMessage[];
  try {
    messages = await getTaskMessages(task.sessionID);
  } catch {
    return task;
  }

  const finish = (
    status: "completed" | "error" | "cancelled",
    error?: string
  ): BackgroundTask => {
    setTaskStatus(task, status, {
      error,
      persistFn: (t) => void persistTask?.(t),
      emitFn: emitTaskEvent,
    });
    if (!skipNotification) {
      notifyParentSession(task);
    }
    return task;
  };

  const outcome = task.lastPromptMessageID
    ? currentRunOutcome(messages, task.lastPromptMessageID)
    : task.resumeCount === 0
      ? lastMessageOutcome(messages)
      : undefined;

  if (outcome === "interrupted") {
    return finish("cancelled", "stopped manually");
  }

  if (outcome === "failed") {
    const idle = [...messages].reverse().find((message) => message.type === "idle");
    return finish("error", idle?.error?.message ?? "The task failed.");
  }

  if (outcome === "succeeded") {
    await captureTaskResult(task, getTaskMessages);
    return finish("completed");
  }

  // A completed assistant message can be a tool-call step in the agent loop.
  // Only the explicit idle outcome says the child run has ended.
  return task;
}

/**
 * Clear all tasks.
 *
 * Stops polling, aborts all running sessions, and clears the tasks Map.
 */
export function clearAllTasks(
  tasks: Map<string, BackgroundTask>,
  ctx: OpencodeClient,
  stopPolling: () => void
): void {
  stopPolling();

  for (const task of tasks.values()) {
    if (task.status === "running") {
  void ctx.session.interrupt({ sessionID: task.sessionID }).catch(() => {});
    }
  }

  tasks.clear();
}

/**
 * Reads a session's tool permission entries. OpenCode only records DENY entries
 * for the tools disabled via the launch `tools` map, so anything not denied is allowed.
 * Returns [] on failure (e.g. session gone).
 */
export async function getSessionPermissions(
  sessionID: string,
  ctx: OpencodeClient
): Promise<SessionPermission[] | null> {
  try {
    const result = await ctx.session.get({ sessionID });
    const permissions = result.permissions ?? [];
    return permissions.map((rule) => ({
      permission: rule.action,
      pattern: rule.resource,
      action: rule.effect,
    }));
  } catch {
    return null;
  }
}

/**
 * Check if a session exists.
 */
export async function checkSessionExists(
  sessionID: string,
  ctx: OpencodeClient
): Promise<boolean> {
  try {
    await ctx.session.get({ sessionID });
    return true;
  } catch {
    return false;
  }
}
