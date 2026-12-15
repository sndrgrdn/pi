import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { formatToolActivity } from "./render.ts";
import { type RpcEvent, RpcProcess, type RpcProcessOptions, type SettledOutcome } from "./rpc.ts";

export type SubagentStatus = "running" | "completed" | "failed" | "cancelled";

export interface SubagentRecord {
  id: string;
  label: string;
  readOnly: boolean;
  background: boolean;
  cwd: string;
  model?: string;
  thinking?: string;
  sessionFile: string;
  status: SubagentStatus;
  startedAt: number;
  endedAt?: number;
  currentTool?: string;
  toolCount: number;
  output?: string;
  error?: string;
}

export interface SubagentLaunchInput {
  task: string;
  label?: string;
  sessionId?: string;
  background: boolean;
  readOnly: boolean;
  cwd: string;
  model?: string;
  defaultModel?: string;
  defaultThinking?: string;
  parentSessionId?: string;
  parentSessionFile?: string;
  signal?: AbortSignal;
}

export interface SubagentLaunchResult {
  sessionId: string;
  label: string;
  status: SubagentStatus;
  output?: string;
  error?: string;
}

export type CancelOutcome = {
  sessionId: string;
  status: "cancelled" | "already_finished" | "not_found";
};

export interface RpcClientHandle {
  start(): Promise<{ sessionId: string; sessionFile?: string }>;
  onEvent(listener: (event: RpcEvent) => void): () => void;
  prompt(message: string, streamingBehavior?: "steer" | "followUp"): Promise<string>;
  steer(message: string): Promise<string>;
  abort(): Promise<void>;
  getLastAssistantText(): Promise<string | null>;
  waitForSettled(signal?: AbortSignal): Promise<SettledOutcome>;
  stop(): Promise<void>;
}

export interface SubagentManagerOptions {
  createClient?: (options: RpcProcessOptions) => RpcClientHandle;
  now?: () => number;
  generateId?: () => string;
  ensureDir?: (path: string) => void;
  baseEnv?: NodeJS.ProcessEnv;
  onChange?: () => void;
  onBackgroundComplete?: (record: SubagentRecord) => void;
}

interface ManagedEntry {
  record: SubagentRecord;
  client?: RpcClientHandle;
  activeRun?: Promise<SubagentRecord>;
  cancelled: boolean;
  activeToolCallId?: string;
}

const readOnlyTools = "read,grep,find,ls,webfetch,websearch,codemode";

const readOnlyBackgroundTools = `${readOnlyTools},contact_supervisor`;

export function buildSubagentSystemPrompt(options: {
  background: boolean;
  readOnly: boolean;
}): string {
  const lines = [
    "You are a subagent spawned by a parent Pi session. Complete the assigned task directly using your tools and return a clear, concise result with relevant file paths.",
  ];

  if (options.readOnly) {
    lines.push("You are running in read-only mode. Do not modify files or system state.");
  }

  if (options.background) {
    lines.push(
      'If you are blocked on an ambiguity or need a decision before continuing, call contact_supervisor with reason "need_decision" (or "interview_request" for multiple questions) and wait for the reply. Do not use contact_supervisor for routine completion.',
    );
  } else {
    lines.push(
      "Your parent is waiting synchronously for your response. Do not call intercom to ask the parent questions; if blocked, return the blocker and your findings clearly.",
    );
  }

  return lines.join("\n");
}

export function buildChildArgs(options: {
  sessionFile: string;
  label: string;
  readOnly: boolean;
  background: boolean;
  model?: string;
  defaultModel?: string;
  defaultThinking?: string;
}): string[] {
  const args = ["--mode", "rpc", "--session", options.sessionFile, "--name", options.label];

  if (options.model) {
    args.push("--model", options.model);
  } else if (options.defaultModel) {
    args.push("--model", options.defaultModel);

    if (options.defaultThinking) {
      args.push("--thinking", options.defaultThinking);
    }
  }

  if (options.readOnly) {
    args.push("--tools", options.background ? readOnlyBackgroundTools : readOnlyTools);
  }

  args.push(
    "--append-system-prompt",
    buildSubagentSystemPrompt({ background: options.background, readOnly: options.readOnly }),
  );

  return args;
}

