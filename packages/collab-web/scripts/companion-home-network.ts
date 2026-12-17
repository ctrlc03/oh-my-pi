/**
 * The companion's opt-in "home network connections": a second listener of its local relay on this computer's private
 * network addresses, so another computer on the same network (the desktop app on a MacBook) reaches the sessions it
 * hosts directly instead of through the public relay.
 *
 * What is exposed, and what is not: only `local-relay.ts`'s `listenLan`, which answers guest websockets of rooms that
 * exist and nothing else. Room traffic is sealed with the room key, which only the people holding a link have, so the
 * listener learns nothing and grants nothing beyond what the public relay would. The loopback relay, the web app, pairing
 * and the endpoint file stay on 127.0.0.1.
 *
 * It listens on each private address separately, never on all interfaces: a computer with a public address (a server, a
 * VM) does not expose the port there. The set of addresses is re-read on a timer, because a laptop changes networks.
 */
import * as os from "node:os";
import { MAX_LAN_RELAYS, normalizeLanRelayUrl } from "../src/lib/link";
import type { LanListener, LocalRelay } from "./local-relay";

/** Port tried first. The loopback relay uses 7467, so a link's two relays are easy to tell apart. */
export const HOME_NETWORK_PORT = 7468;
/** Consecutive ports tried from the preferred one when it is taken. */
const PORT_ATTEMPTS = 10;
/** How often the computer's addresses are read again. */
const REFRESH_MS = 30_000;

/** Interfaces that are never the home network: containers, virtual machine bridges, tunnels to other machines' loopbacks, loopback. */
const VIRTUAL_INTERFACE_RE = /^(lo|docker|br-|veth|virbr|vmnet|vboxnet|bridge|awdl|llw|anpi|ap\d|gif|stf|ipsec)/i;

/** What `os.networkInterfaces()` returns: interface name → its addresses. */
export type NetworkInterfaces = NodeJS.Dict<os.NetworkInterfaceInfo[]>;

/**
 * The private IPv4 addresses this computer can be reached at on a network, most likely home Wi-Fi or Ethernet first
 * (192.168/16, 10/8, 172.16/12, then link-local and 100.64/10 as Tailscale uses), at most {@link MAX_LAN_RELAYS}. Pure: the
 * interface table is a parameter.
 */
export function privateLanAddresses(interfaces: NetworkInterfaces): string[] {
	const found: { address: string; rank: number }[] = [];
	for (const [name, entries] of Object.entries(interfaces)) {
		if (VIRTUAL_INTERFACE_RE.test(name)) continue;
		for (const entry of entries ?? []) {
			if (entry.internal || entry.family !== "IPv4") continue;
			// The same rule a link's `lan=` is parsed with: an address a link could not carry is not worth listening on.
			if (normalizeLanRelayUrl(`${entry.address}:1`) === null) continue;
			const [a, b] = entry.address.split(".").map(Number) as [number, number];
			const rank = a === 192 ? 0 : a === 10 ? 1 : a === 172 && b >= 16 && b <= 31 ? 2 : 3;
			if (!found.some(known => known.address === entry.address)) found.push({ address: entry.address, rank });
		}
	}
	return found
		.sort((x, y) => x.rank - y.rank)
		.slice(0, MAX_LAN_RELAYS)
		.map(({ address }) => address);
}

export interface HomeNetworkOptions {
	relay: Pick<LocalRelay, "listenLan">;
	/** Port tried first; default {@link HOME_NETWORK_PORT}. */
	preferredPort?: number;
	/** Where addresses come from; default the operating system's. */
	interfaces?: () => NetworkInterfaces;
	log?: (line: string) => void;
}

/** The listeners on this computer's private addresses while the setting is on. */
export class HomeNetwork {
	readonly #relay: Pick<LocalRelay, "listenLan">;
	readonly #preferred: number;
	readonly #interfaces: () => NetworkInterfaces;
	readonly #log: (line: string) => void;
	readonly #listeners = new Map<string, LanListener>();
	/** Kept across address changes, so links already handed out stay right as long as the computer stays on the network. */
	#port: number | null = null;
	#timer: Timer | undefined;
	/** The last failure to listen on an address, so a persistent one is logged once, not every refresh. */
	readonly #failed = new Map<string, string>();

	constructor(options: HomeNetworkOptions) {
		this.#relay = options.relay;
		this.#preferred = options.preferredPort ?? HOME_NETWORK_PORT;
		this.#interfaces = options.interfaces ?? (() => os.networkInterfaces());
		this.#log = options.log ?? (() => {});
	}

	get enabled(): boolean {
		return this.#timer !== undefined;
	}

	/** Start listening, and keep the addresses current. Idempotent. */
	enable(): void {
		if (this.#timer !== undefined) return;
		this.#timer = setInterval(() => this.refresh(), REFRESH_MS);
		this.#timer.unref?.();
		this.refresh();
	}

	/** Stop listening on every address; the guests that joined that way fall back to the public relay. Idempotent. */
	disable(): void {
		clearInterval(this.#timer);
		this.#timer = undefined;
		for (const listener of this.#listeners.values()) listener.stop();
		this.#listeners.clear();
		this.#failed.clear();
	}

	/** Make the listeners match this computer's addresses now. */
	refresh(): void {
		if (this.#timer === undefined) return;
		const wanted = new Set(privateLanAddresses(this.#interfaces()));
		for (const [address, listener] of this.#listeners) {
			if (wanted.has(address)) continue;
			listener.stop();
			this.#listeners.delete(address);
			this.#log(`home network: stopped listening on ${address}`);
		}
		for (const address of wanted) {
			if (this.#listeners.has(address)) continue;
			const listener = this.#listen(address);
			if (listener !== null) {
				this.#listeners.set(address, listener);
				this.#failed.delete(address);
				this.#log(`home network: listening on ${address}:${listener.port}`);
			}
		}
	}

	/** `ws://<address>:<port>` of every listener, in the order links name them; empty while off or on no network. */
	endpoints(): string[] {
		return [...this.#listeners.values()].map(listener => `ws://${listener.hostname}:${listener.port}`);
	}

	#listen(address: string): LanListener | null {
		try {
			if (this.#port !== null) {
				try {
					return this.#relay.listenLan(address, this.#port);
				} catch (err) {
					if (!isAddressInUse(err)) throw err;
					// Another address of this computer still holds the port: this one is not usable (log below). With none
					// left, the port's owner is a stranger: look for another.
					if (this.#listeners.size > 0) throw err;
					this.#port = null;
				}
			}
			for (let port = this.#preferred; port < this.#preferred + PORT_ATTEMPTS && port <= 65_535; port++) {
				try {
					const listener = this.#relay.listenLan(address, port);
					this.#port = listener.port;
					return listener;
				} catch (err) {
					if (!isAddressInUse(err)) throw err;
				}
			}
			const listener = this.#relay.listenLan(address, 0);
			this.#port = listener.port;
			return listener;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			if (this.#failed.get(address) !== message) {
				this.#failed.set(address, message);
				this.#log(`home network: could not listen on ${address}: ${message}`);
			}
			return null;
		}
	}
}

function isAddressInUse(err: unknown): boolean {
	return (err as NodeJS.ErrnoException).code === "EADDRINUSE";
}
