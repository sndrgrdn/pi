import { describe, expect, it } from "vitest";
import {
  buildChildArgs,
  buildChildEnv,
  type RpcClientHandle,
  SubagentManager,
  type SubagentRecord,
} from "../manager.ts";
import type { RpcEvent, RpcProcessOptions, SettledOutcome } from "../rpc.ts";

class FakeRpcClient implements RpcClientHandle {
  readonly options: RpcProcessOptions;
  readonly prompts: string[] = [];
  readonly steers: string[] = [];
  aborted = false;
  stopped = false;
  lastText: string | null = "done";

  private readonly listeners = new Set<(event: RpcEvent) => void>();
  private resolveSettled?: (outcome: SettledOutcome) => void;
  private rejectSettled?: (error: Error) => void;
  autoSettleText?: string;

  constructor(options: RpcProcessOptions) {
    this.options = options;
  }

  async start(): Promise<{ sessionId: string; sessionFile?: string }> {
    return { sessionId: "rpc-session" };
  }

  onEvent(listener: (event: RpcEvent) => void): () => void {
    this.listeners.add(listener);

    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: RpcEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  async prompt(message: string): Promise<string> {
    this.prompts.push(message);

    if (this.autoSettleText !== undefined) {
      const reply = this.autoSettleText;

      queueMicrotask(() => {
        this.lastText = reply;
        this.settle({ aborted: false });
      });
    }

    return "started";
  }

  async steer(message: string): Promise<string> {
    this.steers.push(message);

    return "queued";
  }

  async abort(): Promise<void> {
    this.aborted = true;
  }

  async getLastAssistantText(): Promise<string | null> {
    return this.lastText;
  }

  waitForSettled(): Promise<SettledOutcome> {
    return new Promise((resolve, reject) => {
      this.resolveSettled = resolve;
      this.rejectSettled = reject;
    });
  }

  settle(outcome: SettledOutcome = { aborted: false }): void {
    this.resolveSettled?.(outcome);
  }

  fail(error: Error): void {
    this.rejectSettled?.(error);
  }

  async stop(): Promise<void> {
    this.stopped = true;
  }
}

describe("buildChildArgs", () => {
  it("inherits parent model and thinking when no override is given", () => {
    const args = buildChildArgs({
      sessionFile: "/tmp/sa_1.jsonl",
      label: "Audit auth",
      readOnly: false,
      background: true,
      defaultModel: "google-ai-ultra/gemini-4-neon",
      defaultThinking: "high",
    });

    expect(args).toContain("--model");
    expect(args).toContain("google-ai-ultra/gemini-4-neon");
    expect(args).toContain("--thinking");
    expect(args).toContain("high");
    expect(args).not.toContain("--tools");
  });

  it("uses explicit model override without parent thinking and enables read-only tools", () => {
    const bgArgs = buildChildArgs({
      sessionFile: "/tmp/sa_2.jsonl",
      label: "Explore repo",
      readOnly: true,
      background: true,
      model: "anthropic/claude-fable-5-2:low",
      defaultModel: "google-ai-ultra/gemini-4-neon",
      defaultThinking: "high",
    });

    const syncArgs = buildChildArgs({
      sessionFile: "/tmp/sa_3.jsonl",
      label: "Explore sync",
      readOnly: true,
      background: false,
    });

    expect(bgArgs).toContain("anthropic/claude-fable-5-2:low");
    expect(bgArgs).not.toContain("--thinking");
    expect(bgArgs[bgArgs.indexOf("--tools") + 1]).toContain("contact_supervisor");
    expect(syncArgs[syncArgs.indexOf("--tools") + 1]).not.toContain("contact_supervisor");
  });
});

describe("buildChildEnv", () => {
  it("exposes intercom supervisor vars only for background children and strips stale vars", () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      PI_SUBAGENT_ORCHESTRATOR_TARGET: "stale",
    };

    const bgEnv = buildChildEnv({
      baseEnv,
      childId: "sa_1",
      readOnly: false,
      background: true,
      parentSessionId: "parent-123",
    });

    const syncEnv = buildChildEnv({
      baseEnv,
      childId: "sa_2",
      readOnly: false,
      background: false,
      parentSessionId: "parent-123",
    });

    expect(bgEnv.PI_SUBAGENT_CHILD).toBe("1");
    expect(bgEnv.PI_SUBAGENT_ORCHESTRATOR_TARGET).toBe("parent-123");
    expect(bgEnv.PI_SUBAGENT_RUN_ID).toBe("sa_1");
    expect(syncEnv.PI_SUBAGENT_CHILD).toBe("1");
    expect(syncEnv.PI_SUBAGENT_ORCHESTRATOR_TARGET).toBeUndefined();
    expect(syncEnv.PI_SUBAGENT_RUN_ID).toBeUndefined();
  });
});

