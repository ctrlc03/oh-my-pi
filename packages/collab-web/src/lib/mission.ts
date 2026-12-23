/**
 * What Mission Control shows of the sessions on every paired computer, decided apart from the components so it can be
 * tested: each session's state, the order the tiles stand in, the line that says what it is doing, and the clocks.
 *
 * A host row from an older omp or companion carries less (no `activity`, no `busy`): what is missing is unknown, never
 * idle, so a session whose `busy` is unreported is its own state and an absent `activity` falls back to the todo list.
 */

import type { AnsiSpan } from "./ansi";
import type { CollabActivity, CompanionHost, CompanionPhase } from "./companion";
import { hostKey } from "./inbox";
import type { TodoProgress } from "./session-card";

/** Where a session stands, most urgent first (the order of {@link MISSION_STATES}). */
export type MissionState = "needs-you" | "working" | "background" | "unknown" | "idle" | "offline";

/** The order tiles are grouped in: what needs the reader, then what is working, then the quiet and the unreachable. */
export const MISSION_STATES: readonly MissionState[] = [
	"needs-you",
	"working",
	"background",
	"unknown",
	"idle",
	"offline",
];
/** Folded into one row by default: nothing happens in them. A session that does not report may well be working, so it is not one. */
export const QUIET_STATES: readonly MissionState[] = ["idle", "offline"];
/** The states whose tiles always show. */
export const LOUD_STATES: readonly MissionState[] = MISSION_STATES.filter(state => !QUIET_STATES.includes(state));

/** A group's heading and a state chip's word. */
export const STATE_LABEL: Record<MissionState, string> = {
	"needs-you": "Needs you",
	working: "Working",
	background: "Background",
	idle: "Idle",
	unknown: "Not reporting",
	offline: "Disconnected",
};

/** The part of a computer Mission Control reads: what the app holds as a `ComputerHandle`, less its client. */
export interface MissionComputer {
	id: string;
	name: string;
	snap: { phase: CompanionPhase; hosts: readonly CompanionHost[] };
}

/** One session tile's data. */
export interface MissionSession {
	/** Unique across computers: two computers can list the same instance id. */
	key: string;
	computerId: string;
	computerName: string;
	host: CompanionHost;
	state: MissionState;
}

/**
 * The state of a host row. A relay that dropped comes first: nobody can answer or join it, whatever else it reports.
 * `busy: null` is an omp that does not say, and stays unknown unless something else shows it is doing work.
 */
export function missionState(host: CompanionHost): MissionState {
	if (host.relayConnected === false) return "offline";
	if (host.inputRequired || host.inputKind !== undefined) return "needs-you";
	if (host.busy === true) return "working";
	if (host.backgroundWork === true || (host.activity?.subagents ?? 0) > 0) return "background";
	if (host.busy === null) return "unknown";
	return "idle";
}

/**
 * Every session of the computers that are connected, grouped by state (see {@link MISSION_STATES}) and in the order the
 * computers and their hosts were listed within a group, so a tile stays where it is from one poll to the next.
 * A computer that is reconnecting keeps the sessions it last listed, so a blip does not empty the grid; `away` names the
 * other computers that are not reachable, whose sessions are not listed.
 */
export function collectMission(computers: readonly MissionComputer[]): { sessions: MissionSession[]; away: string[] } {
	const sessions: MissionSession[] = [];
	const away: string[] = [];
	for (const computer of computers) {
		const { phase, hosts } = computer.snap;
		if (phase !== "live" && !(phase === "connecting" && hosts.length > 0)) {
			away.push(computer.name);
			continue;
		}
		for (const host of hosts) {
			sessions.push({
				key: hostKey(computer.id, host.instanceId),
				computerId: computer.id,
				computerName: computer.name,
				host,
				state: missionState(host),
			});
		}
	}
	const rank = new Map(MISSION_STATES.map((state, i) => [state, i]));
	// `Array.prototype.sort` is stable: equal ranks keep their listed order.
	sessions.sort((a, b) => rank.get(a.state)! - rank.get(b.state)!);
	return { sessions, away };
}

