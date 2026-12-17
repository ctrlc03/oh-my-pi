import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import {
	COLLAB_PROTO,
	type CollabFeature,
	type GuestFrame,
	type HostFrame,
	type SessionState,
} from "@oh-my-pi/pi-wire";
import { GuestClient } from "../src/lib/client";
import { encodeBase64Url } from "../src/lib/link";
import {
	FRESH_MS,
	loadWarm,
	markWarm,
	PREFETCH_NAME,
	PREFETCH_ROOMS,
	type PrefetchPlan,
	prefetchAllowed,
	prefetchRoom,
	prefetchTargets,
} from "../src/lib/prefetch-sessions";
import { loadQuietHosts } from "../src/lib/prefetch-hosts";
import type { ReplicaStore } from "../src/lib/replica-cache";
import { loadPromptQueue, type RecentRoom, savePromptQueue } from "../src/lib/rooms";
import { CollabSocket } from "../src/lib/socket";

const NOW = 10_000_000;
const WRITE_LINK = `roomroomroom1234#${encodeBase64Url(new Uint8Array(48))}`;
const STATE: SessionState = { isStreaming: false, queuedMessageCount: 0, cwd: "/work", participants: [] };
const WELCOME = {
	t: "welcome",
	proto: COLLAB_PROTO,
	state: STATE,
	agents: [],
	entryCount: 0,
	header: { type: "session", id: "s1", timestamp: "2026-06-12T00:00:01Z", cwd: "/work" },
} satisfies HostFrame;

function room(id: string, ageMs: number, extra: Partial<RecentRoom> = {}): RecentRoom {
	return { roomId: id, link: `${id}#key`, title: id, cwd: null, readOnly: false, lastSeen: NOW - ageMs, ...extra };
}

/** Targets for `rooms`, every one of whose hosts advertises `quiet-prefetch` unless `extra` says otherwise. */
function targets(rooms: RecentRoom[], extra: Partial<PrefetchPlan> = {}): RecentRoom[] {
	const quiet = Object.fromEntries(rooms.map(r => [r.roomId, true]));
	return prefetchTargets(rooms, { open: new Set(), warm: {}, quiet, failed: new Set(), now: NOW, ...extra });
}

const ids = (rooms: RecentRoom[]): string[] => rooms.map(r => r.roomId);
const HOUR = 3_600_000;

describe("prefetchTargets", () => {
	it("takes the most recently used rooms first, never the open one, at most five", () => {
		const rooms = ["a", "b", "c", "d", "e", "f", "g"].map((id, i) => room(id, (i + 1) * HOUR));
		expect(ids(targets(rooms))).toEqual(["a", "b", "c", "d", "e"]);
		// The open room takes no slot: the next-most-recent one steps in.
		expect(ids(targets(rooms, { open: new Set(["a", "c"]) }))).toEqual(["b", "d", "e", "f", "g"]);
		expect(PREFETCH_ROOMS).toBe(5);
	});

	it("orders by last use however the rooms arrive", () => {
		const rooms = [room("old", 5 * HOUR), room("new", HOUR), room("mid", 3 * HOUR)];
		expect(ids(targets(rooms))).toEqual(["new", "mid", "old"]);
	});

	it("skips rooms warmed or joined within the freshness window, but not older ones", () => {
		const rooms = [room("joined", FRESH_MS - 1_000), room("warmed", 2 * HOUR), room("stale", 2 * HOUR)];
		const warm = { warmed: NOW - 1_000, stale: NOW - FRESH_MS - 1_000 };
		expect(ids(targets(rooms, { warm }))).toEqual(["stale"]);
	});

	it("does not reach past the five most recent rooms to replace a fresh one", () => {
		const rooms = ["a", "b", "c", "d", "e", "f"].map((id, i) => room(id, (i + 1) * HOUR));
		expect(ids(targets(rooms, { warm: { a: NOW } }))).toEqual(["b", "c", "d", "e"]);
	});

	it("skips rooms that already timed out or ended, view links included otherwise", () => {
		const rooms = [room("gone", HOUR), room("view", 2 * HOUR, { readOnly: true })];
		expect(ids(targets(rooms, { failed: new Set(["gone"]) }))).toEqual(["view"]);
	});
});

describe("prefetchTargets and hosts that predate quiet-prefetch", () => {
	it("prefetches only rooms whose host advertised it at its last welcome; unknown and false are skipped", () => {
		const rooms = [room("yes", HOUR), room("no", 2 * HOUR), room("unknown", 3 * HOUR)];
		expect(ids(targets(rooms, { quiet: { yes: true, no: false } }))).toEqual(["yes"]);
		expect(ids(targets(rooms, { quiet: {} }))).toEqual([]);
	});
});

describe("prefetchAllowed", () => {
	it("needs a visible, online page that did not ask to save data", () => {
		expect(prefetchAllowed({ hidden: false, online: true, saveData: false })).toBe(true);
		expect(prefetchAllowed({ hidden: true, online: true, saveData: false })).toBe(false);
		expect(prefetchAllowed({ hidden: false, online: false, saveData: false })).toBe(false);
		expect(prefetchAllowed({ hidden: false, online: true, saveData: true })).toBe(false);
	});
});

