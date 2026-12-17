/**
 * Offline stand-in for the public collab relay (`wss://my.omp.sh`), and the loopback
 * relay the companion runs next to omp (see ./companion-local-relay).
 *
 * Speaks the exact relay contract the real clients expect:
 * - `GET /r/<roomId>?role=host|guest` upgrades to a WebSocket.
 * - The host creates the room; a second host is rejected with close 4009 and
 *   a guest joining a missing room with close 4004.
 * - Host binary frames: envelope peerId 0 broadcasts to every guest, peerId N
 *   targets that guest only — forwarded unchanged either way.
 * - Guest binary frames: the first 4 envelope bytes are rewritten to the
 *   sender's peerId, then forwarded to the host.
 * - TEXT control to the host: `{"t":"peer-joined","peer":N}` / `{"t":"peer-left","peer":N}`.
 * - Host disconnect: TEXT `{"t":"room-closed"}` to every guest, then close 4001
 *   and the room is garbage-collected.
 *
 * The relay never sees plaintext: payloads stay sealed end to end. It listens on
 * 127.0.0.1 only and answers only requests addressed to a loopback host name, so a
 * rebound DNS name cannot reach it; a browser that opens it must come from an allowed
 * origin, and a browser can never be a room's host.
 *
 * `LocalRelay.listenLan` opens a second kind of listener on a private network address (the companion's opt-in "home
 * network" setting): the same rooms, but guests only, and nothing else is ever served on it (no app, no hosts, no pairing).
 *
 * With an `app` handler the same server also answers ordinary HTTP requests (the companion serves the
 * web app this way, see ./local-app), and the origins it serves from join the allowed guest origins.
 */
import { rewriteEnvelopePeer, unpackEnvelope } from "../src/lib/link";

const ROOM_PATH_RE = /^\/r\/([A-Za-z0-9_-]{10,64})$/;
const LOOPBACK_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
/** A `Host` of a LAN listener: an IP address, never a name, so a rebound DNS name cannot reach it. */
const IP_HOST_RE = /^(\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:]+\])(:\d+)?$/i;
/** A browser page served from the computer it runs on, whatever its port: the desktop app on another computer joins from one. */
const LOOPBACK_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

const DEFAULT_PORT = 7466;

export interface LocalRelayOptions {
	/**
	 * Origins a browser may connect from (`https://user.github.io`). Requests that carry an
	 * `Origin` header from elsewhere are refused; requests without one (omp, the companion,
	 * tests) are not browsers and pass. Unset: any origin may join as a guest.
	 */
	allowedOrigins?: readonly string[];
	/**
	 * Refuse a guest's upgrade (HTTP 404) when its room does not exist, instead of upgrading and
	 * closing with 4004. A browser then sees the connection fail before it ever opens, so a
	 * client that tries this relay first falls back to another relay without having said hello.
	 */
	refuseMissingRooms?: boolean;
	/**
	 * Answers every request that is not a room (`/r/<roomId>?role=…`): the web app. The relay's own origins,
	 * `http://127.0.0.1:<port>` and `http://localhost:<port>`, are then allowed guest origins when `allowedOrigins` is set,
	 * because that is where the app's pages come from. Without it such requests get 404.
	 */
	app?: (request: Request) => Response | Promise<Response>;
}

interface SocketData {
	roomId: string;
	role: "host" | "guest";
	/** Assigned on open for guests; the host stays 0. */
	peerId: number;
}

type RelaySocket = Bun.ServerWebSocket<SocketData>;

interface Room {
	host: RelaySocket;
	guests: Map<number, RelaySocket>;
	nextPeerId: number;
}

/** A listener on a private network address; see {@link LocalRelay.listenLan}. */
export interface LanListener {
	/** The address it listens on. */
	hostname: string;
	port: number;
	/** Stops listening and drops the guests that joined through it; rooms and the loopback relay are untouched. */
	stop(): void;
}

export interface LocalRelay {
	/** ws://127.0.0.1:<port> — append `/r/<roomId>?role=…` to connect. */
	url: string;
	/**
	 * Serve this relay's rooms to guests on `hostname:port` as well (`port` 0: the operating system picks). Only
	 * `GET /r/<roomId>?role=guest` of a room that exists is answered; every other request gets 404, a `role=host`
	 * upgrade 404 too (rooms are hosted over loopback only), and a `Host` that is not an IP address 403. Throws what
	 * `Bun.serve` throws, `EADDRINUSE` among it.
	 */
	listenLan(hostname: string, port: number): LanListener;
	/** Closes every room and stops the server and its LAN listeners. Idempotent. */
	stop(): void;
}

