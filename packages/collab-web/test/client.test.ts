import { afterEach, describe, expect, it, vi } from "bun:test";
import type {
	AgentSnapshot,
	GuestFrame,
	HostFrame,
	SessionEntry,
	SessionHeader,
	SessionState,
	SubagentProgressPayload,
	WireMessage,
} from "@oh-my-pi/pi-wire";
import { GuestClient } from "../src/lib/client";
import { COLLAB_PROTO, encodeBase64Url } from "../src/lib/link";
import type { CachedReplica, ReplicaStore } from "../src/lib/replica-cache";
import { CollabSocket } from "../src/lib/socket";
import { assistant, guestClient, message, TIMESTAMP, userEntry } from "./helpers/Ucollabweb1";

type Event = Extract<HostFrame, { t: "event" }>["event"];
const STATE: SessionState = { isStreaming: false, queuedMessageCount: 0, cwd: "/work", participants: [] };
const LINK = `roomroomroom1234#${encodeBase64Url(new Uint8Array(32))}`;
const WRITE_LINK = `roomroomroom1234#${encodeBase64Url(new Uint8Array(48))}`;
const HEADER: SessionHeader = { type: "session", id: "s1", timestamp: "2026-06-12T00:00:00Z", cwd: "/work" };
const AGENTS: AgentSnapshot[] = [
	{
		id: "main",
		displayName: "Main",
		kind: "main",
		status: "running",
		hasSessionFile: true,
		createdAt: 1,
		lastActivity: 2,
	},
];
const WELCOME = {
	t: "welcome",
	proto: COLLAB_PROTO,
	state: STATE,
	agents: AGENTS,
	entryCount: 0,
	header: { type: "session", id: "s1", timestamp: TIMESTAMP, cwd: "/work" },
} satisfies HostFrame;
const REJOIN = { t: "error", message: "rejoin to resync", resync: true } as const;
const TOOL = { toolCallId: "tc1", toolName: "bash", args: { command: "ls" } };
const FIRST = userEntry("first");
const SECOND = userEntry("second");
const clients: GuestClient[] = [];

