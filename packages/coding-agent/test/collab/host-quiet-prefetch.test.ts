/**
 * Contract: a guest that says `hello.prefetch` (the web app warming its transcript copy in the
 * background) must not show up in the host's terminal. It draws no join or leave notice and does not
 * count as a participant, while an ordinary guest still does both; the host advertises
 * `quiet-prefetch` so a client knows it may send the field. The relay lets the host neither withhold a
 * broadcast from one peer nor close its connection, so the bound is on invisibility: a quiet peer is
 * view-only, is announced and listed once its snapshot has been out a few seconds (or 20 s after its
 * hello), and a second quiet hello within a minute of the first is announced at once.
 */
import { afterEach, expect, it, spyOn } from "bun:test";
import { joinRawGuest, runDeferred, startHost } from "../helpers/tcodingagen21";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";
import {
	type HostObservations,
	instrumentRelay,
	makeHostContext,
	makeSnapshot,
	waitFor,
} from "./helpers/throttled-host";

let mock: ReturnType<typeof spyOn<typeof globalThis, "setTimeout">> | undefined;
let now: ReturnType<typeof spyOn<typeof Date, "now">> | undefined;

/** Holds back the host's grace timer (3 s) instead of waiting for it; every other timer runs as usual. */
function holdGraceTimer(): { fire(): Promise<void> } {
	const real = globalThis.setTimeout;
	const held: (() => void)[] = [];
	mock = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...args: unknown[]) => {
		if (ms !== 3_000) return real(fn, ms, ...args);
		held.push(fn);
		// A real, already-idle handle: the host calls `unref` on it and clears it.
		return real(() => {}, 0);
	}) as typeof setTimeout);
	return {
		async fire() {
			await waitFor(() => held.length > 0, "the host never armed its grace timer");
			for (const fn of held.splice(0)) fn();
		},
	};
}

afterEach(async () => {
	mock?.mockRestore();
	mock = undefined;
	now?.mockRestore();
	now = undefined;
	try {
		await runDeferred();
	} finally {
		uninstallInMemoryRelay();
	}
});

it("keeps a prefetch guest out of the join and leave notices and the participant count", async () => {
	instrumentRelay(installInMemoryRelay(), { throttle: false });
	const seen: HostObservations = { notices: [], participantCounts: [] };
	const host = await startHost(makeHostContext(makeSnapshot(), seen));

	const prefetch = await joinRawGuest(host.viewLink, { name: "prefetch", prefetch: true });
	const welcome = await prefetch.expect("welcome");
	expect(welcome.features).toContain("quiet-prefetch");
	await waitFor(() => seen.participantCounts.length > 0, "host never updated its status after the prefetch joined");
	expect(seen.participantCounts.at(-1)).toBe(1);

	// An ordinary guest joining beside it is counted alone, and announced.
	const viewer = await joinRawGuest(host.viewLink, { name: "viewer" });
	await viewer.expect("welcome");
	await waitFor(
		() => seen.notices.some(notice => notice.includes("viewer joined")),
		"viewer's join was not announced",
	);
	expect(seen.participantCounts.at(-1)).toBe(2);

	prefetch.close();
	viewer.close();
	await waitFor(() => seen.notices.some(notice => notice.includes("viewer left")), "viewer's leave was not announced");
	expect(seen.notices.filter(notice => notice.includes("prefetch"))).toEqual([]);
	expect(seen.participantCounts.at(-1)).toBe(1);
	expect(Math.max(...seen.participantCounts)).toBe(2);
}, 15_000);

async function openRoom() {
	instrumentRelay(installInMemoryRelay(), { throttle: false });
	const seen: HostObservations = { notices: [], participantCounts: [] };
	const host = await startHost(makeHostContext(makeSnapshot(), seen));
	return { host, seen };
}

it("announces a prefetch guest that stays connected after its snapshot, and keeps it view-only", async () => {
	const { host, seen } = await openRoom();
	const grace = holdGraceTimer();
	// A full link with the write token: a quiet peer is read-only whatever it sends.
	const snapshotDone = Promise.withResolvers<void>();
	const lingerer = await joinRawGuest(host.link, {
		name: "lingerer",
		prefetch: true,
		onFrame: frame => {
			if (frame.t === "snapshot-chunk" && frame.final) snapshotDone.resolve();
		},
	});
	const welcome = await lingerer.expect("welcome");
	expect(welcome.readOnly).toBe(true);
	await snapshotDone.promise;
	await waitFor(() => seen.participantCounts.length > 0, "host never updated its status");
	expect(seen.participantCounts.at(-1)).toBe(1);
	expect(seen.notices.filter(notice => notice.includes("lingerer"))).toEqual([]);

	// It did not leave on its own: once the snapshot has been out for the grace period it is a visible guest.
	await grace.fire();
	await waitFor(
		() => seen.notices.some(notice => notice.includes("lingerer joined")),
		"the lingering guest stayed hidden",
	);
	expect(seen.participantCounts.at(-1)).toBe(2);
}, 15_000);

it("honours a second quiet hello only a minute after the first", async () => {
	const { host, seen } = await openRoom();
	const first = await joinRawGuest(host.viewLink, { name: "first", prefetch: true });
	await first.expect("welcome");
	const second = await joinRawGuest(host.viewLink, { name: "second", prefetch: true });
	await second.expect("welcome");
	await waitFor(() => seen.notices.some(notice => notice.includes("second joined")), "the repeat was never announced");
	expect(seen.notices.some(notice => notice.includes("first"))).toBe(false);

	const realNow = Date.now();
	now = spyOn(Date, "now").mockImplementation(() => realNow + 60_000);
	const third = await joinRawGuest(host.viewLink, { name: "third", prefetch: true });
	await third.expect("welcome");
	await Bun.sleep(50);
	expect(seen.notices.some(notice => notice.includes("third"))).toBe(false);
}, 15_000);
