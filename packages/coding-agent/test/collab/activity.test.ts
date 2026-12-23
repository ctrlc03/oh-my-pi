import { describe, expect, it } from "bun:test";
import { CollabActivityTracker } from "@oh-my-pi/pi-coding-agent/collab/activity";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";

function setup() {
	let clock = 1_000;
	const tracker = new CollabActivityTracker(() => clock);
	const feed = (event: unknown, advance = 10) => {
		clock += advance;
		tracker.observe(event as AgentSessionEvent);
	};
	return { tracker, feed, now: () => clock };
}

const start = (id: string, name: string, intent?: string) => ({
	type: "tool_execution_start",
	toolCallId: id,
	toolName: name,
	args: {},
	intent,
});
const end = (id: string, name: string, isError?: boolean) => ({
	type: "tool_execution_end",
	toolCallId: id,
	toolName: name,
	result: {},
	isError,
});
const reply = (text: string, type = "message_update") => ({
	type,
	message: { role: "assistant", content: [{ type: "text", text }] },
});

describe("CollabActivityTracker", () => {
	it("reports nothing before any event", () => {
		expect(setup().tracker.snapshot(0)).toBeUndefined();
	});

	it("knows a turn that began before it did, until that turn ends", () => {
		const tracker = new CollabActivityTracker(() => 2_000, 500);
		expect(tracker.snapshot(0)).toEqual({ turnStartedAt: 500 });
		tracker.observe({ type: "agent_end", messages: [] } as unknown as AgentSessionEvent);
		expect(tracker.snapshot(0)).toBeUndefined();
	});

	it("follows a turn from start to end, keeping only the finished steps", () => {
		const { tracker, feed } = setup();
		feed({ type: "agent_start" });
		expect(tracker.snapshot(0)).toEqual({ turnStartedAt: 1_010 });

		feed(start("a", "read", "Reading the config"));
		expect(tracker.snapshot(0)).toEqual({
			turnStartedAt: 1_010,
			tool: { name: "read", intent: "Reading the config", startedAt: 1_020 },
		});

		feed(end("a", "read"));
		expect(tracker.snapshot(0)).toEqual({
			turnStartedAt: 1_010,
			recent: [{ name: "read", intent: "Reading the config", ok: true, at: 1_030 }],
		});

		feed({ type: "agent_end", messages: [] });
		expect(tracker.snapshot(0)).toEqual({
			recent: [{ name: "read", intent: "Reading the config", ok: true, at: 1_030 }],
		});
	});

	it("reports the most recently started of overlapping tools, and falls back when it ends", () => {
		const { tracker, feed } = setup();
		feed({ type: "agent_start" });
		feed(start("a", "bash", "Run tests"));
		feed(start("b", "grep"));
		expect(tracker.snapshot(0)?.tool).toEqual({ name: "grep", startedAt: 1_030 });

		feed(end("b", "grep"));
		expect(tracker.snapshot(0)?.tool).toEqual({ name: "bash", intent: "Run tests", startedAt: 1_020 });

		// An older tool ending first leaves the newer one reported.
		feed(start("c", "edit"));
		feed(end("a", "bash"));
		expect(tracker.snapshot(0)?.tool?.name).toBe("edit");
	});

	it("takes the first line of a streamed reply, capped at 160 characters, until a tool runs", () => {
		const { tracker, feed } = setup();
		feed({ type: "agent_start" });
		feed(reply("", "message_start"));
		feed(reply("\n  Looking at the"));
		expect(tracker.snapshot(0)?.text).toBe("Looking at the");
		feed(reply("\n  Looking at the failing test\nsecond line"));
		expect(tracker.snapshot(0)?.text).toBe("Looking at the failing test");
		// Once the line ended, later updates do not rewrite it.
		feed(reply("\n  Looking at the failing test\nsecond line, more"));
		expect(tracker.snapshot(0)?.text).toBe("Looking at the failing test");

		feed(reply("x".repeat(400)));
		// Same message: the settled first line stays.
		expect(tracker.snapshot(0)?.text).toBe("Looking at the failing test");

		feed(reply("", "message_start"));
		feed(reply("y".repeat(400)));
		expect(tracker.snapshot(0)?.text).toBe("y".repeat(160));

		feed(start("a", "bash"));
		expect(tracker.snapshot(0)?.text).toBeUndefined();
		feed(end("a", "bash"));
		expect(tracker.snapshot(0)?.text).toBeUndefined();
	});

	it("ignores text from a user message", () => {
		const { tracker, feed } = setup();
		feed({ type: "agent_start" });
		feed({ type: "message_update", message: { role: "user", content: [{ type: "text", text: "hi" }] } });
		expect(tracker.snapshot(0)?.text).toBeUndefined();
	});

	it("keeps the five newest finished steps, oldest first, with their outcome", () => {
		const { tracker, feed } = setup();
		feed({ type: "agent_start" });
		for (let i = 0; i < 7; i++) {
			feed(start(`t${i}`, `tool${i}`));
			feed(end(`t${i}`, `tool${i}`, i === 5));
		}
		const recent = tracker.snapshot(0)?.recent;
		expect(recent?.map(step => [step.name, step.ok])).toEqual([
			["tool2", true],
			["tool3", true],
			["tool4", true],
			["tool5", false],
			["tool6", true],
		]);
		expect(recent?.[0]).not.toHaveProperty("intent");
	});

	it("clears the turn, tool and reply at the turn's end and abandons tools that never ended", () => {
		const { tracker, feed } = setup();
		feed({ type: "agent_start" });
		feed(reply("Working on it"));
		feed(start("a", "bash"));
		feed({ type: "agent_end", messages: [] });
		expect(tracker.snapshot(0)).toBeUndefined();

		feed({ type: "agent_start" });
		expect(tracker.snapshot(0)?.tool).toBeUndefined();
		// An end for a tool this tracker never saw start is ignored.
		feed(end("ghost", "bash"));
		expect(tracker.snapshot(0)?.recent).toBeUndefined();
	});

	it("bounds tool names and intents to one short line", () => {
		const { tracker, feed } = setup();
		feed({ type: "agent_start" });
		feed(start("a", `n${"a".repeat(100)}`, `first\nsecond\t${"b".repeat(300)}`));
		const tool = tracker.snapshot(0)?.tool;
		expect(tool?.name).toHaveLength(64);
		expect(tool?.intent).toHaveLength(160);
		expect(tool?.intent?.startsWith("first second b")).toBe(true);
	});

	it("adds the running subagent count only when there are any", () => {
		const { tracker, feed } = setup();
		feed({ type: "agent_start" });
		expect(tracker.snapshot(0)).not.toHaveProperty("subagents");
		expect(tracker.snapshot(3)?.subagents).toBe(3);
	});
});
