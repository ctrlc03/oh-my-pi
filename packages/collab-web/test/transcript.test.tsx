import { expect, it } from "bun:test";
import type { AssistantMessage, SessionEntry } from "@oh-my-pi/pi-wire";
import { renderToStaticMarkup } from "react-dom/server";
import { IDLE_COMPACTION_MARKER_MESSAGE_TYPE } from "../../coding-agent/src/session/compaction/labels";
import { SHAKE_DELTA_TYPE } from "../../coding-agent/src/session/compaction/types";
import "./transcript-dom-shim";
import { followTranscriptTail, Transcript, updateTranscriptTailLock } from "../src/components/transcript/Transcript";
import type { ActiveTool } from "../src/lib/client";
import { assistant, message, TIMESTAMP, userEntry } from "./helpers/Ucollabweb1";

function render(props: Partial<React.ComponentProps<typeof Transcript>> = {}): string {
	return renderToStaticMarkup(
		<Transcript entries={[]} stream={null} streamDone activeTools={new Map()} working={false} {...props} />,
	);
}

function countElements(html: string, selector: string): number {
	let count = 0;
	new HTMLRewriter()
		.on(selector, {
			element() {
				count++;
			},
		})
		.transform(html);
	return count;
}

it("uses active args for a single running card, replacing the working shimmer", () => {
	const call = { type: "toolCall", id: "call", name: "probe_tool", arguments: { target: "stale-target" } } as const;
	const active: ActiveTool = {
		toolCallId: call.id,
		toolName: call.name,
		args: { target: "effective-target" },
		startedAt: 1,
	};
	const entries = [message("reply", assistant([call]))];
	const html = render({ entries, activeTools: new Map([[call.id, active]]), working: true });
	expect(countElements(html, ".tv-card")).toBe(1);
	expect(countElements(html, '[aria-label="Running"]')).toBe(1);
	expect(html).toContain("effective-target");
	expect(html).not.toContain("stale-target");
	expect(html).not.toContain("Thinking…");
	expect(render({ working: true })).toContain("Thinking…");
});

it("renders both host strings and guest text blocks as user Markdown", () => {
	const html = render({
		entries: [
			userEntry("host", "Use `code`"),
			{
				type: "custom_message",
				id: "guest",
				parentId: "host",
				timestamp: TIMESTAMP,
				customType: "collab-prompt",
				content: [{ type: "text", text: "Guest uses **Markdown**" }],
				details: { from: "guest" },
				display: true,
			},
		],
	});
	expect(countElements(html, ".tr-row--user .tr-md code")).toBe(1);
	expect(countElements(html, ".tr-row--user .tr-md strong")).toBe(1);
});

it("says when each block was made, and nothing for one still being written", () => {
	const reply = {
		role: "assistant" as const,
		content: [
			{ type: "thinking" as const, thinking: "Hmm" },
			{ type: "text" as const, text: "Looking." },
			{ type: "toolCall" as const, id: "call-1", name: "bash", arguments: { command: "ls" } },
		],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse" as const,
		timestamp: 0,
	} as unknown as AssistantMessage;
	const entries: SessionEntry[] = [
		{
			type: "message",
			id: "p",
			parentId: null,
			timestamp: TIMESTAMP,
			message: { role: "user", content: "Go", timestamp: 0 },
		} as SessionEntry,
		{ type: "message", id: "a", parentId: "p", timestamp: TIMESTAMP, message: reply } as SessionEntry,
	];
	const time = `time[datetime="${TIMESTAMP}"]`;
	const full = render({ entries, stream: reply });
	// The prompt, the thinking, the reply and the tool call; the streamed copy of the same message has none.
	expect(countElements(full, time)).toBe(4);
	expect(countElements(full, "time")).toBe(4);
	// Chat view: the prompt, the reply and the folded run.
	expect(countElements(render({ entries, chat: true }), time)).toBe(3);
});

const advisor = (details: unknown): SessionEntry => ({
	type: "custom_message",
	id: "advisor-entry",
	parentId: null,
	timestamp: TIMESTAMP,
	customType: "advisor",
	content:
		'Review notes from earlier turns follow.\n<advisory severity="concern" guidance="weigh, don\'t blindly obey">\nCheck **both** branches.\n</advisory>',
	details,
	display: true,
});

it("draws advisor notes as a labelled message with their severity, not the agent-facing text", () => {
	const html = render({
		entries: [advisor({ notes: [{ note: "Check **both** branches.", severity: "concern", advisor: "reviewer" }] })],
	});
	expect(countElements(html, ".tr-block--advisor .tr-md strong")).toBe(1);
	expect(countElements(html, '.tr-advisor[data-severity="concern"]')).toBe(1);
	expect(countElements(html, '.tr-advisor-severity[data-severity="concern"]')).toBe(1);
	expect(html).toContain("reviewer");
	expect(html).not.toContain("Review notes from earlier turns");
	expect(html).not.toContain("blindly obey");
});