/** How the grid is laid out: grouped by state, or every session in one run with the fastest model first. */
export type MissionOrder = "state" | "speed";

export function parseMissionOrder(raw: unknown): MissionOrder {
	return raw === "speed" ? "speed" : "state";
}

/**
 * Fastest writing first; sessions without a measured speed come last, in the order they stood in. Compared as shown,
 * in whole tokens per second, so a hair's difference between two polls does not swap two tiles.
 */
export function bySpeed(sessions: readonly MissionSession[]): MissionSession[] {
	const rate = (session: MissionSession): number => Math.round(session.host.speed?.tokensPerSecond ?? 0);
	return sessions.toSorted((a, b) => rate(b) - rate(a));
}

export type MissionCounts = Record<MissionState, number>;

export function missionCounts(sessions: readonly Pick<MissionSession, "state">[]): MissionCounts {
	const counts: MissionCounts = { "needs-you": 0, working: 0, background: 0, idle: 0, unknown: 0, offline: 0 };
	for (const session of sessions) counts[session.state]++;
	return counts;
}

/** The summary's words for one session and for several, in reading order: what is happening first. */
const SUMMARY: readonly { state: MissionState; one: string; many: string }[] = [
	{ state: "working", one: "working", many: "working" },
	{ state: "needs-you", one: "needs you", many: "need you" },
	{ state: "background", one: "in background", many: "in background" },
	{ state: "idle", one: "idle", many: "idle" },
	{ state: "unknown", one: "not reporting", many: "not reporting" },
	{ state: "offline", one: "disconnected", many: "disconnected" },
];

/** The summary chips: the states that have sessions, in reading order. */
export function summaryParts(counts: MissionCounts): { state: MissionState; count: number; word: string }[] {
	return SUMMARY.flatMap(({ state, one, many }) => {
		const count = counts[state];
		return count === 0 ? [] : [{ state, count, word: count === 1 ? one : many }];
	});
}

/** `3 working · 1 needs you · 5 idle`: a state with none is left out. */
export function summaryText(counts: MissionCounts): string {
	const parts = summaryParts(counts).map(part => `${part.count} ${part.word}`);
	return parts.length === 0 ? "No sessions" : parts.join(" · ");
}

/** What a tile says a session is doing right now. */
export interface ActivityLine {
	kind: "input" | "tool" | "reply" | "todo" | "busy" | "background" | "idle" | "unknown" | "offline";
	/** The tool's name, or a short tag (`Task`, `Up next`) for the text. */
	label?: string;
	text: string;
	/** When the tool began (epoch ms): the tile ticks the time since. */
	since?: number;
}

const INPUT_TEXT = {
	approval: "Waiting for your approval",
	ask: "Asking you a question",
	dialog: "Waiting for your answer",
} as const;

/**
 * The one line a tile shows: what the session asks of the reader, else the tool running with its intent, else the reply being
 * streamed, else the todo list's current (or last finished) task, else a plain word for the state.
 */
export function activityLine(host: CompanionHost, state: MissionState): ActivityLine {
	if (state === "offline") return { kind: "offline", text: "Disconnected from the relay" };
	const { activity, todo } = host;
	if (state === "needs-you") {
		const asked = activity?.tool;
		return {
			kind: "input",
			text: host.inputKind === undefined ? "Waiting for your input" : INPUT_TEXT[host.inputKind],
			...(asked === undefined ? {} : { label: asked.name }),
		};
	}
	if (activity?.tool) {
		return {
			kind: "tool",
			label: activity.tool.name,
			text: activity.tool.intent ?? "",
			since: activity.tool.startedAt,
		};
	}
	if (activity?.text) return { kind: "reply", text: activity.text };
	if (todo?.current) return { kind: "todo", label: state === "idle" ? "Up next" : "Task", text: todo.current };
	if (todo?.lastDone) return { kind: "todo", label: "Finished", text: todo.lastDone };
	if (state === "working") return { kind: "busy", text: "Working…" };
	if (state === "background") {
		const count = activity?.subagents ?? 0;
		return {
			kind: "background",
			text: count > 0 ? `${count} subagent${count === 1 ? "" : "s"} running` : "Background work running",
		};
	}
	if (state === "unknown") return { kind: "unknown", text: "Status not reported" };
	return { kind: "idle", text: "Idle" };
}

