import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";

export interface RunCall {
  id: string;
  name: string;
  args: ToolCall["arguments"];
  startedAt: number;
  finished: boolean;
  failed: boolean;
}

export interface ToolRun {
  leaderId: string;
  calls: RunCall[];
  ended: boolean;
}

export class ToolRuns {
  private readonly runByCallId = new Map<string, ToolRun>();

  private current: ToolRun | undefined;

  runOf(callId: string): ToolRun | undefined {
    return this.runByCallId.get(callId);
  }

  openRun(): ToolRun | undefined {
    return this.current;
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

    return run && this.close(run) ? [run] : [];
  }

  private close(run: ToolRun): boolean {
    if (run.ended) return false;
    run.ended = true;

    return true;
  }

  private observeAssistant(content: AssistantMessage["content"]): ToolRun[] {
    const changed = new Set<ToolRun>();
    const left = new Set<ToolRun>();

    for (const block of content) {
      if (block.type === "text" && block.text.trim()) {
        if (this.current) left.add(this.current);
        this.current = undefined;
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

      this.current ??= { leaderId: block.id, calls: [], ended: false };
      this.current.calls.push({
        id: block.id,
        name: block.name,
        args: block.arguments,
        startedAt: Date.now(),
        finished: false,
        failed: false,
      });
      this.runByCallId.set(block.id, this.current);
      changed.add(this.current);
    }

    for (const run of left) {
      if (run !== this.current && this.close(run)) changed.add(run);
    }

    return [...changed];
  }
}
