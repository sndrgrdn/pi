import { resolve } from "node:path";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { emptyToolResult, toolErrorResult, toolPreview } from "../utils/tool-render.ts";
import {
  type CancelOutcome,
  SubagentManager,
  type SubagentRecord,
  type SubagentStatus,
} from "./manager.ts";
import {
  createSubagentsWidget,
  formatElapsed,
  renderSubagentResultMessage,
  type SubagentResultMessageDetails,
} from "./render.ts";

const widgetKey = "subagents";

const resultMessageType = "subagent-result";

const widgetTickMs = 100;

export const subagentParameters = Type.Object({
  task: Type.String({ description: "The task or follow-up instruction for the subagent." }),
  label: Type.Optional(
    Type.String({ description: "Short 3-5 word label shown in the UI while the subagent runs." }),
  ),
  sessionId: Type.Optional(
    Type.String({
      description:
        "Follow up with or steer an existing subagent (running or finished). Omit to start a new one.",
    }),
  ),
  background: Type.Optional(
    Type.Boolean({
      default: true,
      description:
        "Run in the background and return immediately with sessionId (default: true). Pass false inside codemode scripts to await the result directly.",
    }),
  ),
  readOnly: Type.Optional(
    Type.Boolean({
      default: false,
      description:
        "Restrict the child to read-only tools (read, grep, find, ls, webfetch, websearch, codemode). Useful for exploration or reviews.",
    }),
  ),
  model: Type.Optional(
    Type.String({
      description:
        'Optional model override as "provider/id" or "provider/id:thinking". Omit to inherit the parent session model and thinking level.',
    }),
  ),
  cwd: Type.Optional(
    Type.String({
      description: "Optional working directory for the child session. Defaults to the current cwd.",
    }),
  ),
});

export const subagentOutputSchema = Type.Object({
  sessionId: Type.String(),
  label: Type.String(),
  status: Type.Union([
    Type.Literal("running"),
    Type.Literal("completed"),
    Type.Literal("failed"),
    Type.Literal("cancelled"),
  ]),
  output: Type.Optional(Type.String()),
  error: Type.Optional(Type.String()),
});

export const subagentCancelParameters = Type.Object({
  sessionIds: Type.Array(Type.String(), {
    minItems: 1,
    description: "One or more subagent sessionIds to stop.",
  }),
});

export const subagentCancelOutputSchema = Type.Object({
  results: Type.Array(
    Type.Object({
      sessionId: Type.String(),
      status: Type.Union([
        Type.Literal("cancelled"),
        Type.Literal("already_finished"),
        Type.Literal("not_found"),
      ]),
    }),
  ),
});

type SubagentParams = Static<typeof subagentParameters>;

type SubagentCancelParams = Static<typeof subagentCancelParameters>;

interface SubagentToolDetails {
  sessionId: string;
  label: string;
  status: SubagentStatus;
  background: boolean;
  readOnly: boolean;
}

interface SubagentCancelDetails {
  results: CancelOutcome[];
}

function formatBackgroundLaunchText(sessionId: string, label: string): string {
  return [
    `Subagent "${label}" is running in the background (sessionId: ${sessionId}).`,
    `Its result will arrive automatically as a <subagent-result> message when it finishes. Do not sleep or poll for it.`,
    `Call subagent with sessionId "${sessionId}" to steer it or send follow-ups, or subagent_cancel to stop it.`,
  ].join("\n");
}

function formatBackgroundResultXml(record: SubagentRecord): string {
  const attrs = [
    `sessionId="${record.id}"`,
    `label="${record.label.replaceAll('"', "&quot;")}"`,
    `status="${record.status}"`,
  ].join(" ");

  const body = record.error
    ? `Error: ${record.error}${record.output ? `\n\n${record.output}` : ""}`
    : record.output?.trim() || "(no output)";

  return `<subagent-result ${attrs}>\n${body}\n</subagent-result>`;
}

function formatSubagentsSummary(records: readonly SubagentRecord[]): string {
  if (records.length === 0) return "No subagents in this session.";

  const now = Date.now();
  const lines: string[] = [];

  for (const record of records) {
    const end = record.endedAt ?? now;
    const elapsed = formatElapsed(end - record.startedAt);
    const activity = record.currentTool ? ` · ${record.currentTool}` : "";
    const mode = record.readOnly ? " [read-only]" : "";

    lines.push(
      `${record.id}  ${record.status.padEnd(9)}  ${record.label}${mode}${activity} (${elapsed})`,
    );
  }

  return lines.join("\n");
}

