/**
 * What the app says about the versions it runs: its own build (the release tag recorded when it was packaged) and the
 * omp it starts the companion with. Plain texts for the menus and the About panel.
 */
import type { BuildInfo } from "./release";

/** `Build: <tag> (<repo>)` of `omp companion --help`, as the label after `Build: `; null when the help has none. */
export function parseOmpBuild(help: string): string | null {
	return /^Build: (.+)$/m.exec(help)?.[1]?.trim() || null;
}

/** The app's release tag, or what a build without one is. */
export function appVersionLabel(build: BuildInfo, appVersion: string): string {
	return build.tag ?? `${appVersion} (development build)`;
}

/** One line for the menus: `Version collab-v19.7.0-2`. */
export function versionLine(build: BuildInfo, appVersion: string): string {
	return `Version ${appVersionLabel(build, appVersion)}`;
}

/** What the app knows of its omp: its build label, `source checkout` for a checkout's companion, null while unread. */
export type OmpInfo = { kind: "build"; label: string } | { kind: "unreadable" } | { kind: "checkout" } | null;

/** One line for the menus: `omp collab-v19.7.0-2 (owner/repo)`. */
export function ompLine(info: OmpInfo): string {
	if (info === null) return "omp: looking…";
	switch (info.kind) {
		case "build":
			return `omp ${info.label}`;
		case "checkout":
			return "omp: running from a source checkout";
		case "unreadable":
			return "omp: build not reported";
	}
}