export function buildChildEnv(options: {
  baseEnv: NodeJS.ProcessEnv;
  childId: string;
  readOnly: boolean;
  background: boolean;
  parentSessionId?: string;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(options.baseEnv)) {
    if (key.startsWith("PI_SUBAGENT_")) continue;
    env[key] = value;
  }

  env.PI_SUBAGENT_CHILD = "1";

  if (options.background && options.parentSessionId) {
    env.PI_SUBAGENT_ORCHESTRATOR_TARGET = options.parentSessionId;
    env.PI_SUBAGENT_ORCHESTRATOR_SESSION_ID = options.parentSessionId;
    env.PI_SUBAGENT_RUN_ID = options.childId;
    env.PI_SUBAGENT_CHILD_AGENT = options.readOnly ? "explore" : "general";
    env.PI_SUBAGENT_CHILD_INDEX = "0";
  }

  return env;
}

export function resolveChildSessionFile(id: string, parentSessionFile?: string): string {
  if (parentSessionFile) {
    return join(dirname(parentSessionFile), "subagents", `${id}.jsonl`);
  }

  return join(tmpdir(), "pi-subagents", `${id}.jsonl`);
}

function toLaunchResult(record: SubagentRecord): SubagentLaunchResult {
  const result: SubagentLaunchResult = {
    sessionId: record.id,
    label: record.label,
    status: record.status,
  };

  if (record.output !== undefined) result.output = record.output;

  if (record.error !== undefined) result.error = record.error;

  return result;
}

export class SubagentManager {
  private readonly entries = new Map<string, ManagedEntry>();
  private readonly createClient: (options: RpcProcessOptions) => RpcClientHandle;
  private readonly now: () => number;
  private readonly generateId: () => string;
  private readonly ensureDir: (path: string) => void;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly onChange?: () => void;
  private readonly onBackgroundComplete?: (record: SubagentRecord) => void;

  private shuttingDown = false;

  constructor(options: SubagentManagerOptions = {}) {
    this.createClient = options.createClient ?? ((opts) => new RpcProcess(opts));
    this.now = options.now ?? Date.now;
    this.generateId = options.generateId ?? (() => `sa_${randomUUID().slice(0, 8)}`);
    this.ensureDir = options.ensureDir ?? ((dir) => mkdirSync(dir, { recursive: true }));
    this.baseEnv = options.baseEnv ?? process.env;
    this.onChange = options.onChange;
    this.onBackgroundComplete = options.onBackgroundComplete;
  }

  list(): SubagentRecord[] {
    return [...this.entries.values()].map((entry) => ({ ...entry.record }));
  }

  running(): SubagentRecord[] {
    const active: SubagentRecord[] = [];

    for (const entry of this.entries.values()) {
      if (entry.record.status === "running") active.push({ ...entry.record });
    }

    return active;
  }

  get(sessionId: string): SubagentRecord | undefined {
    const entry = this.entries.get(sessionId);

    return entry ? { ...entry.record } : undefined;
  }

  async launch(input: SubagentLaunchInput): Promise<SubagentLaunchResult> {
    if (this.shuttingDown) {
      throw new Error("Subagent manager is shutting down");
    }

    if (input.sessionId) {
      return this.continueExisting(input.sessionId, input);
    }

    const id = this.generateId();
    const label = input.label?.trim() || "Subagent";
    const sessionFile = resolveChildSessionFile(id, input.parentSessionFile);

    this.ensureDir(dirname(sessionFile));

    const record: SubagentRecord = {
      id,
      label,
      readOnly: input.readOnly,
      background: input.background,
      cwd: input.cwd,
      sessionFile,
      status: "running",
      startedAt: this.now(),
      toolCount: 0,
    };

    if (input.model) record.model = input.model;
    else if (input.defaultModel) record.model = input.defaultModel;

    if (!input.model && input.defaultThinking) record.thinking = input.defaultThinking;

    const entry: ManagedEntry = {
      record,
      cancelled: false,
    };

    this.entries.set(id, entry);

    return this.startRun(entry, input);
  }

