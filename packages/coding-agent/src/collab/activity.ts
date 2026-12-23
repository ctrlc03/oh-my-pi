import type { AgentSessionEvent } from "../session/agent-session";
import {
	activityLine,
	type CollabActivity,
	MAX_ACTIVITY_NAME_CHARS,
	MAX_ACTIVITY_RECENT,
	MAX_ACTIVITY_TEXT_CHARS,
} from "./registry";

interface RunningTool {
	id: string;
	name: string;
	intent?: string;
	startedAt: number;
}

/** The bounded intent of a tool call; undefined when the model gave none. */
function toolIntent(intent: string | undefined): string | undefined {
	if (!intent) return undefined;
	return activityLine(intent, MAX_ACTIVITY_TEXT_CHARS) || undefined;
}

/**
 * What a session is doing, kept from the events it already emits so a registry query reads it without touching the
 * session: the running turn, the tools in flight, the reply being streamed and the last few finished steps. Only
 * the newest running tool and the last {@link MAX_ACTIVITY_RECENT} steps are held, and a streamed reply is scanned
 * only until its first line is settled.
 */
export class CollabActivityTracker {
	#turnStartedAt: number | undefined;
	/** Tools started and not yet ended, oldest first; the last one is the one reported. */
	#running: RunningTool[] = [];
	#text: string | undefined;
	/** Whether {@link #text} is the whole first line (a newline or the cap followed it), so later updates can skip it. */
	#textSettled = false;
	#recent: NonNullable<CollabActivity["recent"]> = [];

	readonly #now: () => number;

	/** `turnStartedAt`: when the turn already running began, for a tracker that starts too late to see its `agent_start`. */
	constructor(now: () => number = Date.now, turnStartedAt?: number) {
		this.#now = now;
		this.#turnStartedAt = turnStartedAt;
	}

	observe(event: AgentSessionEvent): void {
		switch (event.type) {
			case "agent_start":
				this.#turnStartedAt = this.#now();
				this.#running.length = 0;
				this.#resetText();
				break;
			case "agent_end":
				this.#turnStartedAt = undefined;
				this.#running.length = 0;
				this.#resetText();
				break;
			case "message_start":
				if (event.message.role === "assistant") this.#resetText();
				break;
			case "message_update":
				if (event.message.role === "assistant" && !this.#textSettled) this.#readText(event.message.content);
				break;
			case "tool_execution_start":
				// A reply that led to a tool is no longer what the session is doing.
				this.#resetText();
				this.#running.push({
					id: event.toolCallId,
					name: activityLine(event.toolName, MAX_ACTIVITY_NAME_CHARS),
					intent: toolIntent(event.intent),
					startedAt: this.#now(),
				});
				break;
			case "tool_execution_end": {
				const index = this.#running.findIndex(tool => tool.id === event.toolCallId);
				const tool = this.#running[index];
				if (!tool) break;
				this.#running.splice(index, 1);
				if (this.#recent.length >= MAX_ACTIVITY_RECENT) this.#recent.shift();
				this.#recent.push({
					name: tool.name,
					...(tool.intent === undefined ? {} : { intent: tool.intent }),
					ok: !event.isError,
					at: this.#now(),
				});
				break;
			}
		}
	}

	/** The activity to publish, or undefined when there is nothing to report. */
	snapshot(subagents: number): CollabActivity | undefined {
		const tool = this.#running.at(-1);
		const activity: CollabActivity = {};
		if (this.#turnStartedAt !== undefined) activity.turnStartedAt = this.#turnStartedAt;
		if (tool) {
			activity.tool = {
				name: tool.name,
				...(tool.intent === undefined ? {} : { intent: tool.intent }),
				startedAt: tool.startedAt,
			};
		} else if (this.#text) {
			activity.text = this.#text;
		}
		if (subagents > 0) activity.subagents = subagents;
		if (this.#recent.length > 0) activity.recent = this.#recent.map(step => ({ ...step }));
		return Object.keys(activity).length > 0 ? activity : undefined;
	}

	#resetText(): void {
		this.#text = undefined;
		this.#textSettled = false;
	}

	/** Takes the first line of the first text block of a streaming assistant message. */
	#readText(content: unknown): void {
		if (!Array.isArray(content)) return;
		for (const block of content) {
			if (block?.type !== "text" || typeof block.text !== "string") continue;
			const raw: string = block.text;
			// Leading blank lines are not the first line; wait for a character to show.
			const start = raw.search(/\S/);
			if (start < 0) return;
			const newline = raw.indexOf("\n", start);
			const line = activityLine(
				raw.slice(start, newline >= 0 ? newline : start + MAX_ACTIVITY_TEXT_CHARS * 2),
				MAX_ACTIVITY_TEXT_CHARS,
			);
			this.#text = line || undefined;
			// A newline or a full line ends the first line: later updates only append past it.
			this.#textSettled = line.length > 0 && (newline >= 0 || line.length >= MAX_ACTIVITY_TEXT_CHARS);
			return;
		}
	}
}
