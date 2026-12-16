import { afterEach, beforeEach, expect, it, setSystemTime, vi } from "bun:test";
import type { GuestClient } from "../src/lib/client";
import { importRoomKey, seal } from "../src/lib/codec";
import { packEnvelope } from "../src/lib/link";
import { CollabSocket } from "../src/lib/socket";
import { guestClient } from "./helpers/Ucollabweb1";

const NativeWebSocket = globalThis.WebSocket;
const sockets: ScriptedWebSocket[] = [];
let client: GuestClient;

class ScriptedWebSocket {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSED = 3;
	readyState = ScriptedWebSocket.CONNECTING;
	onopen?: (event: Event) => void;
	onclose?: (event: CloseEvent) => void;
	onmessage?: (event: MessageEvent) => void;

	constructor() {
		sockets.push(this);
	}

	send(): void {}

	open(): void {
		this.readyState = ScriptedWebSocket.OPEN;
		this.onopen?.(new Event("open"));
	}

	message(data: string | Uint8Array): void {
		this.onmessage?.(new MessageEvent("message", { data }));
	}

	close(code = 1000, reason = "closed"): void {
		if (this.readyState === ScriptedWebSocket.CLOSED) return;
		this.readyState = ScriptedWebSocket.CLOSED;
		this.onclose?.(new CloseEvent("close", { code, reason }));
	}
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.spyOn(Math, "random").mockReturnValue(0.5);
	Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: ScriptedWebSocket });
	client = guestClient();
	client.connect();
	sockets[0]!.open();
});

afterEach(() => {
	client.close();
	sockets.length = 0;
	Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: NativeWebSocket });
	vi.restoreAllMocks();
	vi.useRealTimers();
	setSystemTime();
});

it("stays reconnecting with backoff while a dropped host recreates the room", () => {
	const first = sockets[0]!;
	expect(client.getSnapshot().phase).toBe("waiting");
	first.message('{"t":"room-closed"}');
	expect(client.getSnapshot().phase).not.toBe("ended");
	first.close(4001, "room closed");
	expect(client.getSnapshot().phase).toBe("reconnecting");

	vi.advanceTimersByTime(1_000);
	const retry = sockets[1]!;
	retry.open();
	retry.close(4004, "no such room");
	expect(client.getSnapshot().phase).toBe("reconnecting");
	vi.advanceTimersByTime(1_000);
	expect(sockets).toHaveLength(2);
	vi.advanceTimersByTime(1_000);
	sockets[2]!.open();
	expect(client.getSnapshot().phase).toBe("reconnecting");
});

it("ends an initial join without retry when the room does not exist", () => {
	sockets[0]!.close(4004, "no such room");
	expect(client.getSnapshot()).toMatchObject({ phase: "ended", endedReason: "no such room" });
	vi.advanceTimersByTime(30_000);
	expect(sockets).toHaveLength(1);
});

it("retries a connection the host never welcomes instead of ending the session", () => {
	vi.advanceTimersByTime(30_000);
	expect(client.getSnapshot().phase).toBe("reconnecting");
	expect(sockets[0]!.readyState).toBe(ScriptedWebSocket.CLOSED);

	vi.advanceTimersByTime(1_000);
	sockets[1]!.open();
	vi.advanceTimersByTime(29_999);
	expect(client.getSnapshot().phase).toBe("reconnecting");
	expect(sockets).toHaveLength(2);
});

it("replaces a connection that stayed open through a long background, but not through a short one", () => {
	setSystemTime(0);

	client.suspend();
	setSystemTime(2_000);
	client.resume();
	expect(sockets).toHaveLength(1);
	expect(sockets[0]!.readyState).toBe(ScriptedWebSocket.OPEN);

	client.suspend();
	setSystemTime(60_000);
	client.resume();
	expect(sockets[0]!.readyState).toBe(ScriptedWebSocket.CLOSED);
	expect(sockets).toHaveLength(2);
});

it("replaces an open connection when the network comes back", () => {
	client.resume("online");
	expect(sockets[0]!.readyState).toBe(ScriptedWebSocket.CLOSED);
	expect(sockets).toHaveLength(2);
});

it("skips a pending backoff on foreground without opening a second socket", () => {
	setSystemTime(0);
	sockets[0]!.close(1006, "");
	client.suspend();
	setSystemTime(60_000);
	client.resume();
	expect(sockets).toHaveLength(2);
	vi.advanceTimersByTime(30_000);
	expect(sockets).toHaveLength(2);
});

const ROOM_URL = "wss://relay.example/r/transient-network-room";
const RAW_KEY = new Uint8Array(32);

type Closes = [reason: string, willReconnect: boolean][];

/** A bare guest socket on its own scripted connection; the shared client's is dropped first. */
function bareGuest(key: Promise<CryptoKey>): { socket: CollabSocket<object, { t: string }>; closes: Closes } {
	client.close();
	sockets.length = 0;
	const socket = new CollabSocket<object, { t: string }>({ wsUrl: ROOM_URL, role: "guest", key });
	const closes: Closes = [];
	socket.onClose = (reason, willReconnect) => closes.push([reason, willReconnect]);
	return { socket, closes };
}

it("keeps retrying a missing room with growing backoff once a frame was received", async () => {
	const key = await importRoomKey(RAW_KEY);
	const { socket, closes } = bareGuest(Promise.resolve(key));
	const delivered = Promise.withResolvers<void>();
	socket.onFrame = () => delivered.resolve();
	socket.connect();
	sockets[0]!.open();
	sockets[0]!.message(packEnvelope(0, await seal(key, { t: "welcome" })));
	await delivered.promise;

	try {
		// The host fell away and the relay dropped its room: not a bad link, however many times it answers 4004.
		sockets[0]!.close(4004, "no such room");
		expect(closes).toEqual([["no such room", true]]);

		vi.advanceTimersByTime(1_000);
		expect(sockets).toHaveLength(2);
		sockets[1]!.open();
		sockets[1]!.close(4004, "no such room");
		expect(closes.at(-1)).toEqual(["no such room", true]);

		// The open did not reset the backoff: the next attempt is 2 s out, then 4 s.
		vi.advanceTimersByTime(1_999);
		expect(sockets).toHaveLength(2);
		vi.advanceTimersByTime(1);
		expect(sockets).toHaveLength(3);
		sockets[2]!.open();
		sockets[2]!.close(4004, "no such room");
		vi.advanceTimersByTime(3_999);
		expect(sockets).toHaveLength(3);
		vi.advanceTimersByTime(1);
		expect(sockets).toHaveLength(4);
		expect(closes.every(([, willReconnect]) => willReconnect)).toBe(true);
	} finally {
		socket.close();
	}
});

it("treats a missing room as fatal on a link that never delivered a frame", () => {
	const { socket, closes } = bareGuest(importRoomKey(RAW_KEY));

	socket.connect();
	sockets[0]!.open();
	sockets[0]!.close(4004, "no such room");

	expect(closes).toEqual([["no such room", false]]);
	vi.advanceTimersByTime(60_000);
	expect(sockets).toHaveLength(1);
});
