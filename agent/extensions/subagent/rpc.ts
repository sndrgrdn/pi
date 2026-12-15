import { type SpawnOptions, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { Option } from "effect";
import * as Schema from "effect/Schema";

const maxStderrChars = 16_384;

const commandTimeoutMs = 30_000;

const stopGraceMs = 2_000;

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type JsonObject = { [key: string]: JsonValue };

export interface ToolActivityFields {
  description?: string;
  command?: string;
  path?: string;
  file_path?: string;
  pattern?: string;
  url?: string;
  query?: string;
  reason?: string;
}

export interface RpcCommand {
  id?: string;
  type: string;
  message?: string;
  streamingBehavior?: "steer" | "followUp";
  name?: string;
}

export type RpcEvent =
  | { type: "agent_start" }
  | { type: "agent_settled"; aborted: boolean }
  | { type: "tool_execution_start"; toolCallId: string; toolName: string; args: ToolActivityFields }
  | { type: "tool_execution_end"; toolCallId: string; toolName: string; isError: boolean }
  | { type: "assistant_error"; errorMessage: string };

export interface SettledOutcome {
  aborted: boolean;
  errorMessage?: string;
}

export interface RpcChildProcess {
  stdin: Writable | null;
  stdout: Readable | null;
  stderr: Readable | null;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: "error", listener: (error: Error) => void): this;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
}

export type SpawnProcess = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => RpcChildProcess;

export interface RpcProcessOptions {
  command?: string;
  args: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  spawnProcess?: SpawnProcess;
  startupTimeoutMs?: number;
  stopGraceMs?: number;
}

const toolActivitySchema = Schema.Struct({
  description: Schema.optional(Schema.String),
  command: Schema.optional(Schema.String),
  path: Schema.optional(Schema.String),
  file_path: Schema.optional(Schema.String),
  pattern: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  query: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
});

const decodeResponse = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("response"),
    id: Schema.optional(Schema.String),
    command: Schema.String,
    success: Schema.Boolean,
    error: Schema.optional(Schema.String),
    data: Schema.optional(Schema.Json),
  }),
);

const decodeAgentStart = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("agent_start"),
  }),
);

const decodeAgentSettled = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("agent_settled"),
    aborted: Schema.optional(Schema.Boolean),
  }),
);

const decodeToolStart = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("tool_execution_start"),
    toolCallId: Schema.String,
    toolName: Schema.String,
    args: Schema.optional(toolActivitySchema),
  }),
);

const decodeToolEnd = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("tool_execution_end"),
    toolCallId: Schema.String,
    toolName: Schema.String,
    isError: Schema.optional(Schema.Boolean),
  }),
);

const decodeMessageEnd = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("message_end"),
    message: Schema.Struct({
      role: Schema.Literal("assistant"),
      stopReason: Schema.optional(Schema.String),
      errorMessage: Schema.optional(Schema.String),
    }),
  }),
);

const decodeTextData = Schema.decodeUnknownOption(
  Schema.Struct({
    text: Schema.NullOr(Schema.String),
  }),
);

const decodeDispositionData = Schema.decodeUnknownOption(
  Schema.Struct({
    disposition: Schema.String,
  }),
);

const decodeStateData = Schema.decodeUnknownOption(
  Schema.Struct({
    sessionId: Schema.String,
    sessionFile: Schema.optional(Schema.String),
  }),
);

interface PendingRequest {
  resolve: (data: Schema.Json | undefined) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class JsonlLineSplitter {
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";

  push(chunk: Buffer | string, onLine: (line: string) => void): void {
    this.buffer += Buffer.isBuffer(chunk) ? this.decoder.write(chunk) : chunk;

    let newlineIndex = this.buffer.indexOf("\n");

    while (newlineIndex !== -1) {
      const raw = this.buffer.slice(0, newlineIndex);
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;

      this.buffer = this.buffer.slice(newlineIndex + 1);

      if (line.length > 0) onLine(line);

      newlineIndex = this.buffer.indexOf("\n");
    }
  }

  flush(onLine: (line: string) => void): void {
    this.buffer += this.decoder.end();

    if (this.buffer.length > 0) {
      const line = this.buffer.endsWith("\r") ? this.buffer.slice(0, -1) : this.buffer;

      this.buffer = "";

      if (line.length > 0) onLine(line);
    }
  }
}

export class RpcProcess {
  private readonly options: RpcProcessOptions;
  private readonly listeners = new Set<(event: RpcEvent) => void>();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly exitListeners = new Set<(error: Error) => void>();
  private readonly splitter = new JsonlLineSplitter();

