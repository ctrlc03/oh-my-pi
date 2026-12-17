import { afterEach, describe, expect, it } from "bun:test";
import { HomeNetwork, type NetworkInterfaces, privateLanAddresses } from "../scripts/companion-home-network";
import { type LocalRelay, startLocalRelay } from "../scripts/local-relay";
import { importRoomKey } from "../src/lib/codec";
import {
	DEFAULT_RELAY_URL,
	encodeBase64Url,
	formatCollabLink,
	normalizeLanRelayUrl,
	packEnvelope,
	parseCollabLink,
	unpackEnvelope,
	withLanRelays,
} from "../src/lib/link";
import {
	LOCAL_RELAY_COOLDOWN_MS,
	LocalRelayHealth,
	lanAllowedOn,
	lanRelayToTry,
	relayToTry,
} from "../src/lib/relay-route";
import { CollabSocket } from "../src/lib/socket";

const KEY = Uint8Array.from({ length: 32 }, (_, i) => i);
const TOKEN = Uint8Array.from({ length: 16 }, (_, i) => 0xf0 + i);
const ROOM = "HomeNetRoom_12345";
const LAN_A = "ws://192.168.1.20:7468";
const LAN_B = "ws://10.0.0.5:7469";

describe("links carrying home network relays", () => {
	it("round-trips lan= beside local=, in order, and keeps the key and write token", () => {
		const link = formatCollabLink(DEFAULT_RELAY_URL, ROOM, KEY, TOKEN, "ws://127.0.0.1:7467", [LAN_A, LAN_B]);
		expect(link).toBe(
			`my.omp.sh/r/${ROOM}.${encodeBase64Url(new Uint8Array([...KEY, ...TOKEN]))}?local=127.0.0.1:7467&lan=192.168.1.20:7468&lan=10.0.0.5:7469`,
		);
		const parsed = parseCollabLink(link);
		if ("error" in parsed) throw new Error(parsed.error);
		expect(parsed.lanWsUrls).toEqual([`${LAN_A}/r/${ROOM}`, `${LAN_B}/r/${ROOM}`]);
		expect(parsed.localWsUrl).toBe(`ws://127.0.0.1:7467/r/${ROOM}`);
		expect(parsed.wsUrl).toBe(`${DEFAULT_RELAY_URL}/r/${ROOM}`);
		expect(parsed.key).toEqual(KEY);
		expect(parsed.writeToken).toEqual(TOKEN);
	});

	it("leaves links without lan= exactly as before, and a lan-only link names its relay explicitly", () => {
		expect(formatCollabLink(DEFAULT_RELAY_URL, ROOM, KEY)).toBe(`${ROOM}.${encodeBase64Url(KEY)}`);
		const lanOnly = formatCollabLink(DEFAULT_RELAY_URL, ROOM, KEY, undefined, undefined, [LAN_A]);
		expect(lanOnly.startsWith("my.omp.sh/r/")).toBe(true);
		const parsed = parseCollabLink(lanOnly);
		if ("error" in parsed) throw new Error(parsed.error);
		expect(parsed.localWsUrl).toBeUndefined();
		expect(parsed.lanWsUrls).toEqual([`${LAN_A}/r/${ROOM}`]);
	});

	it("drops addresses that are not private, never the link", () => {
		const text = `my.omp.sh/r/${ROOM}.${encodeBase64Url(KEY)}`;
		const query =
			"?lan=8.8.8.8:7468&lan=relay.example.com:7468&lan=192.168.1.20&lan=192.168.1.20:7468/x&lan=192.168.1.21:7468";
		const parsed = parseCollabLink(`${text}${query}`);
		if ("error" in parsed) throw new Error(parsed.error);
		expect(parsed.lanWsUrls).toEqual([`ws://192.168.1.21:7468/r/${ROOM}`]);
		expect(() =>
			formatCollabLink(DEFAULT_RELAY_URL, ROOM, KEY, undefined, undefined, ["ws://8.8.8.8:7468"]),
		).toThrow();
	});

	it("accepts private, link-local, tailnet and unique local addresses only, and caps how many a link names", () => {
		for (const ok of [
			"192.168.0.2:1",
			"10.1.2.3:1",
			"172.16.0.1:1",
			"172.31.255.1:1",
			"169.254.1.1:1",
			"100.64.0.1:1",
			"[fd12:3456::1]:1",
		]) {
			expect(normalizeLanRelayUrl(ok)).not.toBeNull();
		}
		for (const bad of [
			"172.32.0.1:1",
			"100.128.0.1:1",
			"127.0.0.1:1",
			"localhost:1",
			"192.168.1.1",
			"ws://192.168.1.1:1/path",
			"[2001:db8::1]:1",
		]) {
			expect(normalizeLanRelayUrl(bad)).toBeNull();
		}
		const many = Array.from({ length: 6 }, (_, i) => `ws://192.168.1.${i + 2}:7468`);
		const parsed = parseCollabLink(formatCollabLink(DEFAULT_RELAY_URL, ROOM, KEY, undefined, undefined, many));
		if ("error" in parsed) throw new Error("link did not parse");
		expect(parsed.lanWsUrls).toHaveLength(3);
	});

	it("adds, replaces and removes lan= on a link omp built, inside its web link and out", () => {
		const base = formatCollabLink(DEFAULT_RELAY_URL, ROOM, KEY, TOKEN, "ws://127.0.0.1:7467");
		const web = `https://my.omp.sh/#${base}`;
		const withLan = withLanRelays(web, [LAN_A]);
		expect(withLan.startsWith("https://my.omp.sh/#my.omp.sh/r/")).toBe(true);
		const parsed = parseCollabLink(withLan);
		if ("error" in parsed) throw new Error(parsed.error);
		expect(parsed.lanWsUrls).toEqual([`${LAN_A}/r/${ROOM}`]);
		expect(parsed.localWsUrl).toBe(`ws://127.0.0.1:7467/r/${ROOM}`);
		expect(parsed.writeToken).toEqual(TOKEN);
		expect(withLanRelays(withLan, [LAN_B])).toBe(withLanRelays(web, [LAN_B]));
		expect(withLanRelays(withLan, [])).toBe(web);
		// A bare room link (the companion's own) gains an explicit relay; one that does not parse is left alone.
		const room = withLanRelays(`${ROOM}.${encodeBase64Url(KEY)}`, [LAN_A]);
		expect(parseCollabLink(room)).toMatchObject({ lanWsUrls: [`${LAN_A}/r/${ROOM}`] });
		expect(withLanRelays("not a link", [LAN_A])).toBe("not a link");
	});
});

