/**
 * Rolling spend limits: `session.spendLimits.dayUsd` / `.monthUsd`, counted across every session of the profile
 * (an agent that never ends has no useful per-session cap). Each session appends its spend, one JSON line per
 * turn end, to `<agentDir>/spend-ledger.jsonl`; the day (local midnight to midnight) and month (local calendar
 * month) windows are summed from that file on every check, so concurrent sessions and the companion's headless
 * runs all count, and a window rolling over lifts the limit without a restart.
 *
 * Active when `personal.enabled` or either limit is above 0; with neither nothing is read or written. The limits
 * are enforced by {@link RollingCostGate}, the session tree's cost gate: a model request is refused, mid-turn
 * included, while a window is at its limit, exactly like a request past `session.maxCost`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import { cfgPersonalEnabled } from "../personal/settings";
import type { Settings } from "../config/settings";
import { formatUsd, type SpendLevel, spendLevel } from "./budget";
import { COST_GATE_NOTICE_SOURCE, type CostCapRefusal, CostGate } from "./cost-gate";
import { cfgSessionSpendLimitsDayUsd, cfgSessionSpendLimitsMonthUsd } from "./settings";

/** File name in the agent directory; the companion reads the same file for the app's spend bars. */
export const SPEND_LEDGER_FILE = "spend-ledger.jsonl";

/** One ledger line: what a session spent since its last line. */
export interface SpendLedgerEntry {
	/** Ms since epoch. */
	at: number;
	sessionId: string;
	costUsd: number;
}

export type RollingWindowName = "day" | "month";

export interface RollingWindowStatus {
	window: RollingWindowName;
	/** Window start, ms (local midnight / first of the month). */
	startsAt: number;
	/** First instant after the window: the cap lifts then. */
	endsAt: number;
	usedUsd: number;
	/** 0 = no limit. */
	limitUsd: number;
	level: SpendLevel;
}

export interface RollingSpendStatus {
	level: SpendLevel;
	/** The window at its limit, the day first. */
	capped?: RollingWindowName;
	day: RollingWindowStatus;
	month: RollingWindowStatus;
}

export interface RollingSpendHost {
	settings: Settings;
	/** The profile's agent directory: the ledger lives there. */
	agentDir: string;
	sessionId(): string;
	/** The session's cumulative spend in USD. */
	readSpend(): number;
	emitNotice(level: "warning", message: string, source: string): void;
}

export interface RollingSpendOptions {
	now?: () => number;
}

/** Start of the local day containing `at`. */
export function dayStart(at: number): number {
	const date = new Date(at);
	date.setHours(0, 0, 0, 0);
	return date.getTime();
}

/** Start of the local calendar month containing `at`. */
export function monthStart(at: number): number {
	const date = new Date(at);
	return new Date(date.getFullYear(), date.getMonth(), 1).getTime();
}

function nextDayStart(at: number): number {
	const date = new Date(at);
	return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
}

function nextMonthStart(at: number): number {
	const date = new Date(at);
	return new Date(date.getFullYear(), date.getMonth() + 1, 1).getTime();
}