afterEach(() => {
	for (const client of clients.splice(0)) client.close();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

function guest(live = true, entries: SessionEntry[] = []) {
	const client = guestClient();
	clients.push(client);
	const apply = client.applyFrameForTest.bind(client);
	const snap = () => client.getSnapshot();
	const welcome = (entryCount = 0, readOnly?: boolean) => apply({ ...WELCOME, entryCount, readOnly });
	const chunk = (entries: SessionEntry[], final = true) => apply({ t: "snapshot-chunk", entries, final });
	const event = (event: Event, flush = true) => apply({ t: "event", event }, { flush });
	const entry = (entry: SessionEntry) => apply({ t: "entry", entry });
	if (live) {
		welcome(entries.length);
		if (entries.length) chunk(entries);
	}
	return { client, apply, snap, welcome, chunk, event, entry };
}

function captureSent() {
	const sent: GuestFrame[] = [];
	let socket: CollabSocket | undefined;
	vi.spyOn(CollabSocket.prototype, "send").mockImplementation(function (this: CollabSocket, frame) {
		socket = this;
		if (frame.t !== "snapshot-ack") sent.push(frame);
	});
	return { sent, open: () => socket!.onOpen!(), hellos: () => sent.filter(frame => frame.t === "hello").length };
}

const textMessage = (text: string) => assistant([{ type: "text", text }]);

it("rejects invalid links and reports a host rejecting hello before welcome", () => {
	expect(() => new GuestClient("not a link", "tester")).toThrow();
	const { apply, snap } = guest(false);
	const message = `protocol mismatch: host speaks v${COLLAB_PROTO}`;
	apply({ t: "error", message });
	expect(snap()).toMatchObject({ phase: "ended", endedReason: message });
});

it("keeps existing entries visible during resync and appends queued live entries after the final chunk", () => {
	const { snap, welcome, chunk, event, entry } = guest(true, [FIRST]);
	expect(snap().readOnly).toBe(false);
	const reply = textMessage("hello");
	const live = message("reply", reply);
	welcome(2, true);
	chunk([FIRST], false);
	event({ type: "message_end", message: reply });
	entry(live);
	expect(snap()).toMatchObject({ entries: [FIRST], loading: { received: 1, total: 2 }, readOnly: true });
	chunk([SECOND]);
	expect(snap()).toMatchObject({
		phase: "live",
		entries: [FIRST, SECOND, live],
		loading: null,
		stream: null,
		streamDone: false,
	});
});

it("restarts the snapshot timeout on progress, retries a stalled snapshot, and cancels it once the advertised count arrives", () => {
	vi.useFakeTimers();
	const { welcome, chunk, snap } = guest(false);
	welcome(2);
	vi.advanceTimersByTime(29_999);
	chunk([FIRST], false);
	expect(snap()).toMatchObject({ phase: "connecting", entries: [] });
	vi.advanceTimersByTime(29_999);
	expect(snap().phase).toBe("connecting");
	vi.advanceTimersByTime(1);
	expect(snap()).toMatchObject({ phase: "reconnecting", loading: null });

	const complete = guest(false);
	complete.welcome(1);
	complete.chunk([FIRST], false);
	vi.advanceTimersByTime(30_000);
	expect(complete.snap()).toMatchObject({ phase: "live", entries: [FIRST], loading: null });
});

it("synthesizes a missed stream start and keeps the finished ghost until its entry lands", () => {
	const { snap, event, entry } = guest();
	const reply = textMessage("hello");
	event({ type: "message_update", message: textMessage("hel") });
	expect(snap()).toMatchObject({ stream: textMessage("hel"), streamDone: false });
	event({ type: "message_end", message: reply });
	expect(snap()).toMatchObject({ stream: reply, streamDone: true });
	const committed = message("reply", reply);
	entry(committed);
	expect(snap()).toMatchObject({ stream: null, streamDone: false, entries: [committed] });
});

it("tracks tool start/update/end and reconciles dropped events against authoritative state", () => {
	const { snap, apply, event } = guest();
	event({ type: "agent_start" });
	expect(snap().working).toBe(true);
	event({ type: "tool_execution_start", ...TOOL, intent: "Listing" });
	expect(snap().activeTools.get("tc1")).toMatchObject({ toolName: "bash", intent: "Listing" });
	event({ type: "tool_execution_update", ...TOOL, partialResult: "src" });
	expect(snap().activeTools.get("tc1")?.partialResult).toBe("src");
	event({ type: "tool_execution_end", ...TOOL, result: "src" });
	expect(snap().activeTools.size).toBe(0);
	event({ type: "tool_execution_start", ...TOOL });
	apply({ t: "state", state: STATE });
	expect(snap().working).toBe(false);
	expect(snap().activeTools.size).toBe(0);
	apply({ t: "state", state: { ...STATE, isStreaming: true } });
	expect(snap().working).toBe(true);
});

it("publishes streaming updates once per animation frame or early with an immediate frame", () => {
	vi.useFakeTimers();
	const { client, event, apply, snap } = guest();
	let commits = 0;
	client.subscribe(() => commits++);
	const update = (text: string) => event({ type: "message_update", message: textMessage(text) }, false);
	update("a");
	update("ab");
	expect(commits).toBe(0);
	expect(snap().stream).toBeNull();
	vi.advanceTimersByTime(16);
	expect(commits).toBe(1);
	expect(snap().stream).toEqual(textMessage("ab"));
	update("abc");
	apply({ t: "state", state: STATE }, { flush: false });
	expect(commits).toBe(2);
	expect(snap().stream).toEqual(textMessage("abc"));
	vi.advanceTimersByTime(16);
	expect(commits).toBe(2);
});

it("announces the method that ran and ends progress on warnings, skips and cancellation", () => {
	const { event, snap } = guest();
	event({ type: "auto_compaction_start", action: "snapcompact", reason: "overflow" });
	event({
		type: "auto_compaction_end",
		action: "snapcompact",
		aborted: false,
		willRetry: false,
		result: { summary: "Archived", firstKeptEntryId: "a", tokensBefore: 240, details: { method: "remote" } },
		errorMessage: "Freed fewer tokens than expected",
	});
	event({ type: "auto_compaction_end", action: "shake", aborted: false, skipped: true, willRetry: false });
	event({ type: "auto_compaction_end", action: "spotlight", aborted: true, willRetry: false });
	event({ type: "auto_compaction_end", action: "soft", aborted: false, willRetry: false, errorMessage: "Timed out" });
	event({ type: "auto_compaction_end", action: "shake", aborted: false, willRetry: false });
	expect(snap().notices).toMatchObject([
		{ compaction: "running", message: "📸 Snapcompacting (overflow)" },
		{ compaction: "ended", level: "warning", message: "☁️ Server compacted: Freed fewer tokens than expected" },
		{ compaction: "ended", level: "info", message: "🫨 Shake skipped" },
		{ compaction: "ended", level: "info", message: "🔦 Spotlight cancelled" },
		{ compaction: "ended", level: "error", message: "🪶 Soft compaction: Timed out" },
		{ compaction: "ended", level: "info", message: "🫨 Shaken" },
	]);
});

it("uses the current pass's committed marker for an opaque context-full action, never a previous pass's", () => {
	const { event, entry, snap } = guest();
	event({ type: "auto_compaction_start", action: "context-full", reason: "idle" });
	entry({
		type: "custom_message",
		id: "marker",
		parentId: null,
		timestamp: TIMESTAMP,
		customType: "idle-compaction-marker",
		content: "Old label",
		display: true,
		details: { method: "soft", tokensBefore: 90, trigger: "cold-resume" },
	});
	const end = { type: "auto_compaction_end", action: "context-full", aborted: false, willRetry: false } as const;
	event(end);
	expect(snap().notices.at(-1)?.message).toBe("🪶 Soft compacted ❄️");
	event({ type: "auto_compaction_start", action: "context-full", reason: "threshold" });
	event({ ...end, skipped: true });
	expect(snap().notices.at(-1)?.message).toBe("📦 Compaction skipped");
});

it("keeps progress that outruns its agent listing, then prunes it after two unlisted frames", () => {
	const { apply, snap } = guest();
	const payload: SubagentProgressPayload = {
		index: 0,
		agent: "task",
		task: "t",
		progress: {
			id: "Sub1",
			index: 0,
			agent: "task",
			status: "running",
			task: "t",
			recentTools: [],
			recentOutput: [],
			toolCount: 0,
			requests: 0,
			tokens: 0,
			cost: 0,
			durationMs: 0,
		},
	};
	const listed = [...AGENTS, { ...AGENTS[0]!, id: "Sub1", kind: "sub" } satisfies AgentSnapshot];
	apply({ t: "bus", channel: "task:subagent:progress", data: payload });
	apply({ t: "agents", agents: AGENTS });
	expect(snap().progress.get("Sub1")).toEqual(payload);
	apply({ t: "agents", agents: listed });
	const before = snap().progress;
	apply({ t: "agents", agents: AGENTS });
	expect(snap().progress).toBe(before);
	apply({ t: "agents", agents: AGENTS });
	expect(snap().progress.has("Sub1")).toBe(false);
	expect(snap().progress).not.toBe(before);
});

it("surfaces notices for live errors and failed retries before ending on bye", () => {
	const { apply, event, snap } = guest();
	apply({ t: "error", message: "boom" });
	event({ type: "auto_retry_end", success: false, attempt: 3, finalError: "retry failed" });
	expect(snap().notices.map(({ level, message }) => ({ level, message }))).toEqual([
		{ level: "error", message: "boom" },
		{ level: "error", message: "retry failed" },
	]);
	apply({ t: "bye", reason: "host left" });
	expect(snap()).toMatchObject({ phase: "ended", endedReason: "host left" });
});

it("rejoins at most three times, ignoring repeats while awaiting a welcome", () => {
	const { hellos } = captureSent();
	const { apply, snap, welcome } = guest();
	for (let i = 1; i <= 3; i++) {
		apply(REJOIN);
		expect(snap().phase).toBe("reconnecting");
		apply(REJOIN);
		expect(hellos()).toBe(i);
		welcome();
		expect(snap().phase).toBe("live");
	}
	apply(REJOIN);
	expect(hellos()).toBe(3);
	expect(snap()).toMatchObject({ phase: "ended", endedReason: REJOIN.message });
});

it.each(["rejoin", "reconnect"])("repeats hello if a %s welcome never arrives", mode => {
	vi.useFakeTimers();
	const { hellos, open } = captureSent();
	const { client, apply, snap } = guest();
	if (mode === "rejoin") apply(REJOIN);
	else {
		client.sendAbort();
		open();
	}
	expect(hellos()).toBe(1);
	vi.advanceTimersByTime(30_000);
	expect(hellos()).toBe(2);
	expect(snap().phase).toBe("reconnecting");
});

it("repeats hello after a malformed welcome and ignores its snapshot chunks", () => {
	vi.useFakeTimers();
	vi.spyOn(console, "warn").mockImplementation(() => {});
	const { hellos } = captureSent();
	const { apply, welcome, chunk, snap } = guest(true, [FIRST]);
	apply(REJOIN);
	welcome(2);
	chunk([FIRST], false);
	apply({ ...WELCOME, entryCount: 2, agents: undefined } as unknown as HostFrame);
	chunk([FIRST, SECOND]);
	expect(snap().phase).toBe("reconnecting");
	vi.advanceTimersByTime(30_000);
	expect(hellos()).toBe(3);
	welcome(2);
	chunk([FIRST, SECOND]);
	expect(snap()).toMatchObject({ phase: "live", entries: [FIRST, SECOND] });
});

it("queues overlapping host UI requests until the host ends one or the guest answers", () => {
	const { sent } = captureSent();
	const { client, apply, snap } = guest();
	const first = { reqId: 7, kind: "editor", title: "Other", prefill: "draft" } as const;
	const second = { reqId: 8, kind: "select", title: "Continue?", options: ["Yes"] } satisfies Extract<
		HostFrame,
		{ t: "ui-request" }
	>["request"];
	apply({ t: "ui-request", request: first });
	apply({ t: "ui-request", request: second });
	expect(snap().uiRequest).toEqual(first);
	apply({ t: "ui-request-end", reqId: 7 });
	expect(snap().uiRequest).toEqual(second);
	client.sendUiResponse(8, "Yes");
	expect(sent).toEqual([{ t: "ui-response", reqId: 8, value: "Yes" }]);
	expect(snap().uiRequest).toBeNull();
});

it("reuses published entries on non-entry frames but not when a new entry lands", () => {
	const { snap, apply, entry } = guest();
	const before = snap();
	expect(snap()).toBe(before);
	apply({ t: "agents", agents: AGENTS });
	expect(snap()).not.toBe(before);
	expect(snap().agents).not.toBe(before.agents);
	expect(snap().entries).toBe(before.entries);
	entry(FIRST);
	expect(snap().entries).not.toBe(before.entries);
	expect(snap().entries).toEqual([FIRST]);
});

it("includes prompt images in the wire frame and omits an empty list", () => {
	const { sent } = captureSent();
	const { client } = guest();
	const image = { type: "image" as const, data: "iVBORw0K", mimeType: "image/png" };
	client.sendPrompt("what is this?", [image]);
	client.sendPrompt("plain", []);
	expect(sent).toEqual([
		{ t: "prompt", text: "what is this?", images: [image] },
		{ t: "prompt", text: "plain" },
	]);
});

/** Fork-only coverage: link kinds, rejoin budget, delta resume, saved transcripts, capabilities and host UI replies. */
function messageEntry(id: string, message: WireMessage): SessionEntry {
	return { type: "message", id, parentId: null, timestamp: "2026-06-12T00:00:01Z", message };
}

function welcomeFrame(entryCount = 0, readOnly?: boolean): HostFrame {
	return { t: "welcome", proto: COLLAB_PROTO, header: HEADER, state: STATE, agents: AGENTS, entryCount, readOnly };
}

function snapshotChunk(entries: SessionEntry[], final = true): HostFrame {
	return { t: "snapshot-chunk", entries, final };
}

function liveClient(entries: SessionEntry[] = []): GuestClient {
	const client = new GuestClient(LINK, "tester");
	clients.push(client);
	client.applyFrameForTest(welcomeFrame(entries.length));
	if (entries.length > 0) client.applyFrameForTest(snapshotChunk(entries));
	return client;
}

describe("GuestClient links and the rejoin budget", () => {
	it("a link without a write token is read-only before the host answers", () => {
		expect(new GuestClient(LINK, "tester").getSnapshot().readOnly).toBe(true);
	});

	it("keeps retrying a reopened link on fresh connections once the rejoin budget is spent", () => {
		const sent: GuestFrame[] = [];
		let socket: CollabSocket | undefined;
		const sendSpy = vi.spyOn(CollabSocket.prototype, "send").mockImplementation(function (
			this: CollabSocket,
			frame: GuestFrame,
		) {
			socket = this;
			sent.push(frame);
		});
		const reconnects: string[] = [];
		const reconnectSpy = vi.spyOn(CollabSocket.prototype, "reconnect").mockImplementation((reason: string) => {
			reconnects.push(reason);
		});
		const welcomeTimeouts: (() => void)[] = [];
		const realSetTimeout = globalThis.setTimeout;
		const timerSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			fn: () => void,
			ms?: number,
			...args: unknown[]
		) => {
			if (ms === 30_000) welcomeTimeouts.push(fn);
			return realSetTimeout(fn, ms, ...args);
		}) as typeof setTimeout);
		try {
			const client = liveClient();
			client.sendAbort();
			// The relay link drops and reopens onto a host that never answers.
			socket!.onOpen!();
			for (let i = 0; i < 4; i++) welcomeTimeouts[i]!();
			expect(sent.filter(frame => frame.t === "hello")).toHaveLength(4);
			expect(reconnects).toEqual(["timed out waiting for the host's welcome"]);
			expect(client.getSnapshot().phase).not.toBe("ended");
			client.close();
		} finally {
			timerSpy.mockRestore();
			reconnectSpy.mockRestore();
			sendSpy.mockRestore();
		}
	});
});