describe("SubagentManager", () => {
  it("runs background subagents, tracks live tools, steers while running, and delivers completion", async () => {
    const clients: FakeRpcClient[] = [];
    const completed: SubagentRecord[] = [];
    let clock = 1_000;

    const manager = new SubagentManager({
      createClient: (options) => {
        const client = new FakeRpcClient(options);

        clients.push(client);

        return client;
      },
      now: () => clock,
      generateId: () => "sa_bg1",
      ensureDir: () => {},
      baseEnv: { PATH: "/usr/bin" },
      onBackgroundComplete: (record) => completed.push(record),
    });

    const launchResult = await manager.launch({
      task: "Review auth",
      label: "Review auth",
      background: true,
      readOnly: true,
      cwd: "/repo",
      parentSessionId: "parent-1",
      parentSessionFile: "/sessions/parent.jsonl",
    });

    expect(launchResult).toEqual({
      sessionId: "sa_bg1",
      label: "Review auth",
      status: "running",
    });
    expect(clients).toHaveLength(1);
    expect(clients[0]?.prompts).toEqual(["Review auth"]);

    clients[0]?.emit({
      type: "tool_execution_start",
      toolCallId: "tc_1",
      toolName: "read",
      args: { path: "src/auth.ts" },
    });

    expect(manager.running()[0]).toMatchObject({
      id: "sa_bg1",
      currentTool: "Read src/auth.ts",
      toolCount: 1,
    });

    const steerResult = await manager.launch({
      task: "Also check refresh tokens",
      sessionId: "sa_bg1",
      background: true,
      readOnly: true,
      cwd: "/repo",
    });

    expect(steerResult.status).toBe("running");
    expect(clients).toHaveLength(1);
    expect(clients[0]?.steers).toEqual(["Also check refresh tokens"]);

    clock = 4_000;
    clients[0]!.lastText = "Looks clean";
    clients[0]?.settle({ aborted: false });

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      id: "sa_bg1",
      status: "completed",
      output: "Looks clean",
      toolCount: 1,
      endedAt: 4_000,
    });
    expect(clients[0]?.stopped).toBe(true);
  });

  it("awaits synchronous launches and reopens the saved session on follow-up", async () => {
    const clients: FakeRpcClient[] = [];

    const manager = new SubagentManager({
      createClient: (options) => {
        const client = new FakeRpcClient(options);

        clients.push(client);
        client.autoSettleText = `reply-${clients.length}`;

        return client;
      },
      generateId: () => "sa_sync1",
      ensureDir: () => {},
      baseEnv: {},
    });

    const first = await manager.launch({
      task: "Step 1",
      label: "Worker",
      background: false,
      readOnly: false,
      cwd: "/repo",
      parentSessionFile: "/sessions/parent.jsonl",
    });

    const second = await manager.launch({
      task: "Step 2",
      sessionId: first.sessionId,
      background: false,
      readOnly: false,
      cwd: "/repo",
    });

    expect(first).toEqual({
      sessionId: "sa_sync1",
      label: "Worker",
      status: "completed",
      output: "reply-1",
    });
    expect(second).toEqual({
      sessionId: "sa_sync1",
      label: "Worker",
      status: "completed",
      output: "reply-2",
    });
    expect(clients).toHaveLength(2);
    expect(clients[0]?.options.args).toContain("/sessions/subagents/sa_sync1.jsonl");
    expect(clients[1]?.options.args).toContain("/sessions/subagents/sa_sync1.jsonl");
  });

  it("cancels running children silently without emitting background completion", async () => {
    const clients: FakeRpcClient[] = [];
    const completed: SubagentRecord[] = [];

    const manager = new SubagentManager({
      createClient: (options) => {
        const client = new FakeRpcClient(options);

        clients.push(client);

        return client;
      },
      generateId: () => "sa_cancel1",
      ensureDir: () => {},
      baseEnv: {},
      onBackgroundComplete: (record) => completed.push(record),
    });

    await manager.launch({
      task: "Long task",
      label: "Long task",
      background: true,
      readOnly: false,
      cwd: "/repo",
    });

    const outcomes = await manager.cancel(["sa_cancel1", "sa_missing"]);

    expect(outcomes).toEqual([
      { sessionId: "sa_cancel1", status: "cancelled" },
      { sessionId: "sa_missing", status: "not_found" },
    ]);
    expect(clients[0]?.aborted).toBe(true);
    expect(clients[0]?.stopped).toBe(true);

    clients[0]?.settle({ aborted: true });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(completed).toEqual([]);

    const secondCancel = await manager.cancel(["sa_cancel1"]);

    expect(secondCancel).toEqual([{ sessionId: "sa_cancel1", status: "already_finished" }]);
  });
});
