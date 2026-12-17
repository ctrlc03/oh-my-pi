import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	collectSlowFacts,
	evaluateHealth,
	type HealthFacts,
	parseBuildLine,
	RELAY_GRACE_MS,
} from "../scripts/companion-health";

const fine: HealthFacts = {
	relay: { open: true, downMs: 0 },
	tmux: true,
	scratchBlockedBy: null,
	ompBuild: "collab-v19.7.0-2 (ctrlc03/oh-my-pi)",
	companionBuild: "collab-v19.7.0-2 (ctrlc03/oh-my-pi)",
};

const ids = (facts: Partial<HealthFacts>): string[] => evaluateHealth({ ...fine, ...facts }).map(item => item.id);

describe("evaluateHealth", () => {
	it("reports nothing while the computer is fine", () => {
		expect(evaluateHealth(fine)).toEqual([]);
	});

	it("is an error that tmux is missing, and ranks it first", () => {
		const items = evaluateHealth({ ...fine, tmux: false, scratchBlockedBy: "/Users/me/code" });
		expect(items.map(item => item.id)).toEqual(["tmux", "scratch"]);
		expect(items[0]?.level).toBe("error");
		expect(items[0]?.fix).toContain("tmux");
	});

	it("waits out a normal reconnect before blaming the public relay", () => {
		expect(ids({ relay: { open: false, downMs: RELAY_GRACE_MS - 1 } })).toEqual([]);
		expect(ids({ relay: { open: false, downMs: RELAY_GRACE_MS } })).toEqual(["relay"]);
		expect(ids({ relay: { open: true, downMs: 10 * RELAY_GRACE_MS } })).toEqual([]);
	});

	it("names the checkout that stops sessions without a project", () => {
		const [item] = evaluateHealth({ ...fine, scratchBlockedBy: "/Users/me/code" });
		expect(item?.message).toContain("/Users/me/code");
	});

	it("says which way the omp that starts sessions differs from the companion", () => {
		const newer = evaluateHealth({ ...fine, ompBuild: "collab-v19.7.0-10 (ctrlc03/oh-my-pi)" })[0];
		expect(newer?.message).toContain("newer");
		expect(newer?.fix).toContain("Restart the companion");
		const older = evaluateHealth({ ...fine, ompBuild: "collab-v19.6.9-30 (ctrlc03/oh-my-pi)" })[0];
		expect(older?.message).toContain("older");
		const other = evaluateHealth({ ...fine, ompBuild: "dev (ctrlc03/oh-my-pi)" })[0];
		expect(other?.message).toContain("different omp build");
		const fork = evaluateHealth({ ...fine, ompBuild: "collab-v19.7.0-2 (someone/else)" })[0];
		expect(fork?.message).toContain("different omp build");
	});

	it("does not compare builds it cannot read", () => {
		expect(ids({ ompBuild: null })).toEqual([]);
		expect(ids({ companionBuild: null, ompBuild: "collab-v19.7.0-10 (ctrlc03/oh-my-pi)" })).toEqual([]);
	});
});

describe("parseBuildLine", () => {
	it("reads the build line of omp companion --help", () => {
		expect(parseBuildLine("omp companion\n\nBuild: collab-v19.7.0-2 (ctrlc03/oh-my-pi)\nUsage: ...")).toBe(
			"collab-v19.7.0-2 (ctrlc03/oh-my-pi)",
		);
		expect(parseBuildLine("Usage: omp companion\n")).toBeNull();
	});
});

describe("collectSlowFacts", () => {
	let root: string;
	beforeAll(async () => {
		root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-health-")));
	});
	afterAll(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	it("finds the git checkout the config folder lies in, and the omp build", async () => {
		await fs.mkdir(path.join(root, "repo", ".git"), { recursive: true });
		const facts = await collectSlowFacts({
			ompBin: "omp",
			configDir: path.join(root, "repo", "config"),
			run: async () => "Build: collab-v19.7.0-2 (ctrlc03/oh-my-pi)\n",
		});
		expect(facts).toEqual({
			ompBuild: "collab-v19.7.0-2 (ctrlc03/oh-my-pi)",
			scratchBlockedBy: path.join(root, "repo"),
		});
	});

	it("is clear outside a checkout, and without a build when omp does not answer", async () => {
		const facts = await collectSlowFacts({
			ompBin: "omp",
			configDir: path.join(root, "plain", "config"),
			run: async () => null,
		});
		expect(facts).toEqual({ ompBuild: null, scratchBlockedBy: null });
	});
});
