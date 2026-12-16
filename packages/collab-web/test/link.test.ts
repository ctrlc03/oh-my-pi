import { expect, it } from "bun:test";
import {
	DEFAULT_RELAY_URL,
	encodeBase64Url,
	formatCollabLink,
	generateRoomId,
	normalizeLocalRelayUrl,
	packEnvelope,
	parseCollabLink,
	rewriteEnvelopePeer,
	unpackEnvelope,
} from "../src/lib/link";

const KEY = Uint8Array.from({ length: 32 }, (_, i) => i);
const SECRET = encodeBase64Url(KEY);
const ROOM = "AbCdEf123456_-Xy";
const BARE = `${ROOM}.${SECRET}`;
const LEGACY = `${ROOM}#${SECRET}`;
const CUSTOM = "relay.example.com:8443";
const LOCAL = "ws://localhost:7466";
const WRAPPER = "https://web.example/collab/";

function parsed(relay: string, roomId = ROOM, writeToken?: Uint8Array) {
	return { wsUrl: `${relay}/r/${roomId}`, roomId, key: KEY, writeToken };
}

it.each([
	[BARE, DEFAULT_RELAY_URL],
	[LEGACY, DEFAULT_RELAY_URL],
	[`${CUSTOM}/r/${LEGACY}`, `wss://${CUSTOM}`],
	[`${LOCAL}/r/${LEGACY}`, LOCAL],
	[`${WRAPPER}#${BARE}`, DEFAULT_RELAY_URL],
	[`${WRAPPER}#${LEGACY.replace("#", "%23")}`, DEFAULT_RELAY_URL],
	[`${WRAPPER}#${CUSTOM}/r/${BARE}`, `wss://${CUSTOM}`],
	[`https://web.example/r/abcdefghij#wss://${CUSTOM}/r/${BARE}`, `wss://${CUSTOM}`],
	[`https://${CUSTOM}/r/${LEGACY}`, `wss://${CUSTOM}`],
])("parses %s using relay %s", (link, relay) => {
	expect(parseCollabLink(link)).toEqual(parsed(relay));
});

it("rejects insecure remote relays, bad key lengths, and invalid wrapper fragments", () => {
	expect(parseCollabLink(`ws://${CUSTOM}/r/${LEGACY}`)).toHaveProperty("error");
	for (const length of [16, 40]) {
		expect(parseCollabLink(`${ROOM}#${encodeBase64Url(new Uint8Array(length))}`)).toEqual({
			error: "Collab link key must be 32 (view) or 48 (full) base64url bytes",
		});
	}
	expect(parseCollabLink(`${WRAPPER}#not-a-collab-link`)).toEqual({
		error: "Collab link must contain a /r/<roomId> path",
	});
});

it("formats view links and splits full links into key and write token", () => {
	const roomId = generateRoomId();
	const writeToken = Uint8Array.from({ length: 16 }, (_, i) => 0xf0 + i);
	for (const relay of [DEFAULT_RELAY_URL, `wss://${CUSTOM}`, "ws://127.0.0.1:7466"]) {
		for (const token of [undefined, writeToken]) {
			const link = formatCollabLink(relay, roomId, KEY, token);
			expect(parseCollabLink(link)).toEqual(parsed(relay, roomId, token));
		}
	}
});

it("round-trips the local relay through the explicit relay form, also behind the default relay", () => {
	const link = formatCollabLink(DEFAULT_RELAY_URL, ROOM, KEY, undefined, "ws://127.0.0.1:7467");
	expect(link.startsWith("my.omp.sh/r/")).toBe(true);
	expect(link.endsWith("?local=127.0.0.1:7467")).toBe(true);
	const result = parseCollabLink(link);
	if ("error" in result) throw new Error(result.error);
	expect(result.wsUrl).toBe(`${DEFAULT_RELAY_URL}/r/${ROOM}`);
	expect(result.localWsUrl).toBe(`ws://127.0.0.1:7467/r/${ROOM}`);
	expect(result.key).toEqual(KEY);
});

it("finds the local relay in a web deep link and leaves links without one alone", () => {
	const withLocal = parseCollabLink(
		`https://my.omp.sh/#${formatCollabLink(DEFAULT_RELAY_URL, ROOM, KEY, undefined, "ws://localhost:9000")}`,
	);
	if ("error" in withLocal) throw new Error(withLocal.error);
	expect(withLocal.localWsUrl).toBe(`ws://localhost:9000/r/${ROOM}`);
	const plain = parseCollabLink(formatCollabLink(DEFAULT_RELAY_URL, ROOM, KEY));
	if ("error" in plain) throw new Error(plain.error);
	expect(plain.localWsUrl).toBeUndefined();
});

it("drops a local relay that is not loopback instead of connecting out to it", () => {
	for (const local of ["evil.example.com:7467", "127.0.0.1", "127.0.0.1:7467/x", "user@127.0.0.1:7467"]) {
		const result = parseCollabLink(`my.omp.sh/r/${BARE}?local=${local}`);
		if ("error" in result) throw new Error(result.error);
		expect(result.localWsUrl).toBeUndefined();
		expect(result.wsUrl).toBe(`${DEFAULT_RELAY_URL}/r/${ROOM}`);
	}
});

it("refuses to format a link around a non-loopback local relay", () => {
	expect(() => formatCollabLink(DEFAULT_RELAY_URL, ROOM, KEY, undefined, "ws://evil.example.com:7467")).toThrow();
});

it("normalizes only loopback hosts with an explicit port", () => {
	expect(normalizeLocalRelayUrl("ws://127.0.0.1:7467")).toBe("ws://127.0.0.1:7467");
	expect(normalizeLocalRelayUrl("http://localhost:7467/")).toBe("ws://localhost:7467");
	expect(normalizeLocalRelayUrl("127.0.0.1:7467")).toBe("ws://127.0.0.1:7467");
	expect(normalizeLocalRelayUrl("ws://[::1]:7467")).toBe("ws://[::1]:7467");
	for (const rejected of [
		"wss://127.0.0.1:7467",
		"ws://127.0.0.1",
		"ws://192.168.1.5:7467",
		"ws://127.0.0.1:7467/r/x",
		"ws://127.0.0.1.evil.com:7467",
		"",
	]) {
		expect(normalizeLocalRelayUrl(rejected)).toBeNull();
	}
});

it("round-trips peer id and payload, rewrites in place, and rejects truncated envelopes", () => {
	const payload = new Uint8Array([1, 2, 3]);
	const envelope = packEnvelope(7, payload);
	expect(unpackEnvelope(envelope)).toEqual({ peerId: 7, payload });
	rewriteEnvelopePeer(envelope, 42);
	expect(unpackEnvelope(envelope)).toEqual({ peerId: 42, payload });
	expect(unpackEnvelope(envelope.subarray(0, 2))).toBeNull();
});