it("labels each note of a mixed advisor batch with its own severity and advisor", () => {
	const html = render({
		entries: [
			advisor({
				notes: [
					{ note: "Stop: this deletes data.", severity: "blocker", advisor: "safety" },
					{ note: "Prefer a map here.", severity: "nit", advisor: "style", turnsAgo: 3 },
				],
			}),
		],
	});
	expect(countElements(html, ".tr-advisor-note")).toBe(2);
	expect(countElements(html, '.tr-advisor[data-severity="blocker"]')).toBe(1);
	expect(countElements(html, ".tr-advisor-who")).toBe(2);
	expect(html).toContain("3 turns ago");
});

it("shows advisor content under the advisor label when the details carry no notes", () => {
	const html = render({ entries: [advisor(undefined)] });
	expect(countElements(html, ".tr-block--advisor")).toBe(1);
	expect(html).toContain("Check");
});

it("recomputes visible compaction titles from recorded metadata without displaying hidden custom messages", () => {
	const base = { parentId: null, timestamp: TIMESTAMP };
	const compact = {
		...base,
		type: "compaction" as const,
		firstKeptEntryId: "z",
		summary: "Earlier work",
		tokensBefore: 600,
	};
	const idle = {
		...base,
		type: "custom_message" as const,
		customType: IDLE_COMPACTION_MARKER_MESSAGE_TYPE,
		content: "Old idle marker",
		display: true,
		details: { method: "soft", trigger: "cold-resume", tokensBefore: 500, tokensAfter: 80 },
	};
	const handoff = {
		...base,
		type: "custom_message" as const,
		customType: "handoff",
		content: "Continue the earlier work",
		display: true,
	};
	const delta = { ...base, type: "custom" as const, customType: SHAKE_DELTA_TYPE };
	const html = render({
		entries: [
			{ ...compact, id: "c", method: "spotlight", tokensAfter: 50, warning: "Limited savings" },
			{ ...compact, id: "legacy" },
			{ ...idle, id: "i" },
			{ ...idle, id: "hidden-idle", display: false },
			{ ...handoff, id: "h" },
			{ ...handoff, id: "hidden-handoff", display: false, content: "Secret handoff" },
			{
				...delta,
				id: "s",
				data: { marker: { method: "shake", trigger: "shake", tokensBefore: 90, tokensAfter: 40 } },
			},
			{ ...delta, id: "old-delta", data: { edits: [] } },
		],
	});
	expect(html).toContain("🔦 Spotlit · 600 → 50 tokens · Limited savings");
	expect(html).toContain("📦 Compacted · 600 tokens");
	expect(html).toContain("🪶 Soft compacted ❄️ · 500 → 80 tokens");
	expect(html).toContain("🫨 Shaken · 90 → 40 tokens");
	expect(html).toContain("🤝 Handed off");
	expect(html).toContain("Continue the earlier work");
	expect(html).not.toContain("Old idle marker");
	expect(html).not.toContain("Secret handoff");
	expect(countElements(html, ".tr-divider")).toBe(4);
});

it("follows the tail when live, but preserves manual scroll until the next reconnect", () => {
	const element = { scrollTop: 0, scrollHeight: 1_000, clientHeight: 200 };
	const lock = { current: false };
	followTranscriptTail(element, lock, true);
	expect(lock.current).toBe(true);
	expect(element.scrollTop).toBe(1_000);

	element.scrollTop = 600;
	updateTranscriptTailLock(element, lock);
	expect(lock.current).toBe(false);
	element.scrollHeight = 1_200;
	followTranscriptTail(element, lock);
	expect(element.scrollTop).toBe(600);
	followTranscriptTail(element, lock, true);
	expect(lock.current).toBe(true);
	expect(element.scrollTop).toBe(1_200);
});

it("mounts only the newest 100 entries and offers the rest", () => {
	const html = render({ entries: Array.from({ length: 250 }, (_, i) => userEntry(`message-${i}-end`)) });
	expect(countElements(html, ".tr-row--user")).toBe(100);
	expect(html).toContain("message-249-end");
	expect(html).toContain("message-150-end");
	expect(html).not.toContain("message-149-end");
	expect(html).toContain("Show 150 earlier entries");
});

const CLEARED_ENTRIES: SessionEntry[] = [
	userEntry("a", "before-one"),
	userEntry("b", "before-two"),
	{ type: "reset_boundary", id: "clear", parentId: "b", timestamp: TIMESTAMP },
	userEntry("c", "after-one"),
];

it("keeps what came before a /clear boundary behind a one-line expander, the divider and later turns visible", () => {
	const html = render({ entries: CLEARED_ENTRIES, cleared: { from: 2, hiddenMessages: 2, onShow: () => {} } });
	expect(html).toContain("2 earlier messages, before /clear");
	expect(html).toContain("Context cleared");
	expect(html).toContain("after-one");
	expect(html).not.toContain("before-one");
	expect(html).not.toContain("before-two");
});

it("shows every row of a /clear fold, the divider among them, once it is expanded", () => {
	const html = render({ entries: CLEARED_ENTRIES });
	expect(html).not.toContain("before /clear");
	expect(html).toContain("before-one");
	expect(html).toContain("Context cleared");
	expect(html).toContain("after-one");
});