describe("which relay a guest tries", () => {
	const LOCAL = `ws://127.0.0.1:7467/r/${ROOM}`;
	const LAN = [`${LAN_A}/r/${ROOM}`, `${LAN_B}/r/${ROOM}`];
	const PUBLIC = `wss://my.omp.sh/r/${ROOM}`;
	const choose = (health: LocalRelayHealth, over: Partial<Parameters<typeof relayToTry>[0]> = {}) =>
		relayToTry({
			localWsUrl: LOCAL,
			lanWsUrls: LAN,
			publicWsUrl: PUBLIC,
			touch: false,
			lanAllowed: true,
			health,
			now: 0,
			...over,
		});

	it("goes loopback, then each home network address, then the public relay as each one fails", () => {
		const health = new LocalRelayHealth();
		expect(choose(health)).toEqual({ url: LOCAL, route: "local" });
		health.markDown(LOCAL, "relay", 0);
		expect(choose(health)).toEqual({ url: LAN[0], route: "lan" });
		health.markDown(LAN[0]!, "relay", 0);
		expect(choose(health)).toEqual({ url: LAN[1], route: "lan" });
		health.markDown(LAN[1]!, "room", 0);
		expect(choose(health)).toEqual({ url: PUBLIC, route: "public" });
	});

	it("tries the home network again once its cooldown ends", () => {
		const health = new LocalRelayHealth();
		for (const url of [LOCAL, ...LAN]) health.markDown(url, "relay", 0);
		expect(choose(health, { now: LOCAL_RELAY_COOLDOWN_MS - 1 }).route).toBe("public");
		expect(choose(health, { now: LOCAL_RELAY_COOLDOWN_MS }).route).toBe("local");
	});

	it("skips the home network from a page that cannot open ws://, and on a phone still tries it (not loopback)", () => {
		const health = new LocalRelayHealth();
		expect(lanAllowedOn({ protocol: "https:" })).toBe(false);
		expect(lanAllowedOn({ protocol: "http:" })).toBe(true);
		expect(lanAllowedOn(null)).toBe(false);
		expect(choose(health, { lanAllowed: false, touch: true })).toEqual({ url: PUBLIC, route: "public" });
		expect(choose(health, { touch: true })).toEqual({ url: LAN[0], route: "lan" });
		expect(lanRelayToTry(undefined, true, health, 0)).toBeNull();
	});
});

