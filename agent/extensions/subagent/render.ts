import { homedir } from "node:os";
import type { MessageRenderer, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Container, Text, TruncatedText } from "@earendil-works/pi-tui";
import { Match } from "effect";
import type { SubagentRecord } from "./manager.ts";
import type { ToolActivityFields } from "./rpc.ts";

const spinnerFrames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

const spinnerFrameMs = 80;

export interface SubagentResultMessageDetails {
  sessionId: string;
  label: string;
  status: "completed" | "failed" | "cancelled";
  durationMs: number;
  toolCount: number;
  output?: string;
  error?: string;
}

type SubagentResultMessage = Parameters<MessageRenderer<SubagentResultMessageDetails>>[0];

function shortenHome(path: string): string {
  const home = homedir();

  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));

  if (seconds < 60) return `${seconds}s`;

  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;

  return remainder === 0 ? `${minutes}m` : `${minutes}m ${remainder}s`;
}

export function formatToolActivity(toolName: string, fields: ToolActivityFields): string {
  const path = shortenHome(fields.path ?? fields.file_path ?? "");

  switch (toolName) {
    case "bash":
      return `$ ${fields.description ?? fields.command?.split("\n")[0]?.slice(0, 40) ?? "Shell"}`;
    case "read":
      return path ? `Read ${path}` : "Read";
    case "edit":
      return path ? `Edit ${path}` : "Edit";
    case "write":
      return path ? `Write ${path}` : "Write";
    case "grep":
      return fields.pattern ? `Grep "${fields.pattern}"` : "Grep";
    case "find":
      return fields.pattern ? `Find "${fields.pattern}"` : "Find";
    case "ls":
      return `List ${path || "."}`;
    case "webfetch":
      return fields.url ? `WebFetch ${fields.url}` : "WebFetch";
    case "websearch":
      return fields.query ? `WebSearch "${fields.query}"` : "WebSearch";
    case "codemode":
      return "Codemode";
    case "contact_supervisor":
      return Match.value(fields.reason).pipe(
        Match.when("need_decision", () => "Waiting for supervisor"),
        Match.when("interview_request", () => "Waiting for supervisor interview"),
        Match.orElse(() => "Contacting supervisor"),
      );
    case "intercom":
      return "Intercom";
    default:
      return toolName;
  }
}

export function renderRunningRow(
  record: SubagentRecord,
  theme: Pick<Theme, "fg" | "italic">,
  now = Date.now(),
): string {
  const frame = spinnerFrames[Math.floor(now / spinnerFrameMs) % spinnerFrames.length] ?? "⠋";
  const elapsed = formatElapsed(now - record.startedAt);

  const activity = record.currentTool
    ? theme.fg("muted", record.currentTool)
    : theme.fg("thinkingText", theme.italic("Thinking…"));

  const modeTag = record.readOnly ? ` ${theme.fg("dim", "[read-only]")}` : "";
  const sep = theme.fg("dim", " · ");

  return `${theme.fg("accent", frame)} ${theme.fg("text", record.label)}${modeTag}${sep}${activity}${sep}${theme.fg("dim", elapsed)}`;
}

export function createSubagentsWidget(
  getRunning: () => SubagentRecord[],
  theme: Theme,
  nowFn: () => number = Date.now,
): Component {
  const container = new Container();

  return {
    render(width: number): readonly string[] {
      container.clear();

      const active = getRunning();
      const now = nowFn();

      for (const record of active) {
        container.addChild(new TruncatedText(renderRunningRow(record, theme, now), 1));
      }

      return container.render(width);
    },

    invalidate(): void {
      container.invalidate();
    },
  };
}

export function renderSubagentResultMessage(
  message: SubagentResultMessage,
  expanded: boolean,
  theme: Pick<Theme, "fg" | "bold">,
): Component {
  const details = message.details;

  if (!details) {
    const fallback = Array.isArray(message.content) ? "Subagent finished" : message.content;

    return new TruncatedText(theme.fg("muted", fallback), 1);
  }

  const ok = details.status === "completed";

  const icon = Match.value(details.status).pipe(
    Match.when("completed", () => "✓"),
    Match.when("cancelled", () => "–"),
    Match.when("failed", () => "✗"),
    Match.exhaustive,
  );

  const color = Match.value(details.status).pipe(
    Match.when("completed", () => "success" as const),
    Match.when("cancelled", () => "muted" as const),
    Match.when("failed", () => "error" as const),
    Match.exhaustive,
  );

  const metaParts = [formatElapsed(details.durationMs)];

  if (details.toolCount > 0) {
    metaParts.push(`${details.toolCount} ${details.toolCount === 1 ? "tool" : "tools"}`);
  }

  metaParts.push(details.sessionId);

  const summaryLine =
    `${theme.fg(color, icon)} ${theme.fg(ok ? "muted" : color, details.label)}` +
    theme.fg("dim", ` · ${metaParts.join(" · ")}`);

  if (!expanded) return new TruncatedText(summaryLine, 1);

  const body = details.error ?? details.output ?? "(no output)";

  return new Text(`${summaryLine}\n${theme.fg(ok ? "text" : "error", body.trim())}`, 1, 0);
}