export default function subagentExtension(pi: ExtensionAPI) {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;

  let activeCtx: ExtensionContext | undefined;
  let widgetTicker: ReturnType<typeof setInterval> | undefined;
  let widgetInstalled = false;
  let requestWidgetRender: (() => void) | undefined;

  const stopWidgetTicker = () => {
    clearInterval(widgetTicker);
    widgetTicker = undefined;
  };

  const syncWidget = () => {
    const ctx = activeCtx;

    if (!ctx?.hasUI) {
      stopWidgetTicker();

      return;
    }

    const running = manager.running();

    if (running.length === 0) {
      stopWidgetTicker();

      if (widgetInstalled) {
        widgetInstalled = false;
        requestWidgetRender = undefined;
        ctx.ui.setWidget(widgetKey, undefined);
      }

      return;
    }

    if (!widgetInstalled) {
      widgetInstalled = true;
      ctx.ui.setWidget(widgetKey, (tui, theme: Theme) => {
        requestWidgetRender = () => tui.requestRender();

        return createSubagentsWidget(() => manager.running(), theme);
      });
    } else {
      requestWidgetRender?.();
    }

    if (!widgetTicker) {
      widgetTicker = setInterval(() => {
        if (!activeCtx?.hasUI || manager.running().length === 0) {
          syncWidget();

          return;
        }

        requestWidgetRender?.();
      }, widgetTickMs).unref();
    }
  };

  const manager = new SubagentManager({
    onChange: syncWidget,
    onBackgroundComplete: (record) => {
      const durationMs = (record.endedAt ?? Date.now()) - record.startedAt;
      const status = record.status === "running" ? "completed" : record.status;

      const details: SubagentResultMessageDetails = {
        sessionId: record.id,
        label: record.label,
        status,
        durationMs,
        toolCount: record.toolCount,
      };

      if (record.output !== undefined) details.output = record.output;

      if (record.error !== undefined) details.error = record.error;

      pi.sendMessage(
        {
          customType: resultMessageType,
          content: formatBackgroundResultXml(record),
          display: true,
          details,
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    },
  });

  pi.on("session_start", (_event, ctx) => {
    activeCtx = ctx;
    syncWidget();
  });

  pi.on("session_before_switch", async (_event, ctx) => {
    stopWidgetTicker();

    if (widgetInstalled && ctx.hasUI) {
      ctx.ui.setWidget(widgetKey, undefined);
    }

    widgetInstalled = false;
    requestWidgetRender = undefined;
    await manager.reset();
  });

  pi.on("session_shutdown", async () => {
    stopWidgetTicker();
    widgetInstalled = false;
    requestWidgetRender = undefined;
    await manager.shutdown();
  });

  pi.registerMessageRenderer<SubagentResultMessageDetails>(
    resultMessageType,
    (message, options, theme) => renderSubagentResultMessage(message, options.expanded, theme),
  );

  pi.registerTool({
    name: "subagent",
    label: "subagent",
    description:
      "Spawn an isolated Pi child session to research complex questions or execute multi-step tasks. Runs in the background by default (returning sessionId immediately; completion arrives as a <subagent-result> message and the child can ask decisions via contact_supervisor). Pass background: false inside codemode scripts to await structured { sessionId, label, status, output } directly. Pass sessionId to steer a running child or send a follow-up to a finished child.",
    promptSnippet:
      "Spawn or follow up with an isolated Pi subagent (background by default; pass background: false in codemode)",
    promptGuidelines: [
      "Delegate to subagent only when the user asks or when parallel/isolated work clearly helps.",
      "Background subagents deliver results automatically as <subagent-result> messages; do not sleep or poll for them.",
      "Inside codemode scripts, pass background: false to tools.subagent(...) so Promise.all / Promise.allSettled awaits structured results directly.",
      "Use readOnly: true for read-only codebase exploration or reviews when you want edits prevented.",
    ],
    parameters: subagentParameters,
    outputSchema: subagentOutputSchema,
    executionMode: "parallel",
    renderCall(args, theme) {
      const title = args.label ?? args.sessionId ?? "Subagent";
      let line = theme.fg("toolTitle", "⚙ Subagent ") + theme.fg("accent", title);

      if (args.readOnly) line += theme.fg("dim", " [read-only]");

      if (args.background === false) line += theme.fg("dim", " (sync)");

      return new Text(line, 0, 0);
    },
    renderResult(result, { expanded, isPartial }, theme, context) {
      if (isPartial) return new Text(theme.fg("warning", "⚙ Running subagent…"), 0, 0);

      if (context.isError) return toolErrorResult(result, "⚙", theme);

      if (!expanded) return emptyToolResult();

      return toolPreview(result, theme);
    },
    async execute(
      _toolCallId: string,
      params: SubagentParams,
      signal: AbortSignal | undefined,
      _onUpdate,
      ctx: ExtensionContext,
    ): Promise<AgentToolResult<SubagentToolDetails>> {
      activeCtx = ctx;

      const background = params.background ?? true;
      const readOnly = params.readOnly ?? false;
      const cwd = params.cwd ? resolve(ctx.cwd, params.cwd) : ctx.cwd;
      const defaultModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
      const defaultThinking = pi.getThinkingLevel();

      const result = await manager.launch({
        task: params.task,
        label: params.label,
        sessionId: params.sessionId,
        background,
        readOnly,
        cwd,
        model: params.model,
        defaultModel,
        defaultThinking,
        parentSessionId: ctx.sessionManager.getSessionId(),
        parentSessionFile: ctx.sessionManager.getSessionFile(),
        signal,
      });

      const details: SubagentToolDetails = {
        sessionId: result.sessionId,
        label: result.label,
        status: result.status,
        background,
        readOnly,
      };

      const structuredContent: Static<typeof subagentOutputSchema> = {
        sessionId: result.sessionId,
        label: result.label,
        status: result.status,
      };

      if (result.output !== undefined) structuredContent.output = result.output;

      if (result.error !== undefined) structuredContent.error = result.error;

      if (result.status === "running") {
        return {
          content: [
            { type: "text", text: formatBackgroundLaunchText(result.sessionId, result.label) },
          ],
          details,
          structuredContent,
        };
      }

      if (result.status === "failed") {
        const message = result.error ?? "Subagent failed";

        return {
          content: [{ type: "text", text: `Subagent "${result.label}" failed: ${message}` }],
          details,
          structuredContent,
          isError: true,
        };
      }

      if (result.status === "cancelled") {
        return {
          content: [{ type: "text", text: `Subagent "${result.label}" was cancelled.` }],
          details,
          structuredContent,
          isError: true,
        };
      }

      return {
        content: [{ type: "text", text: result.output?.trim() || "(no output)" }],
        details,
        structuredContent,
      };
    },
  });

  pi.registerTool({
    name: "subagent_cancel",
    label: "subagent_cancel",
    description: "Stop one or more running background subagents by sessionId.",
    promptSnippet: "Stop running background subagents by sessionId",
    parameters: subagentCancelParameters,
    outputSchema: subagentCancelOutputSchema,
    renderCall(args, theme) {
      return new Text(
        theme.fg("toolTitle", "⚙ Cancel subagents ") +
          theme.fg("accent", args.sessionIds.join(", ")),
        0,
        0,
      );
    },
    renderResult(result, { expanded }, theme, context) {
      if (context.isError) return toolErrorResult(result, "⚙", theme);

      if (!expanded) return emptyToolResult();

      return toolPreview(result, theme);
    },
    async execute(
      _toolCallId: string,
      params: SubagentCancelParams,
    ): Promise<AgentToolResult<SubagentCancelDetails>> {
      const results = await manager.cancel(params.sessionIds);
      const lines = results.map((item) => `${item.sessionId}: ${item.status}`);

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { results },
        structuredContent: { results },
      };
    },
  });

  pi.registerCommand("subagents", {
    description: "List subagents or stop running ones (/subagents [stop <id|all>])",
    async handler(args, ctx) {
      activeCtx = ctx;

      const trimmed = args.trim();

      if (trimmed.startsWith("stop ")) {
        const target = trimmed.slice(5).trim();

        const outcomes =
          target === "all" ? await manager.cancelAll() : await manager.cancel([target]);

        const text =
          outcomes.length === 0
            ? "No running subagents."
            : outcomes.map((item) => `${item.sessionId}: ${item.status}`).join(", ");

        ctx.ui.notify(text, "info");

        return;
      }

      ctx.ui.notify(formatSubagentsSummary(manager.list()), "info");
    },
  });
}
