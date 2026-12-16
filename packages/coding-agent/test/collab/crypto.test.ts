import { describe, expect, it } from "bun:test";
import {
	generateRoomKey,
	generateWriteToken,
	importRoomKey,
	open,
	seal,
} from "@oh-my-pi/pi-coding-agent/collab/crypto";
import {
	type CollabFrame,
	DEFAULT_RELAY_URL,
	formatCollabLink,
	formatCollabWebLink,
	generateRoomId,
	packEnvelope,
	parseCollabLink,
	rewriteEnvelopePeer,
	unpackEnvelope,
} from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { ZIP_MARKER, ZIP_MIN_BYTES } from "@oh-my-pi/pi-wire";
import * as web from "../../../collab-web/src/lib/codec";

describe("collab crypto", () => {
	it("round-trips a frame through seal/open and rejects tampering or a different key", async () => {
		const key = await importRoomKey(generateRoomKey());
		const frame: CollabFrame = { t: "prompt", text: "check bun.lock — and ünïcode 🚀" };
		const sealed = await seal(key, frame);
		expect(await open(key, sealed)).toEqual(frame);
		await expect(open(await importRoomKey(generateRoomKey()), sealed)).rejects.toThrow();
		sealed[sealed.length - 1]! ^= 0xff;
		await expect(open(key, sealed)).rejects.toThrow();
	});
});

describe("collab compressed seal", () => {
	const BIG: CollabFrame = { t: "transcript", reqId: 1, text: "line of log output\n".repeat(400), newSize: 7600 };
	const SMALL: CollabFrame = { t: "transcript", reqId: 1, text: "short", newSize: 5 };

	/** First plaintext byte of a sealed frame: `{` for plain JSON, ZIP_MARKER for compressed. */
	async function firstByte(key: CryptoKey, sealed: Uint8Array): Promise<number> {
		const iv = sealed.slice(0, 12);
		const plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, sealed.slice(12)));
		return plaintext[0]!;
	}

	it("compresses a large frame on request and opens it back to the same frame", async () => {
		const key = await importRoomKey(generateRoomKey());
		const plain = await seal(key, BIG);
		const zipped = await seal(key, BIG, true);
		expect(await firstByte(key, plain)).toBe("{".charCodeAt(0));
		expect(await firstByte(key, zipped)).toBe(ZIP_MARKER);
		expect(zipped.byteLength).toBeLessThan(plain.byteLength / 10);
		expect(await open(key, zipped)).toEqual(BIG);
	});

	it("leaves a frame under the size floor plain even when asked to compress", async () => {
		const key = await importRoomKey(generateRoomKey());
		expect(JSON.stringify(SMALL).length).toBeLessThan(ZIP_MIN_BYTES);
		expect(await firstByte(key, await seal(key, SMALL, true))).toBe("{".charCodeAt(0));
	});

	it("interoperates with the web codec in both directions", async () => {
		const raw = generateRoomKey();
		const key = await importRoomKey(raw);
		const webKey = await web.importRoomKey(raw);
		expect(await web.open<CollabFrame>(webKey, await seal(key, BIG, true))).toEqual(BIG);
		expect(await open(key, await web.seal(webKey, BIG, true))).toEqual(BIG);
		expect(await open(key, await web.seal(webKey, BIG))).toEqual(BIG);
	});
});

