import type { SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  JsonlLineSplitter,
  type JsonObject,
  type RpcChildProcess,
  type RpcEvent,
  RpcProcess,
} from "../rpc.ts";

class FakeChildProcess extends EventEmitter implements RpcChildProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly receivedLines: string[] = [];
  readonly killSignals: (NodeJS.Signals | number | undefined)[] = [];
  autoExitOnKill = true;

  private readonly stdinSplitter = new JsonlLineSplitter();

  constructor(onCommand?: (command: { id: string; type: string }) => void) {
    super();

    this.stdin.on("data", (chunk: Buffer) => {
      this.stdinSplitter.push(chunk, (line) => {
        this.receivedLines.push(line);

        if (onCommand) {
          onCommand(JSON.parse(line));
        }
      });
    });
  }

  emitJson(record: JsonObject): void {
    this.stdout.write(`${JSON.stringify(record)}\n`);
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killSignals.push(signal);

    if (this.autoExitOnKill && this.exitCode === null) {
      this.exitCode = 0;
      this.emit("exit", 0, null);
    }

    return true;
  }

  crash(code: number, stderrText?: string): void {
    if (stderrText) this.stderr.write(stderrText);

    this.exitCode = code;
    this.emit("exit", code, null);
  }
}

describe("JsonlLineSplitter", () => {
  it("splits across chunk boundaries, strips CRLF, and preserves Unicode line separators", () => {
    const splitter = new JsonlLineSplitter();
    const lines: string[] = [];
    const withSeparator = '{"text":"a\u2028b\u2029c"}';

    splitter.push('{"a":1}\r\n', (line) => lines.push(line));
    splitter.push(withSeparator.slice(0, 10), (line) => lines.push(line));
    splitter.push(`${withSeparator.slice(10)}\n{"tail":true}`, (line) => lines.push(line));
    splitter.flush((line) => lines.push(line));

    expect(lines).toEqual(['{"a":1}', withSeparator, '{"tail":true}']);
  });
});

describe("RpcProcess", () => {
  it("correlates startup state, prompts, tool events, and final text", async () => {
    let spawnedCommand = "";
    let spawnedArgs: readonly string[] = [];

    const fake = new FakeChildProcess((command) => {
      if (command.type === "get_state") {
        fake.emitJson({
          id: command.id,
          type: "response",
          command: "get_state",
          success: true,
          data: { sessionId: "child-1", sessionFile: "/tmp/child-1.jsonl" },
        });
      }

      if (command.type === "prompt") {
        fake.emitJson({
          id: command.id,
          type: "response",
          command: "prompt",
          success: true,
          data: { disposition: "started" },
        });
      }

      if (command.type === "get_last_assistant_text") {
        fake.emitJson({
          id: command.id,
          type: "response",
          command: "get_last_assistant_text",
          success: true,
          data: { text: "All done" },
        });
      }
    });

    const client = new RpcProcess({
      args: ["--mode", "rpc"],
      spawnProcess: (command: string, args: readonly string[], _options: SpawnOptions) => {
        spawnedCommand = command;
        spawnedArgs = args;

        return fake;
      },
    });

    const events: RpcEvent[] = [];

    client.onEvent((event) => events.push(event));

    const state = await client.start();

    expect(spawnedCommand).toBe("pi");
    expect(spawnedArgs).toEqual(["--mode", "rpc"]);
    expect(state).toEqual({ sessionId: "child-1", sessionFile: "/tmp/child-1.jsonl" });

    const settledPromise = client.waitForSettled();
    const disposition = await client.prompt("Inspect files");

    expect(disposition).toBe("started");

    fake.emitJson({
      type: "tool_execution_start",
      toolCallId: "tc_1",
      toolName: "read",
      args: { path: "src/app.ts" },
    });
    fake.emitJson({
      type: "tool_execution_end",
      toolCallId: "tc_1",
      toolName: "read",
      isError: false,
    });
    fake.emitJson({ type: "agent_settled", aborted: false });

    const settled = await settledPromise;
    const text = await client.getLastAssistantText();

    expect(settled).toEqual({ aborted: false });
    expect(text).toBe("All done");
    expect(events).toEqual([
      {
        type: "tool_execution_start",
        toolCallId: "tc_1",
        toolName: "read",
        args: { path: "src/app.ts" },
      },
      { type: "tool_execution_end", toolCallId: "tc_1", toolName: "read", isError: false },
      { type: "agent_settled", aborted: false },
    ]);

    await client.stop();
    expect(fake.killSignals).toContain("SIGTERM");
  });

  it("captures assistant errors on message_end and rejects on unexpected crash with stderr", async () => {
    const fake = new FakeChildProcess((command) => {
      if (command.type === "get_state") {
        fake.emitJson({
          id: command.id,
          type: "response",
          command: "get_state",
          success: true,
          data: { sessionId: "child-2" },
        });
      }
    });

    const client = new RpcProcess({
      args: ["--mode", "rpc"],
      spawnProcess: () => fake,
    });

    await client.start();

    const wait1 = client.waitForSettled();

    fake.emitJson({
      type: "message_end",
      message: { role: "assistant", stopReason: "error", errorMessage: "rate limit" },
    });
    fake.emitJson({ type: "agent_settled", aborted: false });

    await expect(wait1).resolves.toEqual({ aborted: false, errorMessage: "rate limit" });

    const wait2 = client.waitForSettled();

    fake.crash(1, "boom stderr");

    await expect(wait2).rejects.toThrow("boom stderr");
  });

  it("sends abort and rejects when AbortSignal triggers during waitForSettled", async () => {
    const commands: string[] = [];

    const fake = new FakeChildProcess((command) => {
      commands.push(command.type);

      if (command.type === "get_state") {
        fake.emitJson({
          id: command.id,
          type: "response",
          command: "get_state",
          success: true,
          data: { sessionId: "child-3" },
        });
      }

      if (command.type === "abort") {
        fake.emitJson({
          id: command.id,
          type: "response",
          command: "abort",
          success: true,
        });
      }
    });

    const client = new RpcProcess({
      args: ["--mode", "rpc"],
      spawnProcess: () => fake,
    });

    await client.start();

    const controller = new AbortController();
    const wait = client.waitForSettled(controller.signal);

    controller.abort();

    await expect(wait).rejects.toThrow("aborted");
    expect(commands).toContain("abort");

    await client.stop();
  });
});
