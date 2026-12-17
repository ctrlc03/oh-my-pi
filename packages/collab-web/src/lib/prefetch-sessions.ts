/**
 * Warming the device transcript store for the sessions the user is likely to open next, so opening one
 * shows its transcript at once and the host sends only what followed (see `replica-cache.ts`).
 *
 * A prefetch joins the room like a guest named {@link PREFETCH_NAME} (`hello.prefetch`, which hosts that
 * advertise `quiet-prefetch` keep out of their terminal), without the link's write token and
 * without the room's offline prompt queue (see {@link GuestClient}'s `prefetch` option), waits for the
 * snapshot to complete (the client saves it), and leaves. Only the decisions live here, as plain
 * functions; `use-prefetch-sessions.ts` runs them.
 */

import { GuestClient } from "./client";
import type { QuietHosts } from "./prefetch-hosts";
import type { RecentRoom } from "./rooms";
import { readJson, writeJson } from "./storage";

/** The display name a prefetch joins under, so the host's participant list shows what it is. */
export const PREFETCH_NAME = "prefetch";
/** Most recently used rooms considered, the open one excluded. */
export const PREFETCH_ROOMS = 5;
/** A room warmed or left this recently is not fetched again. */
export const FRESH_MS = 5 * 60_000;
/** A room that has not completed by then (a hibernated or ended session never welcomes) is given up on. */
export const PREFETCH_TIMEOUT_MS = 20_000;
/** How long the app is left alone before the first prefetch. */
export const PREFETCH_IDLE_MS = 5_000;

const WARM_KEY = "omp.collab.warm";
const MAX_WARM = 50;

/** When each room's saved transcript was last known to match its host, epoch ms. */
export type WarmTimes = Readonly<Record<string, number>>;

export function loadWarm(): WarmTimes {
	const raw = readJson(WARM_KEY);
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
	const warm: Record<string, number> = {};
	for (const [roomId, at] of Object.entries(raw)) if (typeof at === "number") warm[roomId] = at;
	return warm;
}

/** Record that the room's saved transcript matched its host at `at`; the oldest records beyond a cap are dropped. */
export function markWarm(roomId: string, at = Date.now()): void {
	const entries = Object.entries({ ...loadWarm(), [roomId]: at }).sort((a, b) => b[1] - a[1]);
	writeJson(WARM_KEY, Object.fromEntries(entries.slice(0, MAX_WARM)));
}

export interface PrefetchPlan {
	/** Rooms on screen (the open session and the one beside it); never prefetched. */
	open: ReadonlySet<string>;
	warm: WarmTimes;
	/** Whether each room's host advertised `quiet-prefetch` when last joined; see `prefetch-hosts.ts`. */
	quiet: QuietHosts;
	/** Rooms that already timed out or ended during a prefetch this page load. */
	failed: ReadonlySet<string>;
	now: number;
}

/**
 * The rooms to prefetch, in order: the {@link PREFETCH_ROOMS} most recently used rooms other than the open
 * ones, minus those warmed within {@link FRESH_MS}, those that failed, and those whose host did not
 * advertise `quiet-prefetch` at its last welcome (unknown counts as not): an older host would print the
 * prefetch as a guest joining and leaving in its terminal. Taking the five before dropping any keeps the
 * set to the rooms the user actually returns to rather than reaching down the list. View links are fine:
 * a prefetch never uses the write token anyway.
 */
export function prefetchTargets(rooms: readonly RecentRoom[], plan: PrefetchPlan): RecentRoom[] {
	return rooms
		.filter(room => !plan.open.has(room.roomId))
		.sort((a, b) => b.lastSeen - a.lastSeen)
		.slice(0, PREFETCH_ROOMS)
		.filter(room => plan.quiet[room.roomId] === true && !plan.failed.has(room.roomId) && !isFresh(room, plan));
}

/** The saved transcript is as new as the room's last join or last prefetch, whichever is later. */
function isFresh(room: RecentRoom, plan: PrefetchPlan): boolean {
	const at = Math.max(plan.warm[room.roomId] ?? 0, room.lastSeen);
	return plan.now - at < FRESH_MS;
}

export interface PrefetchEnvironment {
	hidden: boolean;
	online: boolean;
	/** `navigator.connection.saveData`. */
	saveData: boolean;
}

/** Prefetching spends the user's data and the host's bandwidth, so only a visible, online page that did not ask to save data does it. */
export function prefetchAllowed(env: PrefetchEnvironment): boolean {
	return !env.hidden && env.online && !env.saveData;
}

/** {@link PrefetchEnvironment} of this page. */
export function currentEnvironment(): PrefetchEnvironment {
	// `connection` (Network Information API) is missing from lib.dom and from some browsers.
	const nav: Navigator & { connection?: { saveData?: boolean } } = navigator;
	return {
		hidden: document.visibilityState === "hidden",
		online: navigator.onLine,
		saveData: nav.connection?.saveData === true,
	};
}

export type PrefetchOutcome = "warmed" | "timeout" | "ended" | "aborted";

export interface PrefetchOptions {
	timeoutMs?: number;
	signal?: AbortSignal;
	/** Builds the client; replaced in tests. */
	make?: (link: string) => GuestClient;
}

/**
 * Joins the room as a prefetch client until its snapshot completes (the client has then saved it to the
 * device), the host ends it, the timeout passes, or `signal` aborts. The client is always closed.
 */
export function prefetchRoom(room: Pick<RecentRoom, "link">, options: PrefetchOptions = {}): Promise<PrefetchOutcome> {
	const { timeoutMs = PREFETCH_TIMEOUT_MS, signal } = options;
	const make = options.make ?? ((link: string) => new GuestClient(link, PREFETCH_NAME, undefined, { prefetch: true }));
	const { promise, resolve } = Promise.withResolvers<PrefetchOutcome>();
	let client: GuestClient;
	try {
		client = make(room.link);
	} catch {
		return Promise.resolve("ended");
	}
	let unsubscribe = (): void => {};
	const timer = setTimeout(() => finish("timeout"), timeoutMs);
	const onAbort = (): void => finish("aborted");
	function finish(outcome: PrefetchOutcome): void {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
		unsubscribe();
		client.close();
		resolve(outcome);
	}
	const check = (): void => {
		const snap = client.getSnapshot();
		if (snap.phase === "ended") finish("ended");
		else if (snap.phase === "live" && snap.loading === null) {
			// close() saves too; saving first keeps the write ahead of the socket teardown.
			client.persist();
			finish("warmed");
		}
	};
	if (signal?.aborted) {
		finish("aborted");
		return promise;
	}
	signal?.addEventListener("abort", onAbort, { once: true });
	unsubscribe = client.subscribe(check);
	client.connect();
	return promise;
}
