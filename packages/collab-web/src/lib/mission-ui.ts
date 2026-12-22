/**
 * Mission Control's open state and the clock its tiles tick on. The state is a module-level store like the palette's, so
 * a header button, the palette entry and the shortcut open the pane from anywhere without threading a callback through
 * the app, and the home screen (no session open) reaches it too.
 */

import { useSyncExternalStore } from "react";

let open = false;
const openListeners = new Set<() => void>();

function setOpen(next: boolean): void {
	if (next === open) return;
	open = next;
	for (const listener of openListeners) listener();
}

export function openMission(): void {
	setOpen(true);
}

export function closeMission(): void {
	setOpen(false);
}

function subscribeOpen(listener: () => void): () => void {
	openListeners.add(listener);
	return () => openListeners.delete(listener);
}

export function useMissionOpen(): boolean {
	return useSyncExternalStore(subscribeOpen, () => open);
}

/** One interval serves every ticking clock on screen, and runs only while one is mounted. */
const CLOCK_MS = 1000;
let clock = Date.now();
let clockTimer: Timer | undefined;
const clockListeners = new Set<() => void>();

function subscribeClock(listener: () => void): () => void {
	clockListeners.add(listener);
	if (clockListeners.size === 1) {
		clock = Date.now();
		clockTimer = setInterval(() => {
			clock = Date.now();
			for (const each of clockListeners) each();
		}, CLOCK_MS);
	}
	return () => {
		clockListeners.delete(listener);
		if (clockListeners.size === 0) clearInterval(clockTimer);
	};
}

/** The current time in epoch milliseconds, re-rendering the caller once a second. */
export function useNow(): number {
	return useSyncExternalStore(
		subscribeClock,
		() => clock,
		() => clock,
	);
}