describe("the home network listener", () => {
	let relay: LocalRelay | undefined;
	const sockets: WebSocket[] = [];
	afterEach(() => {
		for (const ws of sockets.splice(0)) ws.close(1000);
		relay?.stop();
		relay = undefined;
	});

	function guest(base: string, room = ROOM, init?: object): WebSocket {
		const ws = new WebSocket(`${base}/r/${room}?role=guest`, init as never);
		ws.binaryType = "arraybuffer";
		sockets.push(ws);
		return ws;
	}
	const opened = (ws: WebSocket) =>
		new Promise<"open" | number>(resolve => {
			ws.addEventListener("open", () => resolve("open"), { once: true });
			ws.addEventListener("close", event => resolve(event.code), { once: true });
		});

	/** The status line of `GET /r/<room>?role=guest` sent with `host` as its Host header: fetch cannot set that one. */
	async function statusLine(port: number, host: string): Promise<string> {
		const { promise, resolve } = Promise.withResolvers<string>();
		let text = "";
		const socket = await Bun.connect({
			hostname: "127.0.0.1",
			port,
			socket: {
				data(sock, data) {
					text += data.toString();
					resolve(text.split("\r\n")[0] ?? "");
					sock.end();
				},
				close() {
					resolve(text.split("\r\n")[0] ?? "");
				},
			},
		});
		socket.write(`GET /r/${ROOM}?role=guest HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
		return promise;
	}

	it("serves a room's guests and nothing else: no app, no pairing, no hosts", async () => {
		const app = new Response("the app");
		relay = startLocalRelay(0, { refuseMissingRooms: true, app: () => app.clone() });
		const lan = relay.listenLan("127.0.0.1", 0);
		const http = `http://127.0.0.1:${lan.port}`;

		// The loopback relay serves the app; the home network listener answers 404 to the same requests.
		expect(await (await fetch(`${relay.url.replace(/^ws:/, "http:")}/`)).text()).toBe("the app");
		for (const path of ["/", "/index.html", "/pair", "/api/pair?invite=x", "/r/short", "/r"]) {
			expect((await fetch(`${http}${path}`)).status).toBe(404);
		}
		// A room path without a guest role, or as a host, is refused too.
		expect((await fetch(`${http}/r/${ROOM}`)).status).toBe(404);
		expect((await fetch(`${http}/r/${ROOM}?role=host`)).status).toBe(404);
		expect((await fetch(`${http}/r/${ROOM}?role=guest`, { method: "POST" })).status).toBe(404);
		// A room that does not exist is refused before any upgrade.
		expect((await fetch(`${http}/r/${ROOM}?role=guest`)).status).toBe(404);
		// A host cannot be created through it.
		expect(await opened(new WebSocket(`ws://127.0.0.1:${lan.port}/r/${ROOM}?role=host`))).not.toBe("open");
		// A name in `Host` is refused, so a rebound DNS name cannot reach it; an address is fine.
		expect(await statusLine(lan.port, "evil.example")).toContain(" 403 ");
		expect(await statusLine(lan.port, `192.168.1.20:${lan.port}`)).toContain(" 404 ");
		// A page from another site is refused; a page served on its own computer's loopback is not.
		relay.stop();
		relay = startLocalRelay(0, { refuseMissingRooms: true, allowedOrigins: ["https://my.omp.sh"] });
		const lan2 = relay.listenLan("127.0.0.1", 0);
		const host = new WebSocket(`${relay.url}/r/${ROOM}?role=host`);
		sockets.push(host);
		await opened(host);
		const origin = (value: string) => guest(`ws://127.0.0.1:${lan2.port}`, ROOM, { headers: { Origin: value } });
		expect(await opened(origin("https://evil.example"))).not.toBe("open");
		expect(await opened(origin("http://127.0.0.1:9999"))).toBe("open");
	}, 5_000);

	it("carries sealed frames between a guest on the network and the host on loopback, and stops with the setting", async () => {
		relay = startLocalRelay(0, { refuseMissingRooms: true });
		const lan = relay.listenLan("127.0.0.1", 0);
		const host = new WebSocket(`${relay.url}/r/${ROOM}?role=host`);
		host.binaryType = "arraybuffer";
		sockets.push(host);
		await opened(host);
		const joined = new Promise<unknown>(resolve =>
			host.addEventListener("message", event => resolve(JSON.parse(event.data as string)), { once: true }),
		);
		const remote = guest(`ws://127.0.0.1:${lan.port}`);
		expect(await opened(remote)).toBe("open");
		expect(await joined).toEqual({ t: "peer-joined", peer: 1 });
		const received = new Promise<ReturnType<typeof unpackEnvelope>>(resolve =>
			host.addEventListener("message", event => resolve(unpackEnvelope(new Uint8Array(event.data as ArrayBuffer))), {
				once: true,
			}),
		);
		remote.send(packEnvelope(0, Uint8Array.of(7)));
		expect(await received).toEqual({ peerId: 1, payload: Uint8Array.of(7) });

		const closed = new Promise<number>(resolve =>
			remote.addEventListener("close", e => resolve(e.code), { once: true }),
		);
		lan.stop();
		await closed;
		// The room and the loopback relay are untouched.
		expect(host.readyState).toBe(WebSocket.OPEN);
		await expect(fetch(`http://127.0.0.1:${lan.port}/`)).rejects.toThrow();
	}, 5_000);
});

