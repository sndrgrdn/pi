import { homedir } from "node:os";
import type {
  ExtensionAPI,
  ExtensionContext,
  Theme,
  ThemeColor,
  ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Box, type Component, Container, Text, TruncatedText } from "@earendil-works/pi-tui";
import { Option } from "effect";
import * as Schema from "effect/Schema";
import { type RunCall, type ToolRun, ToolRuns } from "./utils/tool-runs.ts";

type RenderCall = NonNullable<ToolRenderers["renderCall"]>;

type RenderResult = NonNullable<ToolRenderers["renderResult"]>;

type RenderContext = Parameters<RenderCall>[2];

const decodeRowFields = Schema.decodeUnknownOption(
  Schema.Struct({
    description: Schema.optional(Schema.String),
    label: Schema.optional(Schema.String),
    sessionId: Schema.optional(Schema.String),
    path: Schema.optional(Schema.String),
    file_path: Schema.optional(Schema.String),
    pattern: Schema.optional(Schema.String),
    url: Schema.optional(Schema.String),
    query: Schema.optional(Schema.String),
    offset: Schema.optional(Schema.NullOr(Schema.Number)),
    limit: Schema.optional(Schema.NullOr(Schema.Number)),
  }),
);

function shortenHome(path: string): string {
  const home = homedir();

  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

interface Animation {
  frames: readonly string[];
  frameMs: number;
}

interface ToolIcon {
  icon: string;
  color: ThemeColor;
  running: Animation;
}

const tickMs = 80;

const brailleSpinner: Animation = {
  frames: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
  frameMs: tickMs,
};

const look: ToolIcon = {
  icon: "→",
  color: "accent",
  running: { frames: ["→", "⇢", "⇒", "⇢"], frameMs: 160 },
};

const search: ToolIcon = {
  icon: "✱",
  color: "accent",
  running: { frames: ["✶", "✷", "✸", "✹", "✺", "✹", "✸", "✷"], frameMs: 100 },
};

const change: ToolIcon = {
  icon: "←",
  color: "warning",
  running: { frames: ["←", "⇠", "⇐", "⇠"], frameMs: 160 },
};

const otherIcon: ToolIcon = {
  icon: "⚙",
  color: "mdHeading",
  running: brailleSpinner,
};

const icons = new Map<string, ToolIcon>([
  ["bash", { icon: "$", color: "success", running: { frames: ["$", "_"], frameMs: 400 } }],
  ["read", look],
  ["ls", look],
  ["grep", search],
  ["find", search],
  ["write", change],
  ["edit", change],
  [
    "webfetch",
    {
      icon: "%",
      color: "mdLinkUrl",
      running: { frames: ["◐", "◓", "◑", "◒"], frameMs: 120 },
    },
  ],
  [
    "websearch",
    {
      icon: "◈",
      color: "mdLinkUrl",
      running: { frames: ["◇", "◈", "◆", "◈"], frameMs: 160 },
    },
  ],
]);

function frameOf({ frames, frameMs }: Animation): string {
  return frames[Math.floor(Date.now() / frameMs) % frames.length] ?? "";
}

function label(toolName: string, args: Parameters<RenderCall>[0]): string {
  const fields = Option.getOrUndefined(decodeRowFields(args));
  const path = shortenHome(fields?.path ?? fields?.file_path ?? "");
  const inPath = path ? ` in ${path}` : "";

  switch (toolName) {
    case "bash":
      return fields?.description ?? "Shell";
    case "read": {
      const start = fields?.offset ?? 1;

      const range =
        fields?.offset || fields?.limit
          ? `:${start}-${fields.limit ? start + fields.limit - 1 : ""}`
          : "";

      return `Read ${path}${range}`;
    }

    case "write":
      return `Write ${path}`;
    case "edit":
      return `Edit ${path}`;
    case "ls":
      return `List ${path || "."}`;
    case "grep":
      return `Grep "${fields?.pattern ?? ""}"${inPath}`;
    case "find":
      return `Find "${fields?.pattern ?? ""}"${inPath}`;
    case "webfetch":
      return `WebFetch ${fields?.url ?? ""}`;
    case "websearch":
      return `Web Search "${fields?.query ?? ""}"`;
    case "subagent": {
      const target = fields?.label ?? fields?.sessionId;

      return target ? `Subagent ${target}` : "Subagent";
    }

    case "subagent_cancel":
      return "Cancel subagents";
    default:
      return toolName;
  }
}

const maxLiveRows = 8;

const phraseMs = 3000;

const phrases = [
  "Pondering",
  "Mulling",
  "Noodling",
  "Percolating",
  "Ruminating",
  "Simmering",
  "Marinating",
  "Cogitating",
  "Woolgathering",
  "Untangling",
  "Connecting dots",
  "Squinting at it",
  "Consulting the rubber duck",
  "Having a little think",
  "Reticulating splines",
  "Herding thoughts",
].sort(() => Math.random() - 0.5);

const minRunningMs = 1000;

function looksRunning(call: RunCall): boolean {
  return !call.finished || Date.now() - call.startedAt < minRunningMs;
}

function phraseText(theme: Theme): string {
  const phrase = phrases[Math.floor(Date.now() / phraseMs) % phrases.length] ?? "Thinking";

  return theme.fg("thinkingText", theme.italic(`${phrase}…`));
}

function thinkingRow(theme: Theme, pad: number): Component {
  return new TruncatedText(
    `${theme.fg("accent", frameOf(brailleSpinner))} ${phraseText(theme)}`,
    pad,
  );
}

function callRow(call: RunCall, theme: Theme, pad: number): Component {
  const { icon, color, running } = icons.get(call.name) ?? otherIcon;
  const text = label(call.name, call.args);

  if (looksRunning(call)) {
    return new TruncatedText(`${theme.fg(color, frameOf(running))} ${theme.fg("text", text)}`, pad);
  }

  const tone = call.failed ? "error" : "muted";

  return new TruncatedText(`${theme.fg(tone, icon)} ${theme.fg(tone, text)}`, pad);
}

function liveRows(run: ToolRun, theme: Theme, pad: number): Component {
  const rows = new Container();
  const hidden = Math.max(0, run.calls.length - maxLiveRows);

  if (hidden) rows.addChild(new TruncatedText(theme.fg("muted", `… ${hidden} earlier`), pad));

  for (const call of run.calls.slice(hidden)) rows.addChild(callRow(call, theme, pad));

  if (!run.calls.some(looksRunning)) rows.addChild(thinkingRow(theme, pad));

  return rows;
}

function runLine(run: ToolRun, theme: Theme, pad: number): Component {
  if (!run.ended) return liveRows(run, theme, pad);

  const count = run.calls.length;
  const head = `${otherIcon.icon} ${count} ${count === 1 ? "tool" : "tools"}`;
  const failed = run.calls.filter((call) => call.failed).length;
  const failures = failed ? theme.fg("error", ` · ${failed} failed`) : "";

  return new TruncatedText(theme.fg("muted", head) + failures, pad);
}

function textOf(result: Parameters<RenderResult>[0]): string {
  return result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

function delegate(
  context: RenderContext,
  slot: "baseCall" | "baseResult",
  render: (context: RenderContext) => Component,
): Component {
  const component = render({ ...context, lastComponent: context.state[slot] });

  context.state[slot] = component;

  return component;
}

function shellBox(context: RenderContext, theme: Theme): Box {
  const current = context.state.shell;
  const box = current instanceof Box ? current : new Box(1, 1);

  const token = context.isPartial
    ? "toolPendingBg"
    : context.isError
      ? "toolErrorBg"
      : "toolSuccessBg";

  context.state.shell = box;
  box.setBgFn((line) => theme.bg(token, line));
  box.setPaddingX(context.outputPad);
  box.clear();

  return box;
}

export default function toolRunLines(pi: ExtensionAPI) {
  let runs = new ToolRuns();
  const invalidators = new Map<string, () => void>();

  let ticker: ReturnType<typeof setInterval> | undefined;

  const stopTicker = () => {
    clearInterval(ticker);
    ticker = undefined;
  };

  const tick = () => {
    const run = runs.openRun();

    if (run) invalidators.get(run.leaderId)?.();
    else stopTicker();
  };

  let phraseTimer: ReturnType<typeof setInterval> | undefined;

  const stopPhrases = () => {
    clearInterval(phraseTimer);
    phraseTimer = undefined;
  };

  let workingVisible = true;

  const syncWorkingVisible = (ctx: ExtensionContext) => {
    const visible = !runs.openRun();

    if (visible === workingVisible) return;
    workingVisible = visible;
    ctx.ui.setWorkingVisible(visible);
  };

  const refresh = (ctx: ExtensionContext, changed: ToolRun[]) => {
    for (const run of changed) invalidators.get(run.leaderId)?.();

    if (runs.openRun() && !ticker) ticker = setInterval(tick, tickMs).unref();

    syncWorkingVisible(ctx);
  };

  const rebuild = (ctx: ExtensionContext) => {
    runs = new ToolRuns();

    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "message") runs.observe(entry.message);
    }

    runs.endRun();

    const pending = [...invalidators.values()];

    invalidators.clear();

    for (const invalidate of pending) invalidate();

    syncWorkingVisible(ctx);
  };

  pi.on("session_start", (_event, ctx) => {
    ctx.ui.setHiddenThinkingLabel("");
    rebuild(ctx);
  });
  pi.on("session_tree", (_event, ctx) => rebuild(ctx));
  pi.on("message_update", (event, ctx) => refresh(ctx, runs.observe(event.message)));
  pi.on("message_end", (event, ctx) => refresh(ctx, runs.observe(event.message)));
  pi.on("tool_execution_end", (event, ctx) =>
    refresh(ctx, runs.observeResult(event.toolCallId, event.isError)),
  );
  pi.on("agent_start", (_event, ctx) => {
    let shown = "";

    const showPhrase = () => {
      const text = phraseText(ctx.ui.theme);

      if (text === shown) return;
      shown = text;
      ctx.ui.setWorkingMessage(text);
    };

    stopPhrases();
    showPhrase();
    phraseTimer = setInterval(showPhrase, 250).unref();
  });
  pi.on("agent_end", (_event, ctx) => {
    stopPhrases();
    ctx.ui.setWorkingMessage();
    refresh(ctx, runs.endRun());
  });
  pi.on("session_shutdown", () => {
    stopTicker();
    stopPhrases();
  });

  pi.registerToolRenderer((toolName, next) => {
    const base = next();
    const ownsShell = base?.renderShell === "self";

    return {
      renderShell: "self",
      renderCall(args, theme, context) {
        if (!context.expanded) {
          invalidators.set(context.toolCallId, context.invalidate);

          const run = runs.runOf(context.toolCallId);

          if (run?.leaderId !== context.toolCallId) return new Container();

          return runLine(run, theme, context.outputPad);
        }

        const call = base?.renderCall
          ? delegate(context, "baseCall", (delegated) => base.renderCall!(args, theme, delegated))
          : new Text(theme.fg("toolTitle", theme.bold(toolName)), 0, 0);

        if (ownsShell) return call;

        const box = shellBox(context, theme);

        box.addChild(call);

        return box;
      },
      renderResult(result, options, theme, context) {
        if (!options.expanded) return new Container();

        const rendered = base?.renderResult
          ? delegate(context, "baseResult", (delegated) =>
              base.renderResult!(result, options, theme, delegated),
            )
          : new Text(
              theme.fg(context.isError ? "error" : "toolOutput", `\n${textOf(result).trim()}`),
              0,
              0,
            );

        if (ownsShell) return rendered;

        const box = context.state.shell;

        if (box instanceof Box) box.addChild(rendered);

        return new Container();
      },
    };
  });
}
