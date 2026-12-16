import { describe, expect, it } from "bun:test";
import {
	BUDGET_USAGE,
	formatBudgetStatus,
	parseBudgetArgs,
	parseUsdAmount,
	SPEND_WARNING_RATIO,
	spendLevel,
} from "@oh-my-pi/pi-coding-agent/session/budget";

describe("spendLevel", () => {
	it("is off without a cap, and warns from 80% of it", () => {
		expect(spendLevel(99, undefined)).toBe("off");
		expect(spendLevel(99, 0)).toBe("off");
		expect(SPEND_WARNING_RATIO).toBe(0.8);
		expect(spendLevel(0.79, 1)).toBe("ok");
		expect(spendLevel(0.8, 1)).toBe("warning");
		expect(spendLevel(1, 1)).toBe("capped");
		expect(spendLevel(2, 1)).toBe("capped");
	});
});

describe("/budget input", () => {
	it("parses USD amounts, rejecting non-positive or malformed input", () => {
		expect(parseUsdAmount("$2.50")).toBe(2.5);
		expect(parseUsdAmount("0")).toBeUndefined();
		expect(parseUsdAmount("-1")).toBeUndefined();
		expect(parseUsdAmount("abc")).toBeUndefined();
	});

	it("parses /budget arguments", () => {
		expect(parseBudgetArgs("")).toEqual({ action: "status" });
		expect(parseBudgetArgs("5")).toEqual({ action: "set", maxCost: 5 });
		expect(parseBudgetArgs("$0.25")).toEqual({ action: "set", maxCost: 0.25 });
		expect(parseBudgetArgs("off")).toEqual({ action: "set", maxCost: undefined });
		expect(parseBudgetArgs("banana")).toEqual({ action: "error", message: BUDGET_USAGE });
		expect(parseBudgetArgs("1 2").action).toBe("error");
		// The token cap is gone.
		expect(parseBudgetArgs("tokens 200k").action).toBe("error");
	});
});

describe("formatBudgetStatus", () => {
	it("says there is no cap, shows spend against a cap, and names a reached cap", () => {
		expect(formatBudgetStatus({ spent: 3, cap: undefined, level: "off" })).toBe(
			"No cost cap. Set one with /budget <usd>.",
		);
		expect(formatBudgetStatus({ spent: 0.5, cap: 2, level: "ok" })).toBe("Spent $0.50 of $2.00.");
		expect(formatBudgetStatus({ spent: 0.0042, cap: 2, level: "ok" })).toBe("Spent $0.0042 of $2.00.");
		expect(formatBudgetStatus({ spent: 2, cap: 2, level: "capped" })).toContain("the cap is reached");
	});
});
