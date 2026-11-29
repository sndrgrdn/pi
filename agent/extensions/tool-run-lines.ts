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
import { type ToolRun, ToolRuns } from "./utils/tool-runs.ts";

type RenderCall = NonNullable<ToolRenderers["renderCall"]>;

type RenderResult = NonNullable<ToolRenderers["renderResult"]>;

type RenderContext = Parameters<RenderCall>[2];

const decodeRowFields = Schema.decodeUnknownOption(
  Schema.Struct({
    description: Schema.optional(Schema.String),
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

interface ToolIcon {
  icon: string;
  color: ThemeColor;
}

const look: ToolIcon = { icon: "→", color: "accent" };

const search: ToolIcon = { icon: "✱", color: "accent" };

const change: ToolIcon = { icon: "←", color: "warning" };

const web: ToolIcon = { icon: "%", color: "mdLinkUrl" };

const otherIcon: ToolIcon = { icon: "⚙", color: "mdHeading" };

const icons = new Map<string, ToolIcon>([
  ["bash", { icon: "$", color: "success" }],
  ["read", look],
  ["ls", look],
  ["grep", search],
  ["find", search],
  ["write", change],
  ["edit", change],
  ["webfetch", web],
  ["websearch", { ...web, icon: "◈" }],
]);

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
    default:
      return toolName;
  }
}

function runLine(run: ToolRun, theme: Theme, pad: number): Component {
  const count = run.calls.length;
  const head = `${otherIcon.icon} ${count} ${count === 1 ? "tool" : "tools"}`;
  const running = run.calls.findLast((call) => !call.finished);
  const live = `${theme.fg(otherIcon.color, head)}${theme.fg("muted", " · ")}`;

  if (running) {
    const { icon, color } = icons.get(running.name) ?? otherIcon;

    return new TruncatedText(
      `${live}${theme.fg(color, icon)} ${theme.fg("text", label(running.name, running.args))}`,
      pad,
    );
  }

  if (run.thinking) return new TruncatedText(`${live}${theme.fg("thinkingText", "Thinking")}`, pad);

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

  const refresh = (changed: ToolRun[]) => {
    for (const run of changed) invalidators.get(run.leaderId)?.();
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
  };

  pi.on("session_start", (_event, ctx) => {
    ctx.ui.setHiddenThinkingLabel("");
    rebuild(ctx);
  });
  pi.on("session_tree", (_event, ctx) => rebuild(ctx));
  pi.on("message_update", (event) => refresh(runs.observe(event.message)));
  pi.on("message_end", (event) => refresh(runs.observe(event.message)));
  pi.on("tool_execution_end", (event) =>
    refresh(runs.observeResult(event.toolCallId, event.isError)),
  );
  pi.on("agent_end", () => refresh(runs.endRun()));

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

          return runLine(run, theme, context.outputPad + 2);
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
