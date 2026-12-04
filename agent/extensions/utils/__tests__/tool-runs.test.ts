import type {
  AssistantMessage,
  TextContent,
  ThinkingContent,
  ToolCall,
} from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { ToolRuns } from "../tool-runs.ts";

const call = (id: string): ToolCall => ({ type: "toolCall", id, name: "read", arguments: {} });

const text = (value: string): TextContent => ({ type: "text", text: value });

const thinking: ThinkingContent = { type: "thinking", thinking: "hmm" };

const assistant = (...content: AssistantMessage["content"]): AssistantMessage => ({
  role: "assistant",
  content,
  api: "anthropic-messages",
  provider: "anthropic",
  model: "test",
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: "toolUse",
  timestamp: 0,
});

describe("ToolRuns", () => {
  it("joins tool calls across silent assistant messages into one run", () => {
    const runs = new ToolRuns();

    runs.observe(assistant(call("a")));
    runs.observeResult("a", false);
    runs.observe(assistant(thinking, call("b"), call("c")));

    expect(runs.runOf("c")?.leaderId).toBe("a");
    expect(runs.runOf("a")?.calls.map((entry) => entry.id)).toEqual(["a", "b", "c"]);
  });

  it("starts a new run after visible text, a user message, or the end of the agent loop", () => {
    const runs = new ToolRuns();

    runs.observe(assistant(call("a")));
    runs.observe(assistant(text("Found it."), call("b")));
    runs.observe({ role: "user", content: "next", timestamp: 0 });
    runs.observe(assistant(call("c")));
    runs.endRun();
    runs.observe(assistant(text("  \n"), call("d")));

    expect(["a", "b", "c", "d"].map((id) => runs.runOf(id)?.leaderId)).toEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
    expect(["a", "b", "c", "d"].map((id) => runs.runOf(id)?.ended)).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect(runs.endRun()).toEqual([runs.runOf("d")]);
  });

  it("reports no change when the same streaming message is observed again", () => {
    const runs = new ToolRuns();
    const message = assistant(call("a"), call("b"));

    expect(runs.observe(message)).toHaveLength(1);
    expect(runs.observe(message)).toEqual([]);
  });

  it("keeps a run open when a streamed message with leading text is observed again", () => {
    const runs = new ToolRuns();
    const message = assistant(text("Looking."), call("a"));

    runs.observe(message);

    expect(runs.observe(message)).toEqual([]);
    expect(runs.runOf("a")?.ended).toBe(false);
  });

  it("records failures from tool results", () => {
    const runs = new ToolRuns();

    runs.observe(assistant(call("a"), call("b")));
    runs.observeResult("a", false);
    runs.observeResult("b", true);

    expect(runs.runOf("a")?.calls).toMatchObject([
      { finished: true, failed: false },
      { finished: true, failed: true },
    ]);
  });
});