  private child: RpcChildProcess | undefined;
  private nextRequestId = 0;
  private stderrBuffer = "";
  private exitError: Error | undefined;
  private stopping = false;
  private stoppedPromise: Promise<void> | undefined;

  constructor(options: RpcProcessOptions) {
    this.options = options;
  }

  getStderr(): string {
    return this.stderrBuffer;
  }

  onEvent(listener: (event: RpcEvent) => void): () => void {
    this.listeners.add(listener);

    return () => {
      this.listeners.delete(listener);
    };
  }

  async start(): Promise<{ sessionId: string; sessionFile?: string }> {
    if (this.child) throw new Error("RPC process already started");

    const command = this.options.command ?? "pi";
    const spawnFn: SpawnProcess = this.options.spawnProcess ?? spawn;

    const child = spawnFn(command, [...this.options.args], {
      cwd: this.options.cwd,
      env: this.options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child = child;
    this.exitError = undefined;
    this.stopping = false;

    child.stdout?.on("data", (chunk: Buffer) => {
      this.splitter.push(chunk, (line) => this.handleLine(line));
    });

    child.stdout?.on("end", () => {
      this.splitter.flush((line) => this.handleLine(line));
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      this.appendStderr(chunk.toString("utf8"));
    });

    child.once("error", (error) => {
      this.handleExit(new Error(`Subagent process error: ${error.message}${this.stderrSuffix()}`));
    });

    child.once("exit", (code, signal) => {
      this.handleExit(
        new Error(
          `Subagent exited unexpectedly (code=${String(code)}, signal=${String(signal)})${this.stderrSuffix()}`,
        ),
      );
    });

    child.stdin?.on("error", (error) => {
      if (this.stopping) return;

      this.handleExit(new Error(`Subagent stdin error: ${error.message}${this.stderrSuffix()}`));
    });

    const data = await this.send(
      { type: "get_state" },
      this.options.startupTimeoutMs ?? commandTimeoutMs,
    );

    const state = Option.getOrUndefined(decodeStateData(data));

    if (!state) {
      await this.stop();
      throw new Error("Subagent get_state response was missing sessionId");
    }

    return state;
  }

  async prompt(message: string, streamingBehavior?: "steer" | "followUp"): Promise<string> {
    const command: RpcCommand = { type: "prompt", message };

    if (streamingBehavior) command.streamingBehavior = streamingBehavior;

    const data = await this.send(command);
    const parsed = Option.getOrUndefined(decodeDispositionData(data));

    return parsed?.disposition ?? "started";
  }

  async steer(message: string): Promise<string> {
    const data = await this.send({ type: "steer", message });
    const parsed = Option.getOrUndefined(decodeDispositionData(data));

    return parsed?.disposition ?? "queued";
  }

  async abort(): Promise<void> {
    await this.send({ type: "abort" });
  }

  async getLastAssistantText(): Promise<string | null> {
    const data = await this.send({ type: "get_last_assistant_text" });
    const parsed = Option.getOrUndefined(decodeTextData(data));

    return parsed ? parsed.text : null;
  }

  waitForSettled(signal?: AbortSignal): Promise<SettledOutcome> {
    if (this.exitError) return Promise.reject(this.exitError);

    if (signal?.aborted) return Promise.reject(new Error("Subagent run aborted"));

    return new Promise<SettledOutcome>((resolve, reject) => {
      let lastErrorMessage: string | undefined;

      const cleanup = () => {
        unsubscribe();
        this.exitListeners.delete(onExit);
        signal?.removeEventListener("abort", onAbort);
      };

      const onExit = (error: Error) => {
        cleanup();
        reject(error);
      };

      const onAbort = () => {
        cleanup();
        void this.abort().catch(() => {});
        reject(new Error("Subagent run aborted"));
      };

      const unsubscribe = this.onEvent((event) => {
        if (event.type === "assistant_error") {
          lastErrorMessage = event.errorMessage;

          return;
        }

        if (event.type === "agent_settled") {
          cleanup();

          const outcome: SettledOutcome = { aborted: event.aborted };

          if (lastErrorMessage) outcome.errorMessage = lastErrorMessage;

          resolve(outcome);
        }
      });

      this.exitListeners.add(onExit);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  stop(): Promise<void> {
    if (this.stoppedPromise) return this.stoppedPromise;

    const child = this.child;

    if (!child || child.exitCode !== null || child.signalCode !== null) {
      this.stopping = true;
      this.rejectPending(new Error("Subagent stopped"));
      this.child = undefined;
      this.stoppedPromise = Promise.resolve();

      return this.stoppedPromise;
    }

    this.stopping = true;
    this.rejectPending(new Error("Subagent stopped"));

    const graceMs = this.options.stopGraceMs ?? stopGraceMs;

    this.stoppedPromise = new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(killTimer);
        this.child = undefined;
        resolve();
      };

      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}

        done();
      }, graceMs).unref();

      child.once("exit", done);

      try {
        child.stdin?.end();
      } catch {}

      try {
        child.kill("SIGTERM");
      } catch {
        done();
      }
    });