describe("collab link format", () => {
	const key = generateRoomKey();
	const keyText = Buffer.from(key).toString("base64url");
	const roomId = generateRoomId();

	function parsed(link: string) {
		const result = parseCollabLink(link);
		if ("error" in result) throw new Error(`${link}: ${result.error}`);
		return result;
	}

	it.each([
		[DEFAULT_RELAY_URL, `${roomId}.${keyText}`, `${DEFAULT_RELAY_URL}/r/${roomId}`],
		["wss://relay.example.com:8443", "relay.example.com:8443/r/", `wss://relay.example.com:8443/r/${roomId}`],
		["ws://localhost:7475", "ws://localhost:7475/r/", `ws://localhost:7475/r/${roomId}`],
	])("formats %s links compactly and parses them back", (relay, prefix, wsUrl) => {
		const link = formatCollabLink(relay, roomId, key);
		expect(link.startsWith(prefix)).toBe(true);
		const result = parsed(link);
		expect(result.wsUrl).toBe(wsUrl);
		expect(result.roomId).toBe(roomId);
		expect(Buffer.from(result.key)).toEqual(Buffer.from(key));
	});

	it.each([
		[`https://relay.example.com/r/${roomId}#${keyText}`, `wss://relay.example.com/r/${roomId}`],
		[`${roomId}#${keyText}`, `${DEFAULT_RELAY_URL}/r/${roomId}`],
		[`relay.example.com:8443/r/${roomId}#${keyText}`, `wss://relay.example.com:8443/r/${roomId}`],
		[`https://my.omp.sh/#${roomId}#${keyText}`, `${DEFAULT_RELAY_URL}/r/${roomId}`],
		// macOS Foundation re-encodes the legacy separator.
		[`https://my.omp.sh/#${roomId}%23${keyText}`, `${DEFAULT_RELAY_URL}/r/${roomId}`],
		[
			`http://web.example/collab/#relay.example.com:8443/r/${roomId}.${keyText}`,
			`wss://relay.example.com:8443/r/${roomId}`,
		],
		[
			`https://web.example/collab/#wss://relay.example.com/r/${roomId}.${keyText}`,
			`wss://relay.example.com/r/${roomId}`,
		],
		// Browser wrapper fragments win over relay-like web paths.
		[
			`https://web.example/r/abcdefghij#relay.example.com/r/${roomId}.${keyText}`,
			`wss://relay.example.com/r/${roomId}`,
		],
		[`my.omp.sh/#${roomId}.${keyText}`, `${DEFAULT_RELAY_URL}/r/${roomId}`],
	])("parses %s", (link, wsUrl) => {
		const result = parsed(link);
		expect(result.wsUrl).toBe(wsUrl);
		expect(result.roomId).toBe(roomId);
		expect(Buffer.from(result.key)).toEqual(Buffer.from(key));
	});

	it("rejects insecure remote relays, malformed secrets, and wrapper fragments without a room", () => {
		const insecure = parseCollabLink(`ws://relay.example.com/r/${roomId}#${keyText}`);
		expect("error" in insecure && insecure.error.includes("wss://")).toBe(true);
		for (const secret of ["dG9vc2hvcnQ", "not+base64url/", Buffer.alloc(40, 1).toString("base64url")]) {
			expect("error" in parseCollabLink(`${roomId}.${secret}`)).toBe(true);
		}
		expect(parseCollabLink("https://web.example/#not-a-collab-link")).toEqual({
			error: "Collab link must contain a /r/<roomId> path",
		});
	});

	it("renders web deep links that keep the secret in the fragment and parse back to the same room", () => {
		for (const relay of [DEFAULT_RELAY_URL, "wss://relay.example.com:8443", "ws://localhost:7475"]) {
			const webLink = formatCollabWebLink(relay, roomId, key);
			expect(webLink.startsWith(relay === "ws://localhost:7475" ? "http://" : "https://")).toBe(true);
			const viaWeb = parsed(webLink);
			expect(viaWeb.wsUrl).toBe(parsed(formatCollabLink(relay, roomId, key)).wsUrl);
			expect(viaWeb.roomId).toBe(roomId);
		}
		const url = new URL(formatCollabWebLink(DEFAULT_RELAY_URL, roomId, key));
		expect([url.origin, url.pathname, url.search, url.hash]).toEqual([
			"https://my.omp.sh",
			"/",
			"",
			`#${roomId}.${keyText}`,
		]);
	});

	it("carries the write token in full and web links and omits it from view links", () => {
		const token = generateWriteToken();
		for (const link of [
			formatCollabLink(DEFAULT_RELAY_URL, roomId, key, token),
			formatCollabWebLink(DEFAULT_RELAY_URL, roomId, key, token),
		]) {
			const full = parsed(link);
			expect(Buffer.from(full.key)).toEqual(Buffer.from(key));
			expect(Buffer.from(full.writeToken ?? new Uint8Array())).toEqual(Buffer.from(token));
		}
		expect(parsed(formatCollabLink(DEFAULT_RELAY_URL, roomId, key)).writeToken).toBeUndefined();
	});

	it.each([
		["https://web.example", "https://web.example/#relay.example.com:8443/r/", "wss://relay.example.com:8443"],
		[" https://web.example/ ", "https://web.example/#", DEFAULT_RELAY_URL],
		["https://web.example:8443/collab///", "https://web.example:8443/collab/#", DEFAULT_RELAY_URL],
		["http://localhost:5173/app/", "http://localhost:5173/app/#", DEFAULT_RELAY_URL],
	])("normalizes the explicit web UI origin %p", (webUrl, prefix, relay) => {
		const webLink = formatCollabWebLink(relay, roomId, key, undefined, webUrl);
		expect(webLink.startsWith(prefix)).toBe(true);
		expect(parsed(webLink).wsUrl).toBe(`${relay}/r/${roomId}`);
	});

	it("carries a loopback local relay through full and web links, with the write token intact", () => {
		const token = generateWriteToken();
		for (const link of [
			formatCollabLink(DEFAULT_RELAY_URL, roomId, key, token, "ws://127.0.0.1:7467"),
			formatCollabWebLink(DEFAULT_RELAY_URL, roomId, key, token, undefined, "ws://127.0.0.1:7467"),
		]) {
			const parsed = parseCollabLink(link);
			if ("error" in parsed) throw new Error(parsed.error);
			expect(parsed.wsUrl).toBe(`${DEFAULT_RELAY_URL}/r/${roomId}`);
			expect(parsed.localWsUrl).toBe(`ws://127.0.0.1:7467/r/${roomId}`);
			expect(Buffer.from(parsed.writeToken ?? new Uint8Array())).toEqual(Buffer.from(token));
		}
	});

	it("drops a non-loopback local relay from a link and refuses to write one", () => {
		const forged = formatCollabLink(DEFAULT_RELAY_URL, roomId, key, undefined, "ws://127.0.0.1:7467").replace(
			"127.0.0.1:7467",
			"evil.example.com:7467",
		);
		const parsed = parseCollabLink(forged);
		if ("error" in parsed) throw new Error(parsed.error);
		expect(parsed.localWsUrl).toBeUndefined();
		expect(() => formatCollabLink(DEFAULT_RELAY_URL, roomId, key, undefined, "ws://evil.example.com:7467")).toThrow();
	});

	it.each([
		["ftp://web.example", "collab.webUrl must start with http:// or https://"],
		["http://web.example", "collab.webUrl must use https:// unless it targets localhost"],
		["https://web.example/?x=1", "collab.webUrl must not include a query string or fragment"],
	])("rejects the web UI origin %p", (webUrl, message) => {
		expect(() => formatCollabWebLink(DEFAULT_RELAY_URL, roomId, key, undefined, webUrl)).toThrow(message);
	});
});

describe("collab wire envelope", () => {
	it("round-trips and rewrites the peer id without touching the payload, and rejects short frames", () => {
		const payload = new Uint8Array([1, 2, 3, 250]);
		const packed = packEnvelope(0xdeadbeef, payload);
		expect(unpackEnvelope(packed)).toEqual({ peerId: 0xdeadbeef, payload });
		rewriteEnvelopePeer(packed, 42);
		expect(unpackEnvelope(packed)).toEqual({ peerId: 42, payload });
		expect(unpackEnvelope(new Uint8Array([0, 0]))).toBeNull();
	});
});