describe("prefetch client", () => {
	const data = new Map<string, string>();
	// Other test files share this global: put back what was there.
	const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
	afterAll(() => {
		if (previous) Object.defineProperty(globalThis, "localStorage", previous);
		else Reflect.deleteProperty(globalThis, "localStorage");
	});
	beforeAll(() => {
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: {
				getItem: (key: string) => data.get(key) ?? null,
				setItem: (key: string, value: string) => void data.set(key, value),
				removeItem: (key: string) => void data.delete(key),
			},
		});
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		data.clear();
	});

	function memoryStore(): ReplicaStore {
		return {
			load: async () => null,
			replace: async () => {},
			append: async () => {},
			move: async () => {},
			forget: async () => {},
		};
	}

	function spySocket(): GuestFrame[] {
		const sent: GuestFrame[] = [];
		vi.spyOn(CollabSocket.prototype, "send").mockImplementation((frame: GuestFrame) => void sent.push(frame));
		vi.spyOn(CollabSocket.prototype, "connect").mockImplementation(function (this: CollabSocket) {
			this.onOpen?.();
		});
		return sent;
	}

	/** Lets the store read and the connect that follows it run. */
	const settled = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
	const queued = [{ id: "q1", text: "do not send me from a prefetch" }];

	it("joins as a view-only guest and never sends or drops the room's queued prompts", async () => {
		const sent = spySocket();
		savePromptQueue("roomroomroom1234", queued);
		const client = new GuestClient(WRITE_LINK, PREFETCH_NAME, memoryStore(), { prefetch: true });
		client.connect();
		await settled();
		client.applyFrameForTest(WELCOME);
		expect(client.getSnapshot()).toMatchObject({ phase: "live", queued: [] });
		expect(sent.find(frame => frame.t === "hello")).toMatchObject({
			name: "prefetch",
			writeToken: undefined,
			prefetch: true,
		});
		expect(sent.some(frame => frame.t === "prompt")).toBe(false);
		expect(loadPromptQueue("roomroomroom1234")).toEqual(queued);
		client.close();
	});

	it("is what makes a normal client flush that queue", async () => {
		const sent = spySocket();
		savePromptQueue("roomroomroom1234", queued);
		const client = new GuestClient(WRITE_LINK, "tester", memoryStore());
		client.connect();
		await settled();
		client.applyFrameForTest(WELCOME);
		expect(sent.some(frame => frame.t === "prompt")).toBe(true);
		expect(loadPromptQueue("roomroomroom1234")).toEqual([]);
		client.close();
	});

	it("sends prefetch only from a prefetch client, and only an ordinary join records whether the host is quiet", async () => {
		const sent = spySocket();
		const join = async (options: { prefetch?: boolean }, features: CollabFeature[]) => {
			sent.length = 0;
			const client = new GuestClient(WRITE_LINK, "tester", memoryStore(), options);
			client.connect();
			await settled();
			client.applyFrameForTest({ ...WELCOME, features });
			client.close();
			return sent.find(frame => frame.t === "hello");
		};
		expect(await join({ prefetch: true }, ["quiet-prefetch"])).toMatchObject({ prefetch: true });
		expect(loadQuietHosts()).toEqual({});
		expect((await join({}, ["quiet-prefetch"]))?.prefetch).toBeUndefined();
		expect(loadQuietHosts()).toEqual({ roomroomroom1234: true });
		await join({}, []);
		expect(loadQuietHosts()).toEqual({ roomroomroom1234: false });
	});

	it("finishes as warmed once the snapshot completes, and closes its client", async () => {
		spySocket();
		const close = vi.spyOn(GuestClient.prototype, "close");
		const outcome = prefetchRoom(
			{ link: WRITE_LINK },
			{
				make: link => {
					const client = new GuestClient(link, PREFETCH_NAME, memoryStore(), { prefetch: true });
					queueMicrotask(() => client.applyFrameForTest(WELCOME));
					return client;
				},
			},
		);
		expect(await outcome).toBe("warmed");
		expect(close).toHaveBeenCalledTimes(1);
	});

	it("gives up on a room that never welcomes, and stops when aborted", async () => {
		spySocket();
		const make = (link: string) => new GuestClient(link, PREFETCH_NAME, memoryStore(), { prefetch: true });
		vi.useFakeTimers();
		const timedOut = prefetchRoom({ link: WRITE_LINK }, { make, timeoutMs: 20_000 });
		vi.advanceTimersByTime(20_000);
		expect(await timedOut).toBe("timeout");
		vi.useRealTimers();
		const abort = new AbortController();
		const pending = prefetchRoom({ link: WRITE_LINK }, { make, timeoutMs: 10_000, signal: abort.signal });
		abort.abort();
		expect(await pending).toBe("aborted");
	});

	it("remembers when a room was warmed", () => {
		markWarm("r1", 123);
		markWarm("r2", 456);
		expect(loadWarm()).toEqual({ r1: 123, r2: 456 });
	});
});
