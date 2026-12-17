/**
 * What the companion notices is wrong with its own computer, for the hosts frame's `health` list. The decisions are pure
 * functions over facts the caller gathers ({@link evaluateHealth}); the slow facts (which build `omp` is, whether the
 * scratch folder can exist) are read at start and every ten minutes ({@link collectSlowFacts}), the cheap ones (is the
 * public relay holding the room, is tmux there) are read every time the frame is built.
 *
 * Free disk space is not checked here: the disk guard has its own `disk` field.
 */

import * as path from "node:path";
import { compareForkTags, parseForkTag } from "@oh-my-pi/pi-coding-agent/cli/fork-release";
import type { CompanionHealthItem } from "../src/lib/companion";
import { gitCheckoutAbove, scratchRoot } from "./companion-scratch";

/** The public relay may be down this long before it is a problem: a normal reconnect takes up to about 40 s. */
export const RELAY_GRACE_MS = 60_000;
/** How often the slow facts are read again. */
export const SLOW_FACTS_MS = 10 * 60_000;
const BUILD_TIMEOUT_MS = 15_000;

/** The facts about the computer that are slow to read. */
export interface SlowFacts {
	/** `Build: <tag> (<repo>)` of the omp that starts sessions, as `omp companion --help` prints it; null when it does not say. */
	ompBuild: string | null;
	/** The git checkout that holds omp's scratch folder, which makes scratch sessions impossible; null when none does. */
	scratchBlockedBy: string | null;
}

export interface HealthFacts extends SlowFacts {
	relay: {
		/** The public relay holds this companion as host of the room. */
		open: boolean;
		/** How long it has not, while it does not. */
		downMs: number;
	};
	/** tmux, which sessions started from the app run in, is installed. */
	tmux: boolean;
	/** The build label of this companion (`<tag> (<repo>)`), or null when it runs from a checkout and has none worth comparing. */
	companionBuild: string | null;
}

/** The `<tag> (<repo>)` after `Build: ` in `omp companion --help`, or null. */
export function parseBuildLine(help: string): string | null {
	const match = /^Build: (.+)$/m.exec(help);
	return match?.[1]?.trim() || null;
}

/** `collab-v19.7.0-2 (owner/repo)` as its tag and repository. */
function splitBuild(label: string): { tag: string; repo: string | null } {
	const match = /^(\S+)(?: \((.*)\))?$/.exec(label.trim());
	return { tag: match?.[1] ?? label, repo: match?.[2] ?? null };
}

/** The item for sessions starting with an omp build other than this companion's; null when they match or cannot be told apart. */
function buildMismatch(companion: string | null, omp: string | null): CompanionHealthItem | null {
	if (companion === null || omp === null || companion === omp) return null;
	const mine = splitBuild(companion);
	const theirs = splitBuild(omp);
	const bothTagged = parseForkTag(mine.tag) !== null && parseForkTag(theirs.tag) !== null;
	if (bothTagged && mine.repo === theirs.repo) {
		const order = compareForkTags(theirs.tag, mine.tag);
		if (order === 0) return null;
		return order > 0
			? {
					id: "omp-build",
					level: "warning",
					message: `Sessions start with omp ${theirs.tag}, which is newer than this companion (${mine.tag}). The companion was not restarted after an update.`,
					fix: "Restart the companion so it runs the installed build.",
				}
			: {
					id: "omp-build",
					level: "warning",
					message: `Sessions start with omp ${theirs.tag}, which is older than this companion (${mine.tag}).`,
					fix: "Update omp, or point OMP_BIN at the build the companion runs.",
				};
	}
	return {
		id: "omp-build",
		level: "warning",
		message: `Sessions start with a different omp build (${omp}) than this companion runs (${companion}).`,
		fix: "Run omp and the companion from the same install, or update both.",
	};
}

/** Everything wrong, most serious first. Empty while the computer is fine. */
export function evaluateHealth(facts: HealthFacts): CompanionHealthItem[] {
	const items: CompanionHealthItem[] = [];
	if (!facts.tmux) {
		items.push({
			id: "tmux",
			level: "error",
			message: "tmux is not installed, so sessions cannot be started from the app.",
			fix: "Install tmux (brew install tmux, apt install tmux) and the companion picks it up.",
		});
	}
	if (!facts.relay.open && facts.relay.downMs >= RELAY_GRACE_MS) {
		items.push({
			id: "relay",
			level: "warning",
			message:
				"The public relay is not holding this computer's room. Devices that are not on this computer's network cannot reach it.",
			fix: "Check this computer's internet connection. If it is up, another companion may be using the same room.",
		});
	}
	const mismatch = buildMismatch(facts.companionBuild, facts.ompBuild);
	if (mismatch !== null) items.push(mismatch);
	if (facts.scratchBlockedBy !== null) {
		items.push({
			id: "scratch",
			level: "warning",
			message: `Sessions without a project cannot start: omp's config folder lies inside the git checkout ${facts.scratchBlockedBy}.`,
			fix: "Move the config folder (PI_CONFIG_DIR) outside any git checkout.",
		});
	}
	return items;
}

/** What a command printed, or null when it failed or did not finish in time. */
export type HelpRunner = (bin: string, args: string[]) => Promise<string | null>;

async function runHelp(bin: string, args: string[]): Promise<string | null> {
	try {
		const proc = Bun.spawn([bin, ...args], {
			stdout: "pipe",
			stderr: "pipe",
			stdin: "ignore",
			timeout: BUILD_TIMEOUT_MS,
			killSignal: "SIGKILL",
		});
		const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
		return code === 0 ? out : null;
	} catch {
		return null;
	}
}

/** The build label of the omp at `ompBin` (see {@link parseBuildLine}); null for one that predates the line or does not answer. */
export async function readOmpBuild(ompBin: string, run: HelpRunner = runHelp): Promise<string | null> {
	const help = await run(ompBin, ["companion", "--help"]);
	return help === null ? null : parseBuildLine(help);
}

/** Read the slow facts: spawns `omp companion --help` and walks up from the scratch folder looking for `.git`. */
export async function collectSlowFacts(input: {
	ompBin: string;
	configDir: string;
	run?: HelpRunner;
}): Promise<SlowFacts> {
	const [ompBuild, scratchBlockedBy] = await Promise.all([
		readOmpBuild(input.ompBin, input.run),
		scratchRoot(path.resolve(input.configDir)).then(
			root => gitCheckoutAbove(root),
			() => null,
		),
	]);
	return { ompBuild, scratchBlockedBy };
}
