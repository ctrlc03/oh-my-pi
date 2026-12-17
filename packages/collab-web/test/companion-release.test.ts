import { describe, expect, it } from "bun:test";
import {
	createReleaseWatcher,
	latestReleaseTag,
	RELEASE_RETRY_MS,
	RELEASE_TTL_MS,
	releaseStatus,
} from "../scripts/companion-release";

const release = (tag_name: string, extra: Record<string, unknown> = {}) => ({
	tag_name,
	draft: false,
	prerelease: false,
	...extra,
});

describe("latestReleaseTag", () => {
	it("orders tags by version, then build counter, not as text", () => {
		const listing = [
			release("collab-v19.7.0-2"),
			release("collab-v19.7.0-10"),
			release("collab-v19.6.9-30"),
			release("collab-v19.8.0-1"),
		];
		expect(latestReleaseTag(listing)).toBe("collab-v19.8.0-1");
		expect(latestReleaseTag(listing.slice(0, 2))).toBe("collab-v19.7.0-10");
		expect(latestReleaseTag([release("collab-v19.7.0-2"), release("collab-v19.7.0-10")])).toBe("collab-v19.7.0-10");
	});

	it("skips drafts, prereleases and tags of another shape", () => {
		expect(
			latestReleaseTag([
				release("collab-v19.9.0-1", { draft: true }),
				release("collab-v19.9.0-2", { prerelease: true }),
				release("v20.0.0"),
				release("collab-v19.7.0-2"),
			]),
		).toBe("collab-v19.7.0-2");
		expect(latestReleaseTag([])).toBeNull();
		expect(latestReleaseTag("rate limited")).toBeNull();
	});
});

describe("releaseStatus", () => {
	const base = { buildTag: "collab-v19.7.0-2", latestTag: "collab-v19.7.0-10", compiled: true, followsFork: true };

	it("offers a later build of the same version and a later version", () => {
		expect(releaseStatus(base)).toMatchObject({
			updateAvailable: true,
			canUpdate: true,
			latest: "collab-v19.7.0-10",
		});
		expect(releaseStatus({ ...base, latestTag: "collab-v19.8.0-1" }).updateAvailable).toBe(true);
	});

	it("offers nothing when this build is the newest or newer", () => {
		expect(releaseStatus({ ...base, latestTag: "collab-v19.7.0-2" }).updateAvailable).toBe(false);
		expect(releaseStatus({ ...base, latestTag: "collab-v19.6.9-40" }).updateAvailable).toBe(false);
		expect(releaseStatus({ ...base, latestTag: null }).updateAvailable).toBe(false);
	});

	it("treats a build with no release tag as older than every release", () => {
		const dev = releaseStatus({ ...base, buildTag: "dev" });
		expect(dev).toMatchObject({ current: null, updateAvailable: true });
		expect(releaseStatus({ ...base, buildTag: null }).current).toBeNull();
	});

	it("says why a checkout or an upstream build cannot update itself", () => {
		const checkout = releaseStatus({ ...base, compiled: false });
		expect(checkout.canUpdate).toBe(false);
		expect(checkout.reason).toContain("source checkout");
		const upstream = releaseStatus({ ...base, followsFork: false });
		expect(upstream).toMatchObject({ canUpdate: false, latest: null, updateAvailable: false });
	});
});

describe("createReleaseWatcher", () => {
	const listing = (...tags: string[]) => new Response(JSON.stringify(tags.map(tag => release(tag))));

	it("looks once an hour and serves the cached tag in between", async () => {
		let at = 0;
		let calls = 0;
		const watcher = createReleaseWatcher({
			repo: "ctrlc03/oh-my-pi",
			now: () => at,
			fetch: async url => {
				calls++;
				expect(url).toBe("https://api.github.com/repos/ctrlc03/oh-my-pi/releases?per_page=30");
				return listing("collab-v19.7.0-2", "collab-v19.7.0-10");
			},
		});
		expect(watcher.peek()).toBeNull();
		await watcher.refresh();
		expect(watcher.peek()).toBe("collab-v19.7.0-10");
		at = RELEASE_TTL_MS - 1;
		watcher.peek();
		expect(calls).toBe(1);
		at = RELEASE_TTL_MS;
		watcher.peek();
		await watcher.refresh();
		expect(calls).toBe(2);
	});

	it("tells the caller when the answer changed, and not when it did not", async () => {
		let tags = ["collab-v19.7.0-2"];
		let changes = 0;
		const watcher = createReleaseWatcher({
			repo: "a/b",
			fetch: async () => listing(...tags),
			onChange: () => changes++,
		});
		await watcher.refresh();
		await watcher.refresh();
		expect(changes).toBe(1);
		tags = ["collab-v19.7.0-2", "collab-v19.8.0-1"];
		await watcher.refresh();
		expect(changes).toBe(2);
	});

	it("does not ask again for ten minutes after a failure, and keeps the last answer", async () => {
		let at = 0;
		let calls = 0;
		let fail = false;
		const watcher = createReleaseWatcher({
			repo: "a/b",
			now: () => at,
			fetch: async () => {
				calls++;
				return fail ? new Response("nope", { status: 403 }) : listing("collab-v19.7.0-2");
			},
		});
		await watcher.refresh();
		fail = true;
		at = RELEASE_TTL_MS;
		watcher.peek();
		await Bun.sleep(0);
		expect(calls).toBe(2);
		expect(watcher.peek()).toBe("collab-v19.7.0-2");
		at += RELEASE_RETRY_MS - 1;
		watcher.peek();
		expect(calls).toBe(2);
		at += 1;
		watcher.peek();
		await Bun.sleep(0);
		expect(calls).toBe(3);
		await expect(watcher.refresh()).rejects.toThrow("403");
	});
});
