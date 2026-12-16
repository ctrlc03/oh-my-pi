/**
 * Spend levels and `/budget` text over the session cost gate (`session.maxCost`, `--max-cost`; see `cost-gate.ts`).
 * Dependency-free: CLI parsing imports it.
 */

/** How close spend is to a cap: `off` without a cap, `warning` from 80% of it, `capped` once the cap is reached. */
export type SpendLevel = "off" | "ok" | "warning" | "capped";

/** Fraction of a cap at which spend reads as `warning`. */
export const SPEND_WARNING_RATIO = 0.8;

/** Classifies `spent` against `limit` (USD); a missing or non-positive limit is `off`. */
export function spendLevel(spent: number, limit: number | undefined): SpendLevel {
	if (limit === undefined || !(limit > 0)) return "off";
	const ratio = spent / limit;
	return ratio >= 1 ? "capped" : ratio >= SPEND_WARNING_RATIO ? "warning" : "ok";
}

/** The session tree's spend against `session.maxCost`. */
export interface CostCapStatus {
	/** Session-tree spend in USD (subagents included). */
	spent: number;
	/** `session.maxCost` in USD; `undefined` while no cap is set. */
	cap: number | undefined;
	level: SpendLevel;
}

export function formatUsd(value: number): string {
	return `$${value >= 0.01 || value === 0 ? value.toFixed(2) : value.toFixed(4)}`;
}

/** `/budget` status line. */
export function formatBudgetStatus(status: CostCapStatus): string {
	if (status.cap === undefined) return "No cost cap. Set one with /budget <usd>.";
	const spend = `${formatUsd(status.spent)} of ${formatUsd(status.cap)}`;
	return status.level === "capped"
		? `Spent ${spend}: the cap is reached, so the next model request is refused until it is raised (/budget <usd>).`
		: `Spent ${spend}.`;
}

/** A positive USD amount such as `2.5` or `$2.50`; `undefined` for anything else. */
export function parseUsdAmount(text: string): number | undefined {
	const usd = Number(text.trim().replace(/^\$/, ""));
	return Number.isFinite(usd) && usd > 0 ? usd : undefined;
}

export const BUDGET_USAGE = "Usage: /budget [<usd>|off]";

export type BudgetCommand =
	| { action: "status" }
	/** `maxCost` is the new `session.maxCost` runtime override; `undefined` removes the override. */
	| { action: "set"; maxCost: number | undefined }
	| { action: "error"; message: string };

/** Parses `/budget` arguments: nothing shows the cap, `<usd>` sets it, `off` removes the runtime override. */
export function parseBudgetArgs(args: string): BudgetCommand {
	const words = args.trim().split(/\s+/).filter(Boolean);
	if (words.length === 0) return { action: "status" };
	if (words.length === 1) {
		const first = words[0].toLowerCase();
		if (first === "off") return { action: "set", maxCost: undefined };
		const usd = parseUsdAmount(first);
		if (usd !== undefined) return { action: "set", maxCost: usd };
	}
	return { action: "error", message: BUDGET_USAGE };
}