function parseLedgerLine(line: string): SpendLedgerEntry | undefined {
	let raw: unknown;
	try {
		raw = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (!isRecord(raw)) return undefined;
	const { at, sessionId, costUsd } = raw;
	if (typeof at !== "number" || !Number.isFinite(at)) return undefined;
	if (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd < 0) return undefined;
	return {
		at,
		sessionId: typeof sessionId === "string" ? sessionId : "",
		costUsd,
	};
}

/** Appends one entry with a single `write(2)` on an `O_APPEND` descriptor, so concurrent writers never interleave bytes. */
export function appendSpendLedger(file: string, entry: SpendLedgerEntry): void {
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const fd = fs.openSync(file, "a", 0o600);
	try {
		fs.writeSync(fd, `${JSON.stringify(entry)}\n`);
	} finally {
		fs.closeSync(fd);
	}
}

/** The ledger's entries since a time, read incrementally: only bytes appended since the last read are parsed. */
class LedgerReader {
	readonly #file: string;
	#offset = 0;
	#entries: SpendLedgerEntry[] = [];

	constructor(file: string) {
		this.#file = file;
	}

	/** Entries at or after `since`; older ones are dropped for good (windows only move forward). */
	read(since: number): readonly SpendLedgerEntry[] {
		this.#refresh();
		if (this.#entries.some(entry => entry.at < since))
			this.#entries = this.#entries.filter(entry => entry.at >= since);
		return this.#entries;
	}

	#refresh(): void {
		let size: number;
		try {
			size = fs.statSync(this.#file).size;
		} catch {
			size = 0;
		}
		if (size < this.#offset) {
			// Truncated or replaced: start over.
			this.#offset = 0;
			this.#entries = [];
		}
		if (size === this.#offset) return;
		const buffer = Buffer.alloc(size - this.#offset);
		let fd: number;
		try {
			fd = fs.openSync(this.#file, "r");
		} catch {
			return;
		}
		let read: number;
		try {
			read = fs.readSync(fd, buffer, 0, buffer.length, this.#offset);
		} finally {
			fs.closeSync(fd);
		}
		const text = buffer.subarray(0, read).toString("utf8");
		// A line still being written has no newline yet: leave it for the next read.
		const complete = text.lastIndexOf("\n") + 1;
		this.#offset += Buffer.byteLength(text.slice(0, complete));
		for (const line of text.slice(0, complete).split("\n")) {
			const entry = line === "" ? undefined : parseLedgerLine(line);
			if (entry) this.#entries.push(entry);
		}
	}
}

function describeWindow(status: RollingWindowStatus): string {
	return `${formatUsd(status.usedUsd)} of ${formatUsd(status.limitUsd)} ${status.window === "day" ? "today" : "this month"}`;
}

/** The refusal's text: what is spent, and when the window passes. */
export function formatRollingSpendReached(status: RollingWindowStatus): string {
	const until = new Date(status.endsAt).toLocaleString();
	return `Spend limit reached (${describeWindow(status)}). New prompts and events wait until the ${status.window} ends (${until}); the limit is session.spendLimits.${status.window}Usd.`;
}

/** Appends the session's spend to the profile ledger and evaluates the day and month windows against it. */
export class RollingSpendController {
	readonly #host: RollingSpendHost;
	readonly #now: () => number;
	readonly #reader: LedgerReader;
	readonly #file: string;
	/** What the ledger already holds of this session's cumulative spend. */
	#recorded: { sessionId: string; costUsd: number } | undefined;
	#level: SpendLevel = "off";

	constructor(host: RollingSpendHost, options: RollingSpendOptions = {}) {
		this.#host = host;
		this.#now = options.now ?? Date.now;
		this.#file = path.join(host.agentDir, SPEND_LEDGER_FILE);
		this.#reader = new LedgerReader(this.#file);
	}

	/** Whether the controller does anything: a Personal session, or a configured limit. */
	isActive(): boolean {
		return cfgPersonalEnabled.get(this.#host.settings) || this.hasLimits();
	}

	/** Whether a day or month limit is configured, so model requests can be refused at all. */
	hasLimits(): boolean {
		return (
			cfgSessionSpendLimitsDayUsd.get(this.#host.settings) > 0 ||
			cfgSessionSpendLimitsMonthUsd.get(this.#host.settings) > 0
		);
	}

	/** Calls `onChange` after a limit setting changes; returns the unsubscribe. */
	onLimitsChange(onChange: () => void): () => void {
		const stops = [cfgSessionSpendLimitsDayUsd, cfgSessionSpendLimitsMonthUsd].map(setting =>
			setting.listen(this.#host.settings, () => onChange()),
		);
		return () => {
			for (const stop of stops) stop();
		};
	}

	/** Cumulative spend of the session now; the first look at a session id fixes what the ledger already holds. */
	#observe(): number {
		const sessionId = this.#host.sessionId();
		const costUsd = this.#host.readSpend();
		if (this.#recorded?.sessionId !== sessionId) this.#recorded = { sessionId, costUsd };
		return costUsd;
	}

	status(): RollingSpendStatus {
		const now = this.#now();
		const costUsd = this.#observe();
		const pending = Math.max(0, costUsd - (this.#recorded?.costUsd ?? costUsd));
		const starts = { day: dayStart(now), month: monthStart(now) };
		const entries = this.#reader.read(starts.month);
		const used = { day: pending, month: pending };
		for (const entry of entries) {
			used.month += entry.costUsd;
			if (entry.at >= starts.day) used.day += entry.costUsd;
		}
		const day: RollingWindowStatus = {
			window: "day",
			startsAt: starts.day,
			endsAt: nextDayStart(now),
			usedUsd: used.day,
			limitUsd: cfgSessionSpendLimitsDayUsd.get(this.#host.settings),
			level: "off",
		};
		const month: RollingWindowStatus = {
			window: "month",
			startsAt: starts.month,
			endsAt: nextMonthStart(now),
			usedUsd: used.month,
			limitUsd: cfgSessionSpendLimitsMonthUsd.get(this.#host.settings),
			level: "off",
		};
		day.level = spendLevel(day.usedUsd, day.limitUsd);
		month.level = spendLevel(month.usedUsd, month.limitUsd);
		const levels = [day.level, month.level];
		const level: SpendLevel = levels.includes("capped")
			? "capped"
			: levels.includes("warning")
				? "warning"
				: levels.includes("ok")
					? "ok"
					: "off";
		const capped = day.level === "capped" ? "day" : month.level === "capped" ? "month" : undefined;
		return { level, ...(capped ? { capped } : {}), day, month };
	}

	/** The window at its limit, for the heartbeat. */
	capped(): RollingWindowName | undefined {
		return this.isActive() ? this.status().capped : undefined;
	}

	/** The refusal for the next model request while a window is at its limit; `undefined` sends it. */
	refusal(): CostCapRefusal | undefined {
		if (!this.hasLimits()) return undefined;
		const status = this.status();
		if (!status.capped) return undefined;
		const window = status[status.capped];
		return { spent: window.usedUsd, cap: window.limitUsd, message: formatRollingSpendReached(window) };
	}

	/** Append what the session spent since its last line, then announce a threshold crossing; call after each turn. */
	onTurnEnd(): void {
		if (!this.isActive()) return;
		const costUsd = this.#observe();
		const recorded = this.#recorded;
		if (recorded && costUsd > recorded.costUsd) {
			const entry: SpendLedgerEntry = {
				at: this.#now(),
				sessionId: recorded.sessionId,
				costUsd: Math.max(0, costUsd - recorded.costUsd),
			};
			try {
				appendSpendLedger(this.#file, entry);
				this.#recorded = { sessionId: recorded.sessionId, costUsd };
			} catch (error) {
				this.#host.emitNotice(
					"warning",
					`Could not record spend in ${this.#file}: ${error instanceof Error ? error.message : String(error)}`,
					COST_GATE_NOTICE_SOURCE,
				);
			}
		}
		this.#announce(this.status());
	}

	/** Warns once as a window first nears its limit; the refusal itself announces a window at its limit. */
	#announce(status: RollingSpendStatus): void {
		const previous = this.#level;
		this.#level = status.level;
		if (status.level === previous) return;
		if (status.level === "warning" && previous !== "capped") {
			const nearing = status.day.level === "warning" ? status.day : status.month;
			this.#host.emitNotice(
				"warning",
				`Approaching the spend limit (${describeWindow(nearing)}).`,
				COST_GATE_NOTICE_SOURCE,
			);
		}
	}
}

/**
 * The cost gate of a Personal (main) session tree: {@link CostGate} plus the profile's rolling day and month
 * limits. A request is refused while `session.maxCost` or a rolling window is at its limit; the refusal carries
 * the rolling limit's own wording. Subclassing keeps the gate a {@link CostGate} to the subagent transport.
 */
export class RollingCostGate extends CostGate {
	readonly #rolling: RollingSpendController;

	constructor(
		settings: Settings,
		recordedSpend: number,
		warn: (message: string) => void,
		rolling: RollingSpendController,
	) {
		super(settings, recordedSpend, warn);
		this.#rolling = rolling;
	}

	override get capped(): boolean {
		return super.capped || this.#rolling.hasLimits();
	}

	override onCapChange(onChange: () => void): () => void {
		const stopCap = super.onCapChange(onChange);
		const stopLimits = this.#rolling.onLimitsChange(onChange);
		return () => {
			stopCap();
			stopLimits();
		};
	}

	override check(): CostCapRefusal | undefined {
		return super.check() ?? this.#rolling.refusal();
	}
}