describe("addresses the companion listens on", () => {
	const nic = (address: string, over: object = {}) => ({
		address,
		netmask: "255.255.255.0",
		family: "IPv4" as const,
		mac: "00:00:00:00:00:00",
		internal: false,
		cidr: `${address}/24`,
		...over,
	});

	it("keeps real private IPv4 addresses, home ranges first, and skips loopback, containers, VM bridges and public ones", () => {
		const interfaces: NetworkInterfaces = {
			lo0: [nic("127.0.0.1", { internal: true })],
			utun3: [nic("100.100.1.1")],
			en0: [nic("10.0.0.7"), nic("fe80::1", { family: "IPv6" }), nic("203.0.113.9")],
			en1: [nic("192.168.1.20")],
			bridge100: [nic("192.168.64.1")],
			docker0: [nic("172.17.0.1")],
			vmnet8: [nic("172.16.5.1")],
		};
		expect(privateLanAddresses(interfaces)).toEqual(["192.168.1.20", "10.0.0.7", "100.100.1.1"]);
	});

	it("follows the network: listens on a new address, drops one that left, keeps its port, and stops when switched off", () => {
		let addresses: NetworkInterfaces = { en0: [nic("192.168.1.20")] };
		const listening = new Map<string, number>();
		const fake = {
			listenLan(hostname: string, port: number) {
				listening.set(hostname, port);
				return { hostname, port, stop: () => listening.delete(hostname) };
			},
		};
		const home = new HomeNetwork({ relay: fake, interfaces: () => addresses });
		expect(home.endpoints()).toEqual([]);
		home.enable();
		expect(home.endpoints()).toEqual(["ws://192.168.1.20:7468"]);
		addresses = { en0: [nic("192.168.1.20")], en1: [nic("10.0.0.7")] };
		home.refresh();
		expect(home.endpoints()).toEqual(["ws://192.168.1.20:7468", "ws://10.0.0.7:7468"]);
		addresses = { en1: [nic("10.0.0.7")] };
		home.refresh();
		expect(home.endpoints()).toEqual(["ws://10.0.0.7:7468"]);
		addresses = {};
		home.refresh();
		expect(home.endpoints()).toEqual([]);
		addresses = { en0: [nic("192.168.5.9")] };
		home.refresh();
		expect(home.endpoints()).toEqual(["ws://192.168.5.9:7468"]);
		home.disable();
		expect(home.enabled).toBe(false);
		expect(home.endpoints()).toEqual([]);
		expect(listening.size).toBe(0);
	});

	it("moves to the next port when the preferred one is taken by something else", () => {
		const taken = new Set([7468, 7469]);
		const fake = {
			listenLan(hostname: string, port: number) {
				if (taken.has(port)) throw Object.assign(new Error("in use"), { code: "EADDRINUSE" });
				return { hostname, port, stop: () => {} };
			},
		};
		const home = new HomeNetwork({ relay: fake, interfaces: () => ({ en0: [nic("192.168.1.20")] }) });
		home.enable();
		expect(home.endpoints()).toEqual(["ws://192.168.1.20:7470"]);
		home.disable();
	});
});