describe("GuestClient delta resume", () => {
	const e1 = messageEntry("e1", { role: "user", content: "one", timestamp: 1 });
	const e2 = messageEntry("e2", { role: "user", content: "two", timestamp: 2 });
	const e3 = messageEntry("e3", { role: "user", content: "three", timestamp: 3 });
	const e4 = messageEntry("e4", { role: "user", content: "four", timestamp: 4 });

	function resumedWelcome(entryCount: number): HostFrame {
		return { ...(welcomeFrame(entryCount) as Extract<HostFrame, { t: "welcome" }>), resumed: true };
	}

	/** Runs `body` with socket connects reported open at once and sent frames captured. */
	function withSocket(body: (sent: GuestFrame[], connect: (client: GuestClient) => void) => void): void {
		const sent: GuestFrame[] = [];
		const sendSpy = vi.spyOn(CollabSocket.prototype, "send").mockImplementation((frame: GuestFrame) => {
			sent.push(frame);
		});
		const connectSpy = vi.spyOn(CollabSocket.prototype, "connect").mockImplementation(function (this: CollabSocket) {
			this.onOpen?.();
		});
		try {
			body(sent, client => client.connect());
		} finally {
			sendSpy.mockRestore();
			connectSpy.mockRestore();
		}
	}

	function lastHello(sent: GuestFrame[]): Extract<GuestFrame, { t: "hello" }> {
		const hello = sent.findLast(frame => frame.t === "hello");
		if (hello?.t !== "hello") throw new Error("no hello sent");
		return hello;
	}

	it("offers a resume from the replica's last entry and advertises zip", () => {
		withSocket((sent, connect) => {
			const client = liveClient([e1, e2]);
			connect(client);
			client.close();
			expect(lastHello(sent)).toMatchObject({
				resume: { sessionId: HEADER.id, entryId: "e2" },
				zip: true,
			});
		});
	});

	it("offers no resume while the replica is empty", () => {
		withSocket((sent, connect) => {
			const client = new GuestClient(LINK, "tester");
			connect(client);
			client.close();
			expect(lastHello(sent).resume).toBeUndefined();
			expect(lastHello(sent).zip).toBe(true);
		});
	});

	it("acknowledges every welcome and snapshot chunk, counting afresh on each connection", () => {
		withSocket((sent, connect) => {
			const client = new GuestClient(LINK, "tester");
			connect(client);
			expect(lastHello(sent).ackSnapshot).toBe(true);
			client.applyFrameForTest(welcomeFrame(2));
			client.applyFrameForTest(snapshotChunk([e1], false));
			client.applyFrameForTest(snapshotChunk([e2]));
			expect(sent.filter(frame => frame.t === "snapshot-ack")).toEqual([
				{ t: "snapshot-ack", frames: 1 },
				{ t: "snapshot-ack", frames: 2 },
				{ t: "snapshot-ack", frames: 3 },
			]);
			// A new relay connection is a new peer to the host, whose count starts over.
			sent.length = 0;
			connect(client);
			client.applyFrameForTest(welcomeFrame(0));
			expect(sent.filter(frame => frame.t === "snapshot-ack")).toEqual([{ t: "snapshot-ack", frames: 1 }]);
			client.close();
		});
	});

	it("keeps the prefix and appends the chunks of a resumed welcome", () => {
		withSocket((_sent, connect) => {
			const client = liveClient([e1, e2]);
			connect(client);
			client.applyFrameForTest(resumedWelcome(2));
			expect(client.getSnapshot().entries).toEqual([e1, e2]);
			expect(client.getSnapshot().loading).toEqual({ received: 0, total: 2 });
			client.applyFrameForTest(snapshotChunk([e3], false));
			expect(client.getSnapshot().loading).toEqual({ received: 1, total: 2 });
			client.applyFrameForTest(snapshotChunk([e4]));
			expect(client.getSnapshot().entries).toEqual([e1, e2, e3, e4]);
			expect(client.getSnapshot().phase).toBe("live");
			client.close();
		});
	});

	it("does not duplicate entries the relay delivered before the welcome", () => {
		withSocket((_sent, connect) => {
			const client = liveClient([e1, e2]);
			connect(client);
			// Fanned out before the host handled our hello, so the resumed tail carries it.
			client.applyFrameForTest({ t: "entry", entry: e3 });
			client.applyFrameForTest(resumedWelcome(1));
			client.applyFrameForTest(snapshotChunk([e3]));
			expect(client.getSnapshot().entries).toEqual([e1, e2, e3]);
			client.close();
		});
	});

	it("goes live on a resumed welcome with nothing new, keeping the replica", () => {
		withSocket((_sent, connect) => {
			const client = liveClient([e1, e2]);
			connect(client);
			client.applyFrameForTest(resumedWelcome(0));
			expect(client.getSnapshot().entries).toEqual([e1, e2]);
			expect(client.getSnapshot().phase).toBe("live");
			client.applyFrameForTest({ t: "entry", entry: e3 });
			expect(client.getSnapshot().entries).toEqual([e1, e2, e3]);
			client.close();
		});
	});

	it("replaces the replica when the host answers with a full snapshot", () => {
		withSocket((_sent, connect) => {
			const client = liveClient([e1, e2]);
			connect(client);
			client.applyFrameForTest(welcomeFrame(2));
			client.applyFrameForTest(snapshotChunk([e3, e4]));
			expect(client.getSnapshot().entries).toEqual([e3, e4]);
			client.close();
		});
	});

	it("keeps live entries received after a resumed welcome behind the appended tail", () => {
		withSocket((_sent, connect) => {
			const client = liveClient([e1]);
			connect(client);
			client.applyFrameForTest(resumedWelcome(1));
			client.applyFrameForTest({ t: "entry", entry: e4 });
			expect(client.getSnapshot().entries).toEqual([e1]);
			client.applyFrameForTest(snapshotChunk([e2]));
			expect(client.getSnapshot().entries).toEqual([e1, e2, e4]);
			client.close();
		});
	});

	it("resumes from the replica's session, not from an interrupted snapshot of another one", () => {
		withSocket((sent, connect) => {
			const client = liveClient([e1, e2]);
			// A different session starts replacing the replica but never completes.
			client.applyFrameForTest({
				t: "welcome",
				proto: COLLAB_PROTO,
				header: { ...HEADER, id: "s2" },
				state: STATE,
				agents: AGENTS,
				entryCount: 2,
			});
			client.applyFrameForTest(snapshotChunk([e3], false));
			connect(client);
			client.close();
			expect(lastHello(sent).resume).toEqual({ sessionId: HEADER.id, entryId: "e2" });
		});
	});
});

