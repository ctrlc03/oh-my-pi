/**
 * Which release of its repository this companion could update to: the newest published `collab-v<semver>-<n>` release
 * (the one `omp update` installs), compared with the tag this binary was built from. The answer is cached for an hour
 * so a companion polled by phones makes one unauthenticated GitHub request an hour (the limit is 60 an hour per
 * address), and a failure is remembered for ten minutes so an offline computer does not retry on every frame.
 */

import { compareForkTags, parseForkTag, selectLatestForkRelease } from "@oh-my-pi/pi-coding-agent/cli/fork-release";
import type { CompanionRelease } from "../src/lib/companion";

/** How long a successful answer stays current. */
export const RELEASE_TTL_MS = 60 * 60_000;
/** How long a failed look is not repeated. */
export const RELEASE_RETRY_MS = 10 * 60_000;
const LISTING_TIMEOUT_MS = 20_000;
const PAGE_SIZE = 30;

export type ReleaseFetch = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * The newest published fork release tag in a GitHub release listing, or null. Tags are ordered by version and then
 * build counter, not as text (`collab-v19.7.0-10` is newer than `collab-v19.7.0-2`), and GitHub's own "latest" is not
 * used: it follows creation time, so republishing an old build would win.
 */
export function latestReleaseTag(releases: unknown): string | null {
	return selectLatestForkRelease(releases)?.tag ?? null;
}

/** What a binary built from `buildTag` can do about `latestTag`. */
export interface ReleaseFacts {
	/** The tag this binary was built from; null for a build with none. */
	buildTag: string | null;
	/** The newest published tag; null while unknown (not looked up yet, offline, no release). */
	latestTag: string | null;
	/** The companion is the compiled omp binary: only that can replace itself. */
	compiled: boolean;
	/** This build follows a fork's releases (`omp update` reads them); an upstream build updates elsewhere. */
	followsFork: boolean;
}

/** The release part of the hosts frame. `updating` and `error` are the self-updater's, added by the caller. */
export function releaseStatus(facts: ReleaseFacts): CompanionRelease {
	const current = facts.buildTag !== null && parseForkTag(facts.buildTag) !== null ? facts.buildTag : null;
	const latest = facts.followsFork ? facts.latestTag : null;
	// A build with no release tag (a checkout, a local compile) is older than every release.
	const updateAvailable = latest !== null && compareForkTags(latest, current) > 0;
	let reason: string | undefined;
	if (!facts.compiled) reason = "This companion runs from a source checkout. Update it with git.";
	else if (!facts.followsFork)
		reason = "This build follows upstream releases, not a fork's. Update it with omp update.";
	return { current, latest, updateAvailable, canUpdate: reason === undefined, ...(reason ? { reason } : {}) };
}

export interface ReleaseWatcherOptions {
	repo: string;
	fetch?: ReleaseFetch;
	now?: () => number;
	/** Called when a look finishes with an answer that differs from the one before, so the hosts frame can be sent again. */
	onChange?: () => void;
}

export interface ReleaseWatcher {
	/** The cached newest tag; starts a look in the background when the cache is stale. */
	peek(): string | null;
	/** Look now (no cache) and resolve with the newest tag; rejects when GitHub cannot be asked. */
	refresh(): Promise<string | null>;
}

/** GitHub's release listing of `repo`, cached; see the module comment. */
export function createReleaseWatcher(options: ReleaseWatcherOptions): ReleaseWatcher {
	const now = options.now ?? Date.now;
	const doFetch = options.fetch ?? ((url, init) => fetch(url, init));
	let latest: string | null = null;
	let nextLookAt = 0;
	let inflight: Promise<string | null> | null = null;

	const ask = async (): Promise<string | null> => {
		try {
			const response = await doFetch(`https://api.github.com/repos/${options.repo}/releases?per_page=${PAGE_SIZE}`, {
				headers: {
					Accept: "application/vnd.github+json",
					"X-GitHub-Api-Version": "2022-11-28",
					"User-Agent": "omp-collab-companion",
				},
				signal: AbortSignal.timeout(LISTING_TIMEOUT_MS),
			});
			if (!response.ok) throw new Error(`GitHub answered ${response.status} listing the releases`);
			const found = latestReleaseTag(await response.json());
			nextLookAt = now() + RELEASE_TTL_MS;
			if (found !== latest) {
				latest = found;
				options.onChange?.();
			}
			return found;
		} catch (err) {
			nextLookAt = now() + RELEASE_RETRY_MS;
			throw err;
		}
	};
	const look = (): Promise<string | null> => {
		if (inflight === null) {
			const started = ask().finally(() => {
				if (inflight === started) inflight = null;
			});
			inflight = started;
		}
		return inflight;
	};

	return {
		peek() {
			if (now() >= nextLookAt && inflight === null) look().catch(() => {});
			return latest;
		},
		refresh: look,
	};
}