/** `42s`, `4m 07s`, `1h 04m`: a running clock, so it never rounds up to the next unit before it gets there. */
export function elapsedLabel(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
	return `${Math.floor(hours / 24)}d ${String(hours % 24).padStart(2, "0")}h`;
}

/** `just now`, `42s ago`, `5m ago`, `3h ago`: how long ago a finished step ended. */
export function agoLabel(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 5) return "just now";
	if (seconds < 60) return `${seconds}s ago`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ago`;
	return `${Math.floor(minutes / 60)}h ago`;
}

/** When the running turn began, or null between turns, while the session is not on one, and when the host does not say. */
export function turnStartedAt(activity: CollabActivity | undefined, state: MissionState): number | null {
	if (state !== "working" && state !== "needs-you") return null;
	return activity?.turnStartedAt ?? null;
}

/** A rectangle in layout pixels. */
export interface Box {
	left: number;
	top: number;
	right: number;
	bottom: number;
}

const PEEK_MARGIN = 12;
/** How far a peek overlaps its tile's edge, so the pointer crossing to it never leaves both. */
const PEEK_OVERLAP = 8;

/**
 * Where a peek of `size` stands for a tile at `anchor` in a window of `view`: beside the tile (right, else left, overlapping its
 * edge a little), as high as the tile's top allows, and always inside the window.
 */
export function peekPosition(
	anchor: Box,
	view: { width: number; height: number },
	size: { width: number; height: number },
): { left: number; top: number } {
	const room = (extent: number, length: number): number => Math.max(PEEK_MARGIN, extent - length - PEEK_MARGIN);
	let left = anchor.right - PEEK_OVERLAP;
	if (left + size.width > view.width - PEEK_MARGIN) left = anchor.left - size.width + PEEK_OVERLAP;
	return {
		left: Math.min(Math.max(left, PEEK_MARGIN), room(view.width, size.width)),
		top: Math.min(Math.max(anchor.top - PEEK_MARGIN, PEEK_MARGIN), room(view.height, size.height)),
	};
}

/** How a todo bar's segment reads. */
export type Segment = "done" | "current" | "todo";

/**
 * The segments of a todo progress bar: one per task, or at most `max` of them standing for equal shares of a longer list.
 * The first segment not done is the current one while any task is left.
 */
export function todoSegments(todo: Pick<TodoProgress, "done" | "total">, max = 12): Segment[] {
	const count = Math.max(1, Math.min(todo.total, max));
	const done = Math.min(count, Math.floor((todo.done / Math.max(1, todo.total)) * count));
	return Array.from({ length: count }, (_, i) =>
		i < done ? "done" : i === done && todo.done < todo.total ? "current" : "todo",
	);
}

/**
 * The last `max` lines of a terminal capture as lines of styled runs. Trailing blank lines (a pane is padded to its
 * height) are cut first, so the tail is what was last written, and the style carries across the cut.
 */
export function tailLines(spans: readonly AnsiSpan[], max: number): AnsiSpan[][] {
	const lines: AnsiSpan[][] = [[]];
	for (const span of spans) {
		const parts = span.text.split("\n");
		parts.forEach((part, i) => {
			if (i > 0) lines.push([]);
			if (part !== "") lines[lines.length - 1]!.push({ ...span, text: part });
		});
	}
	while (lines.length > 0 && lines[lines.length - 1]!.every(span => span.text.trim() === "")) lines.pop();
	return lines.slice(-max);
}
