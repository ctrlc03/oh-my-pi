/**
 * The app's "Update this computer" button: install the newest release of this companion's own omp binary and restart
 * the companion on it. `omp update` does the installing (checksum-verified, atomic replace); this decides whether to
 * run it, checks that it really installed something (it exits 0 for an install it may not touch, e.g. one a package
 * manager owns), and hands the restart to the service manager after the reply is out. Every effect is injected, so the
 * tests run it with fakes and never run an update or restart anything.
 *
 * Sessions that are running keep running: they were started from the binary file that existed then, and a replaced
 * file leaves their copy alone. They run the old build until they are restarted.
 */

import { compareForkTags, parseForkTag } from "@oh-my-pi/pi-coding-agent/cli/fork-release";
import type { CompanionRelease } from "../src/lib/companion";

/** Longest tail of the installer's output returned to the app. */
const OUTPUT_MAX_CHARS = 4_000;

/**
 * What `omp update` prints (see `refreshCompanionAfterVerifiedUpdate` in the coding agent) when it has already arranged
 * for the launchd agent to be reloaded: restarting it a second time from here would race that reload.
 */
const UPDATER_RESTARTS_RE =
	/The companion restarts in a few seconds|Restarted the companion so it runs the new version/;

export interface UpdateRun {
	/** Exit code; null when the timeout killed it. */
	code: number | null;
	/** Its output, colour-free. */
	output: string;
}

export interface SelfUpdateDeps {
	/** The release facts now: asks GitHub again rather than trusting the cache. */
	release(): Promise<CompanionRelease>;
	/** Run `omp update` with the companion's own binary. */
	runUpdate(): Promise<UpdateRun>;
	/** The build label of the binary on disk after the update (what the restart will run); null when it does not say. */
	installedBuild(): Promise<string | null>;
	/** Restart the companion once the reply is out; false when it cannot (started by hand: no service manager). */
	restart(): boolean;
	/** Added to the output when `restart` could not: how to restart a hand-started companion. */
	startedByHandHint: string;
}

export interface SelfUpdateResult {
	output: string;
	/** The companion restarts in a moment. */
	restarting: boolean;
}

export interface SelfUpdater {
	/** An update is running, whoever asked for it. */
	readonly updating: boolean;
	/** Why the last update failed; null before one, and after one that worked. */
	readonly lastError: string | null;
	/** Run the update for `deviceId`, the paired device that asked; rejects with the reason it was refused or failed. */
	run(deviceId: string | undefined): Promise<SelfUpdateResult>;
}

function tail(text: string): string {
	return text.length > OUTPUT_MAX_CHARS ? `…${text.slice(-OUTPUT_MAX_CHARS)}` : text;
}

/** The tag of a build label (`collab-v19.7.0-2 (owner/repo)`), or null for one without a fork tag. */
function tagOf(label: string | null): string | null {
	const tag = label?.split(" ")[0];
	return tag !== undefined && parseForkTag(tag) !== null ? tag : null;
}

export function createSelfUpdater(deps: SelfUpdateDeps, onChange: () => void = () => {}): SelfUpdater {
	let updating = false;
	let lastError: string | null = null;

	const fail = (message: string): never => {
		lastError = message;
		throw new Error(message);
	};

	return {
		get updating() {
			return updating;
		},
		get lastError() {
			return lastError;
		},
		async run(deviceId) {
			// Only a device that authenticated reaches the companion's request switch; this is the second lock, so a new
			// caller cannot run an update for nobody.
			if (deviceId === undefined) throw new Error("Only a device paired with this computer can update it.");
			if (updating) throw new Error("An update is already running on this computer.");
			updating = true;
			lastError = null;
			onChange();
			try {
				const release = await deps.release();
				if (!release.canUpdate) fail(release.reason ?? "This companion cannot update itself.");
				if (!release.updateAvailable) {
					fail(
						release.current === null ? "There is no newer release." : `${release.current} is the newest release.`,
					);
				}
				const { code, output } = await deps.runUpdate();
				const shown = tail(output);
				if (code === null) fail("omp update took too long and was stopped.");
				if (code !== 0) fail(shown || `omp update exited with ${code}.`);
				// `omp update` also exits 0 when it may not touch this install (a package manager owns it): the file
				// on disk must now be a newer build than the one running.
				const installed = tagOf(await deps.installedBuild());
				if (installed === null || compareForkTags(installed, release.current) <= 0) {
					fail(
						shown
							? `omp update did not install a newer build:\n${shown}`
							: "omp update did not install a newer build.",
					);
				}
				const restarting = UPDATER_RESTARTS_RE.test(output) || deps.restart();
				const note = restarting ? "" : `\n${deps.startedByHandHint}`;
				return { output: `${shown || `Installed ${installed}.`}${note}`, restarting };
			} finally {
				updating = false;
				onChange();
			}
		},
	};
}