describe("GuestClient saved transcript", () => {
	const e1 = messageEntry("e1", { role: "user", content: "one", timestamp: 1 });
	const e2 = messageEntry("e2", { role: "user", content: "two", timestamp: 2 });
	const e3 = messageEntry("e3", { role: "user", content: "three", timestamp: 3 });
	const e4 = messageEntry("e4", { role: "user", content: "four", timestamp: 4 });
	const e5 = messageEntry("e5", { role: "user", content: "five", timestamp: 5 });

	/** The IndexedDB store's contract, in memory: rooms point at sessions, appends extend a saved prefix. */
	function memoryStore(): ReplicaStore {
		const rooms = new Map<string, string>();
		const sessions = new Map<string, CachedReplica>();
		return {
			async load(roomId) {
				const saved = sessions.get(rooms.get(roomId) ?? "");
				return saved ? { header: saved.header, entries: [...saved.entries], earlier: saved.earlier } : null;
			},
			async replace(roomId, header, entries, earlier) {
				sessions.set(header.id, { header, entries: [...entries], earlier });
				rooms.set(roomId, header.id);
			},
			async append(roomId, header, from, entries, earlier) {
				const saved = sessions.get(header.id);
				if (!saved || saved.entries.length < from) throw new Error("append past the saved prefix");
				saved.entries.length = from;
				saved.entries.push(...entries);
				saved.earlier = earlier;
				rooms.set(roomId, header.id);
			},
			async move(from, to) {
				const sessionId = rooms.get(from);
				rooms.delete(from);
				if (sessionId !== undefined) rooms.set(to, sessionId);
			},
			async forget(roomId) {
				rooms.delete(roomId);
			},
		};
	}

	/** Lets the store's read and the connect that follows it settle. */
	const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

	async function withSocket(body: (sent: GuestFrame[]) => Promise<void>): Promise<void> {
		const sent: GuestFrame[] = [];
		const sendSpy = vi.spyOn(CollabSocket.prototype, "send").mockImplementation((frame: GuestFrame) => {
			sent.push(frame);
		});
		const connectSpy = vi.spyOn(CollabSocket.prototype, "connect").mockImplementation(function (this: CollabSocket) {
			this.onOpen?.();
		});
		try {
			await body(sent);
		} finally {
			sendSpy.mockRestore();
			connectSpy.mockRestore();
		}
	}

	function lastHello(sent: GuestFrame[]): Extract<GuestFrame, { t: "hello" }> {
		const hello = sent.findLast(frame => frame.t === "hello");
		if (hello?.t !== "hello") throw new Error("no hello sent");
		return hello;
	}

	function welcome(entryCount: number, extra: Partial<Extract<HostFrame, { t: "welcome" }>> = {}): HostFrame {
		return { ...(welcomeFrame(entryCount) as Extract<HostFrame, { t: "welcome" }>), ...extra };
	}

	/** A client that joined, received `entries` as a full snapshot, and was closed (the app went away). */
	async function visit(store: ReplicaStore, entries: SessionEntry[]): Promise<void> {
		const client = new GuestClient(LINK, "tester", store);
		client.connect();
		await settle();
		client.applyFrameForTest(welcome(entries.length));
		client.applyFrameForTest(snapshotChunk(entries));
		client.close();
		await settle();
	}

	async function reopen(store: ReplicaStore): Promise<GuestClient> {
		const client = new GuestClient(LINK, "tester", store);
		client.connect();
		await settle();
		return client;
	}

	it("reopens a long session from its saved newest turns, resumes after them, and still offers the earlier ones", async () => {
		await withSocket(async sent => {
			const store = memoryStore();
			const first = new GuestClient(LINK, "tester", store);
			first.connect();
			await settle();
			first.applyFrameForTest(welcome(2, { truncated: { omitted: 4, firstOmittedId: "e0" } }));
			first.applyFrameForTest(snapshotChunk([e3, e4]));
			first.close();
			await settle();

			const reopened = await reopen(store);
			expect(reopened.getSnapshot().entries).toEqual([e3, e4]);
			expect(reopened.getSnapshot().earlier).toBe(4);
			expect(lastHello(sent).resume).toEqual({ sessionId: HEADER.id, entryId: "e4" });
			// While the delta loads, the saved turns stay on screen and the progress counts only the delta.
			reopened.applyFrameForTest(welcome(1, { resumed: true }));
			expect(reopened.getSnapshot().entries).toEqual([e3, e4]);
			expect(reopened.getSnapshot().loading).toEqual({ received: 0, total: 1 });
			// It appends to the saved tail and leaves the earlier count alone.
			reopened.applyFrameForTest(snapshotChunk([e5]));
			expect(reopened.getSnapshot().entries).toEqual([e3, e4, e5]);
			expect(reopened.getSnapshot().earlier).toBe(4);
			expect(reopened.getSnapshot().loading).toBeNull();
			reopened.close();
		});
	});

	it("shows the saved transcript before the host answers and resumes after its last entry", async () => {
		await withSocket(async sent => {
			const store = memoryStore();
			await visit(store, [e1, e2]);

			const reopened = await reopen(store);
			expect(reopened.getSnapshot().entries).toEqual([e1, e2]);
			expect(reopened.getSnapshot().header).toEqual(HEADER);
			expect(lastHello(sent).resume).toEqual({ sessionId: HEADER.id, entryId: "e2" });
			reopened.close();
		});
	});

	it("saves what a resumed join and live entries add, for the next open", async () => {
		await withSocket(async sent => {
			const store = memoryStore();
			await visit(store, [e1, e2]);

			const second = await reopen(store);
			second.applyFrameForTest(welcome(1, { resumed: true }));
			second.applyFrameForTest(snapshotChunk([e3]));
			second.applyFrameForTest({ t: "entry", entry: e4 });
			second.close();
			await settle();

			const third = await reopen(store);
			expect(third.getSnapshot().entries).toEqual([e1, e2, e3, e4]);
			expect(lastHello(sent).resume).toEqual({ sessionId: HEADER.id, entryId: "e4" });
			third.close();
		});
	});

	it("replaces the saved transcript when the host sends a full snapshot instead", async () => {
		await withSocket(async () => {
			const store = memoryStore();
			await visit(store, [e1, e2]);

			// An older host, or rewritten history: the whole session again, from the start.
			const second = await reopen(store);
			second.applyFrameForTest(welcome(2));
			// The saved transcript stays on screen until the new one is complete.
			second.applyFrameForTest(snapshotChunk([e3], false));
			expect(second.getSnapshot().entries).toEqual([e1, e2]);
			second.applyFrameForTest(snapshotChunk([e4]));
			second.close();
			await settle();

			const third = await reopen(store);
			expect(third.getSnapshot().entries).toEqual([e3, e4]);
			third.close();
		});
	});

	it("keeps the saved transcript when a different session's snapshot never finished", async () => {
		await withSocket(async () => {
			const store = memoryStore();
			await visit(store, [e1, e2]);

			const second = await reopen(store);
			second.applyFrameForTest(welcome(2, { header: { ...HEADER, id: "s2" } }));
			second.applyFrameForTest(snapshotChunk([e3], false));
			second.close();
			await settle();

			const third = await reopen(store);
			expect(third.getSnapshot().entries).toEqual([e1, e2]);
			third.close();
		});
	});

	it("saves a rewound transcript, not the abandoned branch", async () => {
		await withSocket(async () => {
			const store = memoryStore();
			const client = new GuestClient(LINK, "tester", store);
			client.connect();
			await settle();
			client.applyFrameForTest(welcome(3));
			client.applyFrameForTest(snapshotChunk([e1, e2, e3]));
			client.persist();
			await settle();
			client.applyFrameForTest({ t: "branch", keep: "e1", entries: [e4] });
			client.close();
			await settle();

			const reopened = await reopen(store);
			expect(reopened.getSnapshot().entries).toEqual([e1, e4]);
			reopened.close();
		});
	});

	it("keeps a /clear boundary live, saves it, and resumes after it; a rewind before it drops it", async () => {
		await withSocket(async sent => {
			const store = memoryStore();
			const boundary: SessionEntry = {
				type: "reset_boundary",
				id: "clear1",
				parentId: "e2",
				timestamp: "2026-06-12T00:00:02Z",
			};
			const client = new GuestClient(LINK, "tester", store);
			client.connect();
			await settle();
			client.applyFrameForTest(welcome(2));
			client.applyFrameForTest(snapshotChunk([e1, e2]));
			client.persist();
			await settle();
			client.applyFrameForTest({ t: "entry", entry: boundary });
			expect(client.getSnapshot().entries).toEqual([e1, e2, boundary]);
			client.close();
			await settle();

			const reopened = await reopen(store);
			expect(reopened.getSnapshot().entries).toEqual([e1, e2, boundary]);
			expect(lastHello(sent).resume).toEqual({ sessionId: HEADER.id, entryId: "clear1" });
			reopened.applyFrameForTest(welcome(0, { resumed: true }));
			reopened.applyFrameForTest(snapshotChunk([], true));
			reopened.applyFrameForTest({ t: "branch", keep: "e1", entries: [e4] });
			expect(reopened.getSnapshot().entries).toEqual([e1, e4]);
			reopened.close();
		});
	});

	it("does not connect a client closed while the saved transcript was being read", async () => {
		await withSocket(async sent => {
			const client = new GuestClient(LINK, "tester", memoryStore());
			client.connect();
			client.close();
			await settle();
			expect(sent.some(frame => frame.t === "hello")).toBe(false);
		});
	});
});