  async cancel(sessionIds: readonly string[]): Promise<CancelOutcome[]> {
    const outcomes: CancelOutcome[] = [];
    const uniqueIds = [...new Set(sessionIds)];

    for (const sessionId of uniqueIds) {
      const entry = this.entries.get(sessionId);

      if (!entry) {
        outcomes.push({ sessionId, status: "not_found" });
        continue;
      }

      if (entry.record.status !== "running") {
        outcomes.push({ sessionId, status: "already_finished" });
        continue;
      }

      await this.abortEntry(entry);
      outcomes.push({ sessionId, status: "cancelled" });
    }

    return outcomes;
  }

  async cancelAll(): Promise<CancelOutcome[]> {
    const runningIds = this.running().map((record) => record.id);

    return this.cancel(runningIds);
  }

  async reset(): Promise<void> {
    await this.stopAllEntries();
    this.entries.clear();
    this.onChange?.();
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    await this.stopAllEntries();
    this.onChange?.();
  }

  private async stopAllEntries(): Promise<void> {
    const stops: Promise<void>[] = [];

    for (const entry of this.entries.values()) {
      entry.cancelled = true;

      if (entry.client) {
        const client = entry.client;

        entry.client = undefined;
        stops.push(client.stop().catch(() => {}));
      }

      if (entry.record.status === "running") {
        entry.record.status = "cancelled";
        entry.record.endedAt = this.now();
        entry.record.currentTool = undefined;
      }
    }

    await Promise.allSettled(stops);
  }

  private async continueExisting(
    sessionId: string,
    input: SubagentLaunchInput,
  ): Promise<SubagentLaunchResult> {
    const entry = this.entries.get(sessionId);

    if (!entry) {
      throw new Error(`Unknown subagent sessionId: ${sessionId}`);
    }

    if (entry.record.status === "running" && entry.client && entry.activeRun) {
      await entry.client.steer(input.task);

      if (input.background) {
        return {
          sessionId: entry.record.id,
          label: entry.record.label,
          status: "running",
        };
      }

      const settled = await this.awaitWithSignal(entry, input.signal);

      return toLaunchResult(settled);
    }

    entry.cancelled = false;
    entry.record.status = "running";
    entry.record.background = input.background;
    entry.record.startedAt = this.now();
    entry.record.endedAt = undefined;
    entry.record.currentTool = undefined;
    entry.record.error = undefined;

    if (input.label?.trim()) entry.record.label = input.label.trim();

    if (input.model) {
      entry.record.model = input.model;
      entry.record.thinking = undefined;
    }

    return this.startRun(entry, {
      ...input,
      readOnly: entry.record.readOnly,
      cwd: entry.record.cwd,
      model: input.model ?? entry.record.model,
      defaultThinking: entry.record.thinking,
    });
  }

