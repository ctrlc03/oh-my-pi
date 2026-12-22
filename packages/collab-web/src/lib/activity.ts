/**
 * What a session is doing, as a host's registry row reports it (`activity`). The companion reads it off the omp it
 * lists, which may be older or newer than the app, so every field is checked and bounded again here: a malformed
 * part is dropped rather than shown, and a row without a usable activity lists without one.
 */

import type { CollabActivity } from "./companion";

/** Longest tool name, intent and streamed line a row carries (the host bounds them to the same). */
export const MAX_ACTIVITY_NAME_CHARS = 64;
export const MAX_ACTIVITY_TEXT_CHARS = 160;
/** Most finished steps a row lists. */
export const MAX_ACTIVITY_RECENT = 5;

/** A non-empty string as one line of at most `max` characters (control characters and whitespace runs become single spaces); undefined for anything else. */
function text(value: unknown, max: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const one = value.replace(/[\p{Cc}\s]+/gu, " ").trim();
	return one === "" ? undefined : one.slice(0, max);
}

/** A timestamp in epoch milliseconds. */
function time(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function parseStep(raw: unknown): NonNullable<CollabActivity["recent"]>[number] | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const fields = new Map(Object.entries(raw));
	const name = text(fields.get("name"), MAX_ACTIVITY_NAME_CHARS);
	const at = time(fields.get("at"));
	const ok = fields.get("ok");
	if (name === undefined || at === undefined || typeof ok !== "boolean") return undefined;
	const intent = text(fields.get("intent"), MAX_ACTIVITY_TEXT_CHARS);
	return { name, ...(intent === undefined ? {} : { intent }), ok, at };
}

/**
 * The activity of an untrusted registry row; undefined when it is absent or holds nothing usable (an omp that predates it).
 * A part that is malformed is dropped on its own: a bad `tool` does not lose the `recent` steps beside it.
 */
export function parseActivity(raw: unknown): CollabActivity | undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const fields = new Map(Object.entries(raw));
	const out: CollabActivity = {};
	const turnStartedAt = time(fields.get("turnStartedAt"));
	if (turnStartedAt !== undefined) out.turnStartedAt = turnStartedAt;
	const rawTool = fields.get("tool");
	if (typeof rawTool === "object" && rawTool !== null) {
		const tool = new Map(Object.entries(rawTool));
		const name = text(tool.get("name"), MAX_ACTIVITY_NAME_CHARS);
		const startedAt = time(tool.get("startedAt"));
		if (name !== undefined && startedAt !== undefined) {
			const intent = text(tool.get("intent"), MAX_ACTIVITY_TEXT_CHARS);
			out.tool = { name, ...(intent === undefined ? {} : { intent }), startedAt };
		}
	}
	const reply = text(fields.get("text"), MAX_ACTIVITY_TEXT_CHARS);
	if (reply !== undefined) out.text = reply;
	const subagents = fields.get("subagents");
	if (typeof subagents === "number" && Number.isInteger(subagents) && subagents > 0) out.subagents = subagents;
	const rawRecent = fields.get("recent");
	if (Array.isArray(rawRecent)) {
		const recent = rawRecent
			.map(parseStep)
			.filter(step => step !== undefined)
			.slice(-MAX_ACTIVITY_RECENT);
		if (recent.length > 0) out.recent = recent;
	}
	return Object.keys(out).length === 0 ? undefined : out;
}