describe("GuestClient capabilities and branches", () => {
	const e1 = messageEntry("e1", { role: "user", content: "one", timestamp: 1 });
	const e2 = messageEntry("e2", { role: "user", content: "two", timestamp: 2 });
	const e3 = messageEntry("e3", { role: "user", content: "three", timestamp: 3 });
	const e4 = messageEntry("e4", { role: "user", content: "four", timestamp: 4 });

	const ids = (client: GuestClient): string[] => client.getSnapshot().entries.map(entry => entry.id);

	it("offers no features or follow-ups until a host says so", () => {
		const client = new GuestClient(WRITE_LINK, "tester");
		expect(client.getSnapshot().features).toEqual({});
		expect(client.getSnapshot().followUps).toEqual([]);
		client.applyFrameForTest(welcomeFrame());
		expect(client.getSnapshot().features).toEqual({});
	});

	it("takes features from the welcome and follow-ups from state, oldest first", () => {
		const client = new GuestClient(WRITE_LINK, "tester");
		client.applyFrameForTest({
			...(welcomeFrame() as Extract<HostFrame, { t: "welcome" }>),
			features: ["rewind", "follow-up"],
		});
		expect(client.getSnapshot().features).toEqual({ rewind: true, "follow-up": true });
		client.applyFrameForTest({ t: "state", state: { ...STATE, followUps: ["first", "second"] } });
		expect(client.getSnapshot().followUps).toEqual(["first", "second"]);
		client.applyFrameForTest({ t: "state", state: STATE });
		expect(client.getSnapshot().followUps).toEqual([]);
	});

	it("forgets the features while reconnecting, until the new host welcomes", () => {
		const connectSpy = vi.spyOn(CollabSocket.prototype, "connect").mockImplementation(function (this: CollabSocket) {
			this.onOpen?.();
		});
		const sendSpy = vi.spyOn(CollabSocket.prototype, "send").mockImplementation(() => {});
		try {
			const client = new GuestClient(WRITE_LINK, "tester");
			client.applyFrameForTest({
				...(welcomeFrame() as Extract<HostFrame, { t: "welcome" }>),
				features: ["rewind"],
			});
			client.connect();
			expect(client.getSnapshot().features).toEqual({});
		} finally {
			connectSpy.mockRestore();
			sendSpy.mockRestore();
		}
	});

	it("a branch frame cuts the replica back to the kept entry and appends the new path", () => {
		const client = liveClient([e1, e2, e3]);
		client.applyFrameForTest({ t: "branch", keep: "e1", entries: [e4] });
		expect(ids(client)).toEqual(["e1", "e4"]);
		// Entries that follow continue from the new leaf.
		client.applyFrameForTest({ t: "entry", entry: e2 });
		expect(ids(client)).toEqual(["e1", "e4", "e2"]);
	});

	it("a branch frame with keep null empties the replica before appending", () => {
		const client = liveClient([e1, e2]);
		client.applyFrameForTest({ t: "branch", keep: null, entries: [] });
		expect(ids(client)).toEqual([]);
		client.applyFrameForTest({ t: "branch", keep: null, entries: [e3] });
		expect(ids(client)).toEqual(["e3"]);
	});

	it("applies a branch that arrives mid-snapshot on top of the finished snapshot", () => {
		const client = new GuestClient(LINK, "tester");
		client.applyFrameForTest(welcomeFrame(2));
		client.applyFrameForTest(snapshotChunk([e1], false));
		client.applyFrameForTest({ t: "branch", keep: "e1", entries: [e3] });
		client.applyFrameForTest({ t: "entry", entry: e4 });
		client.applyFrameForTest(snapshotChunk([e2]));
		expect(ids(client)).toEqual(["e1", "e3", "e4"]);
		expect(client.getSnapshot().phase).toBe("live");
	});

	it("ignores a branch the relay delivered before this connection's welcome", () => {
		const client = new GuestClient(LINK, "tester");
		client.applyFrameForTest({ t: "branch", keep: null, entries: [e1] });
		expect(ids(client)).toEqual([]);
	});

	it("rejoins for a full snapshot, without a resume offer, when a branch names an unknown entry", () => {
		const sent: GuestFrame[] = [];
		const sendSpy = vi.spyOn(CollabSocket.prototype, "send").mockImplementation((frame: GuestFrame) => {
			sent.push(frame);
		});
		const reconnectSpy = vi.spyOn(CollabSocket.prototype, "reconnect").mockImplementation(() => {});
		try {
			const client = liveClient([e1, e2]);
			client.applyFrameForTest({ t: "branch", keep: "nope", entries: [e3] });
			expect(reconnectSpy).toHaveBeenCalledTimes(1);
			// What is on screen stays until the fresh snapshot replaces it.
			expect(ids(client)).toEqual(["e1", "e2"]);
			// Frames of the dying connection no longer reach the replica.
			client.applyFrameForTest({ t: "entry", entry: e4 });
			expect(ids(client)).toEqual(["e1", "e2"]);

			const connectSpy = vi.spyOn(CollabSocket.prototype, "connect").mockImplementation(function (
				this: CollabSocket,
			) {
				this.onOpen?.();
			});
			try {
				client.connect();
			} finally {
				connectSpy.mockRestore();
			}
			const hello = sent.findLast(frame => frame.t === "hello");
			expect(hello?.t === "hello" ? hello.resume : "no hello").toBeUndefined();
		} finally {
			sendSpy.mockRestore();
			reconnectSpy.mockRestore();
		}
	});
});

