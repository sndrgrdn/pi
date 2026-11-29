import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";

export interface RunCall {
  id: string;
  name: string;
  args: ToolCall["arguments"];
  finished: boolean;
  failed: boolean;
}

export interface ToolRun {
  leaderId: string;
  calls: RunCall[];
  thinking: boolean;
}

export class ToolRuns {
  private readonly runByCallId = new Map<string, ToolRun>();

  private current: ToolRun | undefined;

  runOf(callId: string): ToolRun | undefined {
    return this.runByCallId.get(callId);
  }

  observe(message: AgentMessage): ToolRun[] {
    switch (message.role) {
      case "user":
        return this.endRun();
      case "assistant":
        return this.observeAssistant(message.content);
      case "toolResult":
        return this.observeResult(message.toolCallId, message.isError);
      default:
        return [];
    }
  }

  observeResult(callId: string, failed: boolean): ToolRun[] {
    const run = this.runByCallId.get(callId);
    const call = run?.calls.find((candidate) => candidate.id === callId);

    if (!run || !call) return [];
    call.finished = true;
    call.failed = failed;

    return [run];
  }

  endRun(): ToolRun[] {
    const run = this.current;

    this.current = undefined;

    if (!run?.thinking) return [];
    run.thinking = false;

    return [run];
  }

  private observeAssistant(content: AssistantMessage["content"]): ToolRun[] {
    const changed = new Set<ToolRun>();

    for (const block of content) {
      if (block.type === "text" && block.text.trim()) {
        for (const run of this.endRun()) changed.add(run);
        continue;
      }

      if (block.type !== "toolCall") continue;

      const run = this.runByCallId.get(block.id);
      const call = run?.calls.find((candidate) => candidate.id === block.id);

      if (run && call) {
        if (call.args !== block.arguments) changed.add(run);
        call.args = block.arguments;
        this.current = run;
        continue;
      }

      this.current ??= { leaderId: block.id, calls: [], thinking: false };
      this.current.calls.push({
        id: block.id,
        name: block.name,
        args: block.arguments,
        finished: false,
        failed: false,
      });
      this.runByCallId.set(block.id, this.current);
      changed.add(this.current);
    }

    const thinking = content.at(-1)?.type === "thinking";

    if (this.current && this.current.thinking !== thinking) {
      this.current.thinking = thinking;
      changed.add(this.current);
    }

    return [...changed];
  }
}
