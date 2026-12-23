/** The time a transcript block carries: the clock time today, with the date for any other day. */

import { useSyncExternalStore } from "react";

const CLOCK: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit" };
// Building a formatter costs far more than using one, and a transcript has hundreds of blocks.
const today = new Intl.DateTimeFormat(undefined, CLOCK);
const thisYear = new Intl.DateTimeFormat(undefined, { ...CLOCK, day: "numeric", month: "short" });
const anyYear = new Intl.DateTimeFormat(undefined, { ...CLOCK, day: "numeric", month: "short", year: "numeric" });
const full = new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeStyle: "medium" });

export interface BlockTimeText {
	/** `19:14`, `22 Dec, 19:14` or `22 Dec 2025, 19:14`, as the device's language writes them. */
	label: string;
	/** The whole date and the time to the second. */
	title: string;
}

/** Midnight at the start of the day `ms` falls in, on this device. */
export function dayStart(ms: number): number {
	return new Date(ms).setHours(0, 0, 0, 0);
}

/** How `timestamp` reads on the day that starts at `day`; null for one that is not a date. */
export function blockTime(timestamp: string, day: number): BlockTimeText | null {
	const at = Date.parse(timestamp);
	if (Number.isNaN(at)) return null;
	const sameYear = new Date(at).getFullYear() === new Date(day).getFullYear();
	const format = dayStart(at) === day ? today : sameYear ? thisYear : anyYear;
	return { label: format.format(at), title: full.format(at) };
}

const DAY_CHECK_MS = 30_000;
const listeners = new Set<() => void>();
let timer: Timer | undefined;

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	if (listeners.size === 1) {
		timer = setInterval(() => {
			for (const each of listeners) each();
		}, DAY_CHECK_MS);
	}
	return () => {
		listeners.delete(listener);
		if (listeners.size === 0) clearInterval(timer);
	};
}

const currentDay = (): number => dayStart(Date.now());

/** The start of today: the caller re-renders when the day changes, so yesterday's blocks gain their date. */
export function useDay(): number {
	return useSyncExternalStore(subscribe, currentDay, currentDay);
}