  private async startRun(
    entry: ManagedEntry,
    input: SubagentLaunchInput,
  ): Promise<SubagentLaunchResult> {
    const args = buildChildArgs({
      sessionFile: entry.record.sessionFile,
      label: entry.record.label,
      readOnly: entry.record.readOnly,
      background: input.background,
      model: input.model,
      defaultModel: input.defaultModel,
      defaultThinking: input.defaultThinking,
    });

    const env = buildChildEnv({
      baseEnv: this.baseEnv,
      childId: entry.record.id,
      readOnly: entry.record.readOnly,
      background: input.background,
      parentSessionId: input.parentSessionId,
    });

    const client = this.createClient({
      args,
      cwd: entry.record.cwd,
      env,
    });

    entry.client = client;
    this.onChange?.();

    const unsubscribe = client.onEvent((event) => this.handleEvent(entry, event));

    try {
      await client.start();

      const waitPromise = client.waitForSettled(input.background ? undefined : input.signal);
      const disposition = await client.prompt(input.task);

      if (disposition === "handled") {
        unsubscribe();
        await client.stop();
        entry.client = undefined;
        entry.record.status = "completed";
        entry.record.endedAt = this.now();
        entry.record.output = "";
        this.onChange?.();

        return toLaunchResult(entry.record);
      }

      const runPromise = this.finishRun(entry, client, waitPromise, unsubscribe, input.background);

      entry.activeRun = runPromise;

      if (input.background) {
        void runPromise;

        return {
          sessionId: entry.record.id,
          label: entry.record.label,
          status: "running",
        };
      }

      const finalRecord = await this.awaitWithSignal(entry, input.signal);

      return toLaunchResult(finalRecord);
    } catch (error) {
      unsubscribe();
      entry.client = undefined;
      await client.stop().catch(() => {});

      const message = error instanceof Error ? error.message : String(error);

      entry.record.status = entry.cancelled ? "cancelled" : "failed";
      entry.record.endedAt = this.now();
      entry.record.currentTool = undefined;
      entry.record.error = message;
      this.onChange?.();

      throw error;
    }
  }

  private async finishRun(
    entry: ManagedEntry,
    client: RpcClientHandle,
    waitPromise: Promise<SettledOutcome>,
    unsubscribe: () => void,
    background: boolean,
  ): Promise<SubagentRecord> {
    try {
      const outcome = await waitPromise;
      const text = await client.getLastAssistantText().catch(() => null);

      if (entry.cancelled || outcome.aborted) {
        entry.record.status = "cancelled";
        entry.record.output = text ?? undefined;
      } else if (outcome.errorMessage) {
        entry.record.status = "failed";
        entry.record.error = outcome.errorMessage;
        entry.record.output = text ?? undefined;
      } else {
        entry.record.status = "completed";
        entry.record.output = text ?? "";
      }
    } catch (error) {
      if (entry.cancelled) {
        entry.record.status = "cancelled";
      } else {
        entry.record.status = "failed";
        entry.record.error = error instanceof Error ? error.message : String(error);
      }
    } finally {
      unsubscribe();
      entry.activeRun = undefined;
      entry.activeToolCallId = undefined;
      entry.record.currentTool = undefined;
      entry.record.endedAt = this.now();

      if (entry.client === client) {
        entry.client = undefined;
      }

      await client.stop().catch(() => {});
      this.onChange?.();
    }

    const snapshot: SubagentRecord = { ...entry.record };

    if (background && !entry.cancelled && !this.shuttingDown) {
      this.onBackgroundComplete?.(snapshot);
    }

    return snapshot;
  }

  private async awaitWithSignal(
    entry: ManagedEntry,
    signal?: AbortSignal,
  ): Promise<SubagentRecord> {
    const run = entry.activeRun;

    if (!run) return { ...entry.record };

    if (!signal) return run;

    if (signal.aborted) {
      await this.abortEntry(entry);

      return { ...entry.record };
    }

    const onAbort = () => {
      void this.abortEntry(entry);
    };

    signal.addEventListener("abort", onAbort, { once: true });

    try {
      return await run;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  private async abortEntry(entry: ManagedEntry): Promise<void> {
    entry.cancelled = true;
    entry.record.status = "cancelled";
    entry.record.endedAt = this.now();
    entry.record.currentTool = undefined;
    this.onChange?.();

    const client = entry.client;

    if (!client) return;

    await client.abort().catch(() => {});
    await client.stop().catch(() => {});
  }

  private handleEvent(entry: ManagedEntry, event: RpcEvent): void {
    if (event.type === "tool_execution_start") {
      entry.record.toolCount += 1;
      entry.activeToolCallId = event.toolCallId;
      entry.record.currentTool = formatToolActivity(event.toolName, event.args);
      this.onChange?.();

      return;
    }

    if (event.type === "tool_execution_end") {
      if (entry.activeToolCallId === event.toolCallId) {
        entry.activeToolCallId = undefined;
        entry.record.currentTool = undefined;
        this.onChange?.();
      }
    }
  }
}