describe("GuestClient context items", () => {
	it("keeps the host's latest ranking and the prune it reports, and sends the commands as given", () => {
		const sent: GuestFrame[] = [];
		const sendSpy = vi.spyOn(CollabSocket.prototype, "send").mockImplementation((frame: GuestFrame) => {
			if (frame.t !== "snapshot-ack") sent.push(frame);
		});
		try {
			const client = liveClient();
			expect(client.getSnapshot().contextItems).toBeNull();
			const rows = [
				{
					id: "tr:a",
					kind: "toolResult" as const,
					label: "bash bun test",
					tokens: 900,
					share: 0.09,
					prunable: true,
				},
			];
			client.applyFrameForTest({ t: "context-items", items: rows, usedTokens: 10_000, contextWindow: 200_000 });
			expect(client.getSnapshot().contextItems).toEqual({
				items: rows,
				usedTokens: 10_000,
				contextWindow: 200_000,
				pruned: undefined,
			});
			client.applyFrameForTest({
				t: "context-items",
				items: [],
				usedTokens: 9_100,
				contextWindow: 200_000,
				pruned: { entries: 1, tokensFreed: 900 },
			});
			expect(client.getSnapshot().contextItems?.pruned).toEqual({ entries: 1, tokensFreed: 900 });

			client.sendSessionCommand("context-items");
			client.sendSessionCommand("context-prune", "tr:a");
			expect(sent).toEqual([
				{ t: "session-cmd", cmd: "context-items" },
				{ t: "session-cmd", cmd: "context-prune", arg: "tr:a" },
			]);
		} finally {
			sendSpy.mockRestore();
		}
	});
});