    return this.stoppedPromise;
  }

  private appendStderr(chunk: string): void {
    this.stderrBuffer += chunk;

    if (this.stderrBuffer.length > maxStderrChars) {
      this.stderrBuffer = this.stderrBuffer.slice(this.stderrBuffer.length - maxStderrChars);
    }
  }

  private stderrSuffix(): string {
    const trimmed = this.stderrBuffer.trim();

    return trimmed ? `\n${trimmed}` : "";
  }

  private send(
    command: RpcCommand,
    timeoutMs = commandTimeoutMs,
  ): Promise<Schema.Json | undefined> {
    const child = this.child;
    const stdin = child?.stdin;

    if (!child || !stdin) return Promise.reject(new Error("Subagent process is not running"));

    if (this.exitError) return Promise.reject(this.exitError);

    if (stdin.destroyed || !stdin.writable) {
      return Promise.reject(new Error(`Subagent stdin is closed${this.stderrSuffix()}`));
    }

    const id = `req_${++this.nextRequestId}`;
    const payload = `${JSON.stringify({ ...command, id })}\n`;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout waiting for RPC ${command.type}${this.stderrSuffix()}`));
      }, timeoutMs).unref();

      this.pending.set(id, { resolve, reject, timer });

      stdin.write(payload, (error) => {
        if (!error) return;

        const entry = this.pending.get(id);

        if (!entry) return;

        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(error);
      });
    });
  }

  private handleLine(line: string): void {
    let parsed: JsonValue;

    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }

    const response = Option.getOrUndefined(decodeResponse(parsed));

    if (response) {
      if (!response.id) return;

      const entry = this.pending.get(response.id);

      if (!entry) return;

      clearTimeout(entry.timer);
      this.pending.delete(response.id);

      if (response.success) entry.resolve(response.data);
      else entry.reject(new Error(response.error ?? `RPC ${response.command} failed`));

      return;
    }

    const agentSettled = Option.getOrUndefined(decodeAgentSettled(parsed));

    if (agentSettled) {
      this.emit({ type: "agent_settled", aborted: agentSettled.aborted ?? false });

      return;
    }

    const agentStart = Option.getOrUndefined(decodeAgentStart(parsed));

    if (agentStart) {
      this.emit({ type: "agent_start" });

      return;
    }

    const toolStart = Option.getOrUndefined(decodeToolStart(parsed));

    if (toolStart) {
      this.emit({
        type: "tool_execution_start",
        toolCallId: toolStart.toolCallId,
        toolName: toolStart.toolName,
        args: toolStart.args ?? {},
      });

      return;
    }

    const toolEnd = Option.getOrUndefined(decodeToolEnd(parsed));

    if (toolEnd) {
      this.emit({
        type: "tool_execution_end",
        toolCallId: toolEnd.toolCallId,
        toolName: toolEnd.toolName,
        isError: toolEnd.isError ?? false,
      });

      return;
    }

    const messageEnd = Option.getOrUndefined(decodeMessageEnd(parsed));

    if (messageEnd && messageEnd.message.stopReason === "error") {
      const errorMessage = messageEnd.message.errorMessage ?? "Assistant turn ended with error";

      this.emit({ type: "assistant_error", errorMessage });
    }
  }

  private emit(event: RpcEvent): void {
    const snapshot = Array.from(this.listeners);

    for (const listener of snapshot) {
      listener(event);
    }
  }

  private handleExit(error: Error): void {
    if (this.exitError) return;

    this.exitError = error;
    this.rejectPending(error);

    if (!this.stopping) {
      const snapshot = Array.from(this.exitListeners);

      for (const listener of snapshot) {
        listener(error);
      }
    }

    this.exitListeners.clear();
  }

  private rejectPending(error: Error): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }

    this.pending.clear();
  }
}
