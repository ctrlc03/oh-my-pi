import { afterEach, beforeEach, expect, it } from "bun:test";
import { type LocalRelay, type LocalRelayOptions, startLocalRelay } from "../scripts/local-relay";
import { packEnvelope, unpackEnvelope } from "../src/lib/link";

const ROOM = "/r/RelayRoom_12345";
let relay: LocalRelay;
const sockets: WebSocket[] = [];

beforeEach(() => {
	relay = startLocalRelay();
});
afterEach(() => {
	for (const ws of sockets.splice(0)) ws.close(1000);
	relay.stop();
});

function socket(role: "host" | "guest"): WebSocket {
	const ws = new WebSocket(`${relay.url}${ROOM}?role=${role}`);
	ws.binaryType = "arraybuffer";
	sockets.push(ws);
	return ws;
}

function next<K extends keyof WebSocketEventMap>(ws: WebSocket, type: K): Promise<WebSocketEventMap[K]> {
	const { promise, resolve } = Promise.withResolvers<WebSocketEventMap[K]>();
	ws.addEventListener(type, resolve, { once: true });
	return promise;
}

async function control(ws: WebSocket): Promise<unknown> {
	return JSON.parse((await next(ws, "message")).data);
}

async function envelope(ws: WebSocket) {
	const { data } = await next(ws, "message");
	expect(data).toBeInstanceOf(ArrayBuffer);
	return unpackEnvelope(new Uint8Array(data));
}

it("rejects unknown HTTP paths, non-upgrade requests and guests joining a missing room", async () => {
	const http = relay.url.replace(/^ws:/, "http:");
	expect((await fetch(`${http}/nope`)).status).toBe(404);
	expect((await fetch(`${http}${ROOM}?role=host`)).status).toBe(426);
	const close = await next(socket("guest"), "close");
	expect(close.code).toBe(4004);
	expect(close.reason).toBe("no such room");
}, 1_000);

it("labels guest traffic, broadcasts to everyone, and routes targeted frames only to the addressed guest", async () => {
	const host = socket("host");
	await next(host, "open");
	const join = async (peer: number) => {
		const joined = control(host);
		const guest = socket("guest");
		await next(guest, "open");
		expect(await joined).toEqual({ t: "peer-joined", peer });
		return guest;
	};
	const first = await join(1);
	const second = await join(2);
	const inbound = envelope(host);
	const send = (from: WebSocket, peer: number, byte: number) => from.send(packEnvelope(peer, Uint8Array.of(byte)));
	send(first, 0, 1);
	expect(await inbound).toEqual({ peerId: 1, payload: Uint8Array.of(1) });

	const broadcasts = Promise.all([envelope(first), envelope(second)]);
	send(host, 0, 9);
	for (const frame of await broadcasts) expect(frame?.payload).toEqual(Uint8Array.of(9));

	const targeted = envelope(second);
	const firstNext = envelope(first);
	send(host, 2, 7);
	expect((await targeted)?.payload).toEqual(Uint8Array.of(7));
	send(host, 0, 5);
	expect((await firstNext)?.payload).toEqual(Uint8Array.of(5));
}, 1_000);

it("enforces a single host and notifies and disconnects guests once the host leaves", async () => {
	const host = socket("host");
	await next(host, "open");
	const duplicate = await next(socket("host"), "close");
	expect(duplicate.code).toBe(4009);
	expect(duplicate.reason).toBe("a host is already connected for this room");

	const guest = socket("guest");
	await next(guest, "open");
	const closing = control(guest);
	const closed = next(guest, "close");
	host.close(1000);
	expect(await closing).toEqual({ t: "room-closed" });
	expect((await closed).code).toBe(4001);
}, 1_000);

async function withRelay(options: LocalRelayOptions, run: (http: string, ws: string) => Promise<void>): Promise<void> {
	const custom = startLocalRelay(0, options);
	try {
		await run(custom.url.replace(/^ws:/, "http:"), custom.url);
	} finally {
		custom.stop();
	}
}

it("can refuse a guest for a missing room before upgrading, so a browser fails without opening", async () => {
	await withRelay({ refuseMissingRooms: true }, async (http, ws) => {
		expect((await fetch(`${http}${ROOM}?role=guest`)).status).toBe(404);
		const host = new WebSocket(`${ws}${ROOM}?role=host`);
		sockets.push(host);
		await next(host, "open");
		expect((await fetch(`${http}${ROOM}?role=guest`)).status).toBe(426);
	});
}, 1_000);

it("only answers requests addressed to a loopback host name", async () => {
	const http = relay.url.replace(/^ws:/, "http:");
	const rebound = await fetch(`${http}${ROOM}?role=guest`, { headers: { host: "attacker.example:80" } });
	expect(rebound.status).toBe(403);
	const named = await fetch(`${http}${ROOM}?role=guest`, {
		headers: { host: `localhost:${new URL(http).port}` },
	});
	expect(named.status).not.toBe(403);
}, 1_000);

it("lets a browser join as a guest only from an allowed origin, and never host", async () => {
	await withRelay({ allowedOrigins: ["https://app.example"] }, async http => {
		const guestAt = (origin: string) => fetch(`${http}${ROOM}?role=guest`, { headers: { origin } });
		expect((await guestAt("https://app.example")).status).toBe(426);
		expect((await guestAt("https://evil.example")).status).toBe(403);
		const hostFromBrowser = await fetch(`${http}${ROOM}?role=host`, { headers: { origin: "https://app.example" } });
		expect(hostFromBrowser.status).toBe(403);
	});
}, 1_000);
