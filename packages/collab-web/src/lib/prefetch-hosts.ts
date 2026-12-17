/**
 * Which rooms' hosts honour `hello.prefetch` (feature `quiet-prefetch`). A host that predates it shows a
 * prefetch as a guest joining and leaving in its terminal, and nothing a client sends changes that, so a
 * room is prefetched only once an ordinary join has seen its host advertise the feature. Recorded from
 * the welcome of every ordinary join; a room never joined is unknown, and unknown is not prefetched.
 */

import { readJson, writeJson } from "./storage";

const QUIET_KEY = "omp.collab.quiet";
const MAX_ROOMS = 50;

/** Per room: whether the host's last welcome advertised `quiet-prefetch`. */
export type QuietHosts = Readonly<Record<string, boolean>>;

export function loadQuietHosts(): QuietHosts {
	const raw = readJson(QUIET_KEY);
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
	const hosts: Record<string, boolean> = {};
	for (const [roomId, quiet] of Object.entries(raw)) if (typeof quiet === "boolean") hosts[roomId] = quiet;
	return hosts;
}

/** Record what the room's host advertised in its latest welcome; the least recently recorded rooms beyond a cap are dropped. */
export function recordQuietHost(roomId: string, quiet: boolean): void {
	const hosts = loadQuietHosts();
	if (hosts[roomId] === quiet) return;
	const { [roomId]: _previous, ...rest } = hosts;
	writeJson(QUIET_KEY, Object.fromEntries(Object.entries({ ...rest, [roomId]: quiet }).slice(-MAX_ROOMS)));
}
