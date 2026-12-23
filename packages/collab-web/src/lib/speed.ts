/**
 * How fast a session's model has been answering, as its host's registry row reports it (`speed`). The companion reads it
 * off the omp it lists, which may be older or newer than the app, so every field is checked here: a malformed one is
 * dropped, and a row with nothing left lists without a speed.
 */

/** Medians over the session's last few requests to its current model. */
export interface SessionSpeed {
	/** Requests the numbers come from. */
	requests: number;
	/** Output tokens per second once the reply had begun; absent while no long enough reply was timed. */
	tokensPerSecond?: number;
	/** Milliseconds until the reply began; absent when the provider reports none. */
	ttftMs?: number;
	/** Share of the prompt read from the provider's cache, 0..100. */
	hitPct?: number;
}

function positive(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function parseSpeed(raw: unknown): SessionSpeed | undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const fields = new Map(Object.entries(raw));
	const requests = positive(fields.get("requests"));
	if (requests === undefined) return undefined;
	const tokensPerSecond = positive(fields.get("tokensPerSecond"));
	const ttftMs = positive(fields.get("ttftMs"));
	const hit = fields.get("hitPct");
	const hitPct = typeof hit === "number" && hit >= 0 && hit <= 100 ? hit : undefined;
	if (tokensPerSecond === undefined && ttftMs === undefined && hitPct === undefined) return undefined;
	return {
		requests,
		...(tokensPerSecond === undefined ? {} : { tokensPerSecond }),
		...(ttftMs === undefined ? {} : { ttftMs }),
		...(hitPct === undefined ? {} : { hitPct }),
	};
}

/** The numbers a tile shows, in reading order, each with the words the peek puts under it. */
export function speedParts(speed: SessionSpeed): { value: string; unit: string; label: string }[] {
	const { tokensPerSecond, ttftMs, hitPct } = speed;
	return [
		...(tokensPerSecond === undefined
			? []
			: [{ value: String(Math.max(1, Math.round(tokensPerSecond))), unit: "tok/s", label: "writing speed" }]),
		...(ttftMs === undefined
			? []
			: [{ value: `${(ttftMs / 1000).toFixed(1)}s`, unit: "wait", label: "until a reply starts" }]),
		...(hitPct === undefined
			? []
			: [{ value: `${Math.round(hitPct)}%`, unit: "cached", label: "of the prompt from cache" }]),
	];
}