export function startLocalRelay(port = 0, options: LocalRelayOptions = {}): LocalRelay {
	const rooms = new Map<string, Room>();

	/** A browser may join from the configured origins, plus this relay's own when it serves the app; from anywhere when none are configured. */
	const originAllowed = (origin: string): boolean =>
		options.allowedOrigins === undefined ||
		options.allowedOrigins.includes(origin) ||
		(options.app !== undefined &&
			(origin === `http://127.0.0.1:${server.port}` || origin === `http://localhost:${server.port}`));

	const websocket: Bun.WebSocketHandler<SocketData> = {
		open(ws: RelaySocket): void {
			const { roomId, role } = ws.data;
			if (role === "host") {
				if (rooms.has(roomId)) {
					ws.close(4009, "a host is already connected for this room");
					return;
				}
				rooms.set(roomId, { host: ws, guests: new Map(), nextPeerId: 1 });
				return;
			}
			const room = rooms.get(roomId);
			if (!room) {
				ws.close(4004, "no such room");
				return;
			}
			const peerId = room.nextPeerId++;
			ws.data.peerId = peerId;
			room.guests.set(peerId, ws);
			room.host.send(JSON.stringify({ t: "peer-joined", peer: peerId }));
		},
		message(ws: RelaySocket, message: string | Buffer): void {
			if (typeof message === "string") return; // clients never send TEXT
			const room = rooms.get(ws.data.roomId);
			if (!room) return;
			if (ws.data.role === "host") {
				const envelope = unpackEnvelope(message);
				if (!envelope) return;
				if (envelope.peerId === 0) {
					for (const guest of room.guests.values()) guest.send(message);
				} else {
					room.guests.get(envelope.peerId)?.send(message);
				}
				return;
			}
			if (message.byteLength < 4) return;
			rewriteEnvelopePeer(message, ws.data.peerId);
			room.host.send(message);
		},
		close(ws: RelaySocket): void {
			const { roomId, role, peerId } = ws.data;
			const room = rooms.get(roomId);
			if (!room) return;
			if (role === "host") {
				// Rejected second host: the live room is not ours to tear down.
				if (room.host !== ws) return;
				rooms.delete(roomId);
				closeGuests(room);
				room.guests.clear();
				return;
			}
			if (room.guests.delete(peerId)) {
				room.host.send(JSON.stringify({ t: "peer-left", peer: peerId }));
			}
		},
	};

	const lanListeners = new Set<Bun.Server<SocketData>>();
	const server = Bun.serve<SocketData>({
		port,
		hostname: "127.0.0.1",
		fetch(req, srv): Response | Promise<Response> | undefined {
			if (!LOOPBACK_HOST_RE.test(req.headers.get("host") ?? "")) return new Response("forbidden", { status: 403 });
			const url = new URL(req.url);
			const match = ROOM_PATH_RE.exec(url.pathname);
			const role = url.searchParams.get("role");
			if (!match || (role !== "host" && role !== "guest")) {
				return options.app ? options.app(req) : new Response("not found", { status: 404 });
			}
			const origin = req.headers.get("origin");
			if (origin !== null && (role === "host" || !originAllowed(origin))) {
				return new Response("forbidden", { status: 403 });
			}
			if (role === "guest" && options.refuseMissingRooms && !rooms.has(match[1]!)) {
				return new Response("no such room", { status: 404 });
			}
			const data: SocketData = { roomId: match[1]!, role, peerId: 0 };
			if (srv.upgrade(req, { data })) return undefined;
			return new Response("websocket upgrade required", { status: 426 });
		},
		websocket,
	});

	/** A browser on the home network joins from the configured origins, or from a page served on its own computer's loopback. */
	const lanOriginAllowed = (origin: string): boolean =>
		options.allowedOrigins === undefined ||
		options.allowedOrigins.includes(origin) ||
		LOOPBACK_ORIGIN_RE.test(origin);

	return {
		url: `ws://127.0.0.1:${server.port}`,
		listenLan(hostname: string, lanPort: number): LanListener {
			const lan = Bun.serve<SocketData>({
				port: lanPort,
				hostname,
				// Nothing but guest websockets of existing rooms is ever served here, whatever the path.
				fetch(req, srv): Response | undefined {
					if (!IP_HOST_RE.test(req.headers.get("host") ?? "")) return new Response("forbidden", { status: 403 });
					const url = new URL(req.url);
					const match = ROOM_PATH_RE.exec(url.pathname);
					if (req.method !== "GET" || !match || url.searchParams.get("role") !== "guest") {
						return new Response("not found", { status: 404 });
					}
					const origin = req.headers.get("origin");
					if (origin !== null && !lanOriginAllowed(origin)) return new Response("forbidden", { status: 403 });
					if (!rooms.has(match[1]!)) return new Response("no such room", { status: 404 });
					const data: SocketData = { roomId: match[1]!, role: "guest", peerId: 0 };
					if (srv.upgrade(req, { data })) return undefined;
					return new Response("websocket upgrade required", { status: 426 });
				},
				websocket,
			});
			lanListeners.add(lan);
			return {
				hostname,
				port: lan.port as number,
				stop(): void {
					if (lanListeners.delete(lan)) lan.stop(true);
				},
			};
		},
		stop(): void {
			for (const room of rooms.values()) {
				closeGuests(room);
				room.host.close(1001, "relay shutting down");
			}
			rooms.clear();
			for (const lan of lanListeners) lan.stop(true);
			lanListeners.clear();
			server.stop(true);
		},
	};
}
/** Tells every guest of `room` it closed, then closes their sockets. */
function closeGuests(room: Room): void {
	const closure = JSON.stringify({ t: "room-closed" });
	for (const guest of room.guests.values()) {
		guest.send(closure);
		guest.close(4001, "room closed");
	}
}

/** The `--port N` / `--port=N` flag (default 7466); exits with `<script>: invalid --port` when out of range. */
export function parsePortFlag(argv: readonly string[], script: string, minPort: number): number {
	let raw: string | undefined;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "--port") raw = argv[i + 1];
		else if (arg.startsWith("--port=")) raw = arg.slice("--port=".length);
	}
	if (raw === undefined) return DEFAULT_PORT;
	const port = Number(raw);
	if (!Number.isInteger(port) || port < minPort || port > 65_535) {
		console.error(`${script}: invalid --port ${raw}`);
		process.exit(1);
	}
	return port;
}

if (import.meta.main) {
	const relay = startLocalRelay(parsePortFlag(Bun.argv.slice(2), "local-relay", 0));
	let stopping = false;
	const shutdown = (): void => {
		if (stopping) return;
		stopping = true;
		relay.stop();
		process.exit(0);
	};
	console.log(`local collab relay listening on ${relay.url}`);
	console.log("connect with /r/<roomId>?role=host|guest; Ctrl+C stops the relay");
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
}