describe("GuestClient inspect", () => {
	it("keeps the host's latest timeline and request preview, drops both on reconnect, and sends the commands as given", () => {
		const sent: GuestFrame[] = [];
		const sendSpy = vi.spyOn(CollabSocket.prototype, "send").mockImplementation((frame: GuestFrame) => {
			if (frame.t !== "snapshot-ack") sent.push(frame);
		});
		try {
			const client = liveClient();
			expect(client.getSnapshot().inspect).toBeNull();
			expect(client.getSnapshot().requestPreview).toBeNull();
			const rows = [
				{
					seq: 1,
					entryId: "a1",
					at: 1_700_000_000_000,
					model: "anthropic/claude-sonnet-4-5",
					ttftMs: 800,
					durationMs: 3_000,
					input: 100,
					output: 50,
					cacheRead: 900,
					cacheWrite: 0,
					cost: 0.01,
					stopReason: "stop",
					injected: [{ kind: "prompt" as const, label: "Your prompt", tokens: 12, text: "hi" }],
				},
			];
			client.applyFrameForTest({ t: "inspect", rows, total: 5 });
			const first = client.getSnapshot().inspect;
			expect(first?.rows).toEqual(rows);
			expect(first?.total).toBe(5);
			// Every reply is a new object, so a consumer waiting on one sees each.
			client.applyFrameForTest({ t: "inspect", rows, total: 5 });
			expect(client.getSnapshot().inspect).not.toBe(first);

			const preview = {
				source: "request" as const,
				model: "anthropic/claude-sonnet-4-5",
				tokens: 1_200,
				messages: 3,
				tools: 2,
				text: '{"messages":[]}',
				truncated: true,
				note: "hooks are not run",
			};
			client.applyFrameForTest({ t: "request-preview", preview });
			expect(client.getSnapshot().requestPreview?.preview).toEqual(preview);

			client.sendSessionCommand("inspect");
			client.sendSessionCommand("preview-request");
			expect(sent).toEqual([
				{ t: "session-cmd", cmd: "inspect" },
				{ t: "session-cmd", cmd: "preview-request" },
			]);

			const connectSpy = vi.spyOn(CollabSocket.prototype, "connect").mockImplementation(function (
				this: CollabSocket,
			) {
				this.onOpen?.();
			});
			try {
				client.connect();
			} finally {
				connectSpy.mockRestore();
			}
			expect(client.getSnapshot().inspect).toBeNull();
			expect(client.getSnapshot().requestPreview).toBeNull();
		} finally {
			sendSpy.mockRestore();
		}
	});
});

