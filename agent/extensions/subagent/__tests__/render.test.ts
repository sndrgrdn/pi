import { describe, expect, it } from "vitest";
import type { SubagentRecord } from "../manager.ts";
import {
  formatElapsed,
  formatToolActivity,
  renderRunningRow,
  renderSubagentResultMessage,
} from "../render.ts";

const plainTheme = {
  fg: (_color: string, text: string) => text,
  italic: (text: string) => text,
  bold: (text: string) => text,
};

describe("subagent render helpers", () => {
  it("formats elapsed durations concisely", () => {
    expect(formatElapsed(0)).toBe("0s");
    expect(formatElapsed(14_200)).toBe("14s");
    expect(formatElapsed(60_000)).toBe("1m");
    expect(formatElapsed(75_000)).toBe("1m 15s");
  });

  it("formats tool activity labels cleanly", () => {
    expect(formatToolActivity("read", { path: "src/index.ts" })).toBe("Read src/index.ts");
    expect(formatToolActivity("bash", { description: "Run tests" })).toBe("$ Run tests");
    expect(formatToolActivity("grep", { pattern: "TODO" })).toBe('Grep "TODO"');
    expect(formatToolActivity("contact_supervisor", { reason: "need_decision" })).toBe(
      "Waiting for supervisor",
    );
  });

  it("renders a single compact running row with current tool or thinking state", () => {
    const record: SubagentRecord = {
      id: "sa_1",
      label: "Review auth",
      readOnly: true,
      background: true,
      cwd: "/repo",
      sessionFile: "/tmp/sa_1.jsonl",
      status: "running",
      startedAt: 0,
      currentTool: "Read src/auth.ts",
      toolCount: 2,
    };

    const withTool = renderRunningRow(record, plainTheme, 14_000);

    expect(withTool).toContain("Review auth [read-only]");
    expect(withTool).toContain("Read src/auth.ts");
    expect(withTool).toContain("14s");

    const thinking = renderRunningRow({ ...record, currentTool: undefined }, plainTheme, 3_000);

    expect(thinking).toContain("Thinking…");
  });

  it("renders collapsed and expanded background result messages", () => {
    const message = {
      role: "custom" as const,
      customType: "subagent-result",
      content: "<subagent-result>All good</subagent-result>",
      display: true,
      timestamp: 0,
      details: {
        sessionId: "sa_1",
        label: "Review auth",
        status: "completed" as const,
        durationMs: 28_000,
        toolCount: 4,
        output: "All checks passed.",
      },
    };

    const collapsed = renderSubagentResultMessage(message, false, plainTheme)
      .render(100)
      .join("\n");

    const expanded = renderSubagentResultMessage(message, true, plainTheme).render(100).join("\n");

    expect(collapsed).toContain("✓ Review auth · 28s · 4 tools · sa_1");
    expect(collapsed).not.toContain("All checks passed.");
    expect(expanded).toContain("All checks passed.");
  });
});