describe("a guest socket with a home network relay", () => {
	const relays: LocalRelay[] = [];
	const raw: WebSocket[] = [];
	afterEach(() => {
		for (const ws of raw.splice(0)) ws.close(1000);
		for (const relay of relays.splice(0)) relay.stop();
	});

	/** A relay holding `room`, with a raw host socket that reports each guest the relay lets in. */
	async function relayWithRoom(room: string): Promise<{ relay: LocalRelay; joins: number[] }> {
		const relay = startLocalRelay(0, { refuseMissingRooms: true });
		relays.push(relay);
		const host = new WebSocket(`${relay.url}/r/${room}?role=host`);
		raw.push(host);
		const joins: number[] = [];
		host.addEventListener("message", event => {
			const control = JSON.parse(event.data as string) as { t: string; peer: number };
			if (control.t === "peer-joined") joins.push(control.peer);
		});
		await new Promise(resolve => host.addEventListener("open", resolve, { once: true }));
		return { relay, joins };
	}

	async function joined(joins: number[]): Promise<boolean> {
		const deadline = Date.now() + 3_000;
		while (joins.length === 0 && Date.now() < deadline) await Bun.sleep(10);
		return joins.length > 0;
	}

	const guest = (room: string, publicRelay: LocalRelay, lan: string[], lanAllowed: boolean): CollabSocket => {
		const socket = new CollabSocket({
			wsUrl: `${publicRelay.url}/r/${room}`,
			lanWsUrls: lan.map(url => `${url}/r/${room}`),
			lanAllowed,
			role: "guest",
			key: importRoomKey(KEY),
		});
		sockets.push(socket);
		socket.connect();
		return socket;
	};
	const sockets: CollabSocket[] = [];
	afterEach(() => {
		for (const socket of sockets.splice(0)) socket.close();
	});

	it("joins through the home network when it answers, and never touches the public relay", async () => {
		const room = "LanSocketRoom_1";
		const home = await relayWithRoom(room);
		const away = await relayWithRoom(room);
		const lan = home.relay.listenLan("127.0.0.1", 0);
		guest(room, away.relay, [`ws://127.0.0.1:${lan.port}`], true);
		expect(await joined(home.joins)).toBe(true);
		expect(away.joins).toEqual([]);
	});

	it("falls back to the public relay at once when the home network does not answer", async () => {
		const room = "LanSocketRoom_2";
		const home = await relayWithRoom(room);
		const away = await relayWithRoom(room);
		const lan = home.relay.listenLan("127.0.0.1", 0);
		const dead = `ws://127.0.0.1:${lan.port}`;
		lan.stop();
		guest(room, away.relay, [dead], true);
		expect(await joined(away.joins)).toBe(true);
		expect(home.joins).toEqual([]);
	});

	it("falls back when the home network relay does not hold the room", async () => {
		const room = "LanSocketRoom_3";
		const home = await relayWithRoom("SomeOtherRoom_99");
		const away = await relayWithRoom(room);
		const lan = home.relay.listenLan("127.0.0.1", 0);
		guest(room, away.relay, [`ws://127.0.0.1:${lan.port}`], true);
		expect(await joined(away.joins)).toBe(true);
	});

	it("does not try the home network from a page that cannot open ws://", async () => {
		const room = "LanSocketRoom_4";
		const home = await relayWithRoom(room);
		const away = await relayWithRoom(room);
		const lan = home.relay.listenLan("127.0.0.1", 0);
		guest(room, away.relay, [`ws://127.0.0.1:${lan.port}`], false);
		expect(await joined(away.joins)).toBe(true);
		expect(home.joins).toEqual([]);
	});
});