describe("GuestClient file restore", () => {
	const restored: HostFrame = {
		t: "files-restored",
		kind: "restore",
		plan: { revert: 2, remove: 1, recreate: 0 },
		skipped: 0,
		canRedo: true,
	};

	it("keeps the host's preview and restore report, and drops the restore once a turn starts", () => {
		const client = liveClient();
		expect(client.getSnapshot().rewindPreview).toBeNull();
		client.applyFrameForTest({ t: "rewind-preview", entryId: "e1", files: null });
		expect(client.getSnapshot().rewindPreview).toEqual({ entryId: "e1", files: null });

		client.applyFrameForTest(restored);
		expect(client.getSnapshot().fileRestore).toEqual({
			kind: "restore",
			plan: { revert: 2, remove: 1, recreate: 0 },
			skipped: 0,
			canRedo: true,
		});
		// The files change again, so the host would refuse the undo: the offer goes away.
		client.applyFrameForTest({ t: "event", event: { type: "agent_start" } });
		expect(client.getSnapshot().fileRestore).toBeNull();
	});

	it("sends the file restore choice with a rewind, and nothing extra otherwise", () => {
		const sent: GuestFrame[] = [];
		const sendSpy = vi.spyOn(CollabSocket.prototype, "send").mockImplementation((frame: GuestFrame) => {
			if (frame.t !== "snapshot-ack") sent.push(frame);
		});
		try {
			const client = liveClient();
			client.sendSessionCommand("rewind", "e1", true);
			client.sendSessionCommand("compact");
			expect(sent).toEqual([
				{ t: "session-cmd", cmd: "rewind", arg: "e1", restoreFiles: true },
				{ t: "session-cmd", cmd: "compact", arg: undefined, restoreFiles: undefined },
			]);
		} finally {
			sendSpy.mockRestore();
		}
	});
});

describe("GuestClient turn undo", () => {
	it("publishes each undo or redo reply as its own object", () => {
		const client = liveClient();
		expect(client.getSnapshot().turnUndo).toBeNull();
		client.applyFrameForTest({
			t: "turn-undone",
			kind: "undo",
			text: "fix it",
			files: { revert: 1, remove: 0, recreate: 0 },
		});
		const undone = client.getSnapshot().turnUndo;
		expect(undone).toMatchObject({ kind: "undo", text: "fix it", files: { revert: 1, remove: 0, recreate: 0 } });
		// An identical reply must still be a new object so the composer acts on it again.
		client.applyFrameForTest({
			t: "turn-undone",
			kind: "undo",
			text: "fix it",
			files: { revert: 1, remove: 0, recreate: 0 },
		});
		expect(client.getSnapshot().turnUndo).not.toBe(undone);
		client.applyFrameForTest({ t: "turn-undone", kind: "redo", staleText: "fix it" });
		expect(client.getSnapshot().turnUndo).toMatchObject({ kind: "redo", staleText: "fix it" });
	});
});

describe("GuestClient turn diff and receipts", () => {
	it("keeps the latest turn-diff and receipts frames and drops them on a new connection", () => {
		const client = liveClient();
		expect(client.getSnapshot().turnDiff).toBeNull();
		expect(client.getSnapshot().receipts).toBeNull();
		client.applyFrameForTest({
			t: "turn-diff",
			scope: "turn",
			entryId: "u1",
			files: [{ path: "a.ts", status: "added", added: 2, removed: 0, diff: "@@ -0,0 +1,2 @@\n+a\n+b\n" }],
			omitted: 3,
		});
		expect(client.getSnapshot().turnDiff).toMatchObject({
			scope: "turn",
			entryId: "u1",
			spansTurns: 1,
			omitted: 3,
			reason: null,
		});
		client.applyFrameForTest({ t: "turn-diff", scope: "session", entryId: null, files: null, reason: "no snapshot" });
		expect(client.getSnapshot().turnDiff).toMatchObject({ scope: "session", files: null, reason: "no snapshot" });
		client.applyFrameForTest({
			t: "receipts",
			receipts: {
				turns: 1,
				files: [],
				commands: [{ command: "ls", exitCode: 0, source: "agent", turn: 1, promptId: "u1" }],
				approvals: [],
				subagents: [],
			},
		});
		expect(client.getSnapshot().receipts?.commands).toHaveLength(1);
	});
});
