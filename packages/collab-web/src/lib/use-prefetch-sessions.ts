/**
 * Quietly warms the device transcript store for the user's recent sessions, one room at a time, so opening
 * one later is instant (see `prefetch-sessions.ts` for the rules). Runs once the app has been left alone
 * for a few seconds, pauses while the user is joining a session, and stops when the page is hidden, offline
 * or asked to save data.
 */

import { useEffect, useRef, useState } from "react";
import type { GuestClient } from "./client";
import {
	currentEnvironment,
	loadWarm,
	markWarm,
	PREFETCH_IDLE_MS,
	prefetchAllowed,
	prefetchRoom,
	prefetchTargets,
} from "./prefetch-sessions";
import { loadQuietHosts } from "./prefetch-hosts";
import { loadRooms, roomIdOf } from "./rooms";

/** Pause between two prefetches, so a burst of joins does not hold the relay. */
const GAP_MS = 1_000;

/** Whether the page may prefetch now, re-read when visibility, connectivity or the data-saver setting changes. */
function usePrefetchAllowed(): boolean {
	const [allowed, setAllowed] = useState(() => prefetchAllowed(currentEnvironment()));
	useEffect(() => {
		const update = (): void => setAllowed(prefetchAllowed(currentEnvironment()));
		const nav: Navigator & { connection?: EventTarget } = navigator;
		const connection = nav.connection;
		document.addEventListener("visibilitychange", update);
		window.addEventListener("online", update);
		window.addEventListener("offline", update);
		connection?.addEventListener("change", update);
		return () => {
			document.removeEventListener("visibilitychange", update);
			window.removeEventListener("online", update);
			window.removeEventListener("offline", update);
			connection?.removeEventListener("change", update);
		};
	}, []);
	return allowed;
}

/** True while the open session is still joining (or rejoining): its join has the bandwidth. */
function useJoining(client: GuestClient | null): boolean {
	const [joining, setJoining] = useState(false);
	useEffect(() => {
		if (!client) {
			setJoining(false);
			return;
		}
		const update = (): void => {
			const phase = client.getSnapshot().phase;
			setJoining(phase === "connecting" || phase === "reconnecting");
		};
		update();
		return client.subscribe(update);
	}, [client]);
	return joining;
}

/**
 * @param client the session on screen, if any
 * @param links links of the sessions on screen (the open one and the one beside it); their rooms are skipped
 */
export function usePrefetchSessions(client: GuestClient | null, links: readonly (string | null)[]): void {
	const allowed = usePrefetchAllowed();
	const joining = useJoining(client);
	/** Rooms that timed out or ended: not tried again before the page reloads. */
	const failed = useRef(new Set<string>());
	const openKey = links.map(link => (link === null ? "" : (roomIdOf(link) ?? ""))).join("\n");

	useEffect(() => {
		if (!allowed || joining) return;
		const open = new Set(openKey.split("\n").filter(roomId => roomId !== ""));
		const abort = new AbortController();
		const { signal } = abort;
		let timer: Timer | undefined;
		const next = async (): Promise<void> => {
			const [room] = prefetchTargets(loadRooms(), {
				open,
				warm: loadWarm(),
				quiet: loadQuietHosts(),
				failed: failed.current,
				now: Date.now(),
			});
			if (!room || signal.aborted) return;
			const outcome = await prefetchRoom(room, { signal });
			if (outcome === "aborted") return;
			if (outcome === "warmed") markWarm(room.roomId);
			else failed.current.add(room.roomId);
			timer = setTimeout(() => void next(), GAP_MS);
		};
		timer = setTimeout(() => void next(), PREFETCH_IDLE_MS);
		return () => {
			clearTimeout(timer);
			abort.abort();
		};
	}, [allowed, joining, openKey]);
}
