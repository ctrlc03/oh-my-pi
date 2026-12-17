import { describe, expect, it } from "bun:test";
import type { CompanionRelease } from "../src/lib/companion";
import { createSelfUpdater, type SelfUpdateDeps, type UpdateRun } from "../scripts/companion-selfupdate";

const available: CompanionRelease = {
	current: "collab-v19.7.0-2",
	latest: "collab-v19.7.0-10",
	updateAvailable: true,
	canUpdate: true,
};

interface Fakes {
	deps: SelfUpdateDeps;
	calls: string[];
}

/** An updater whose every effect is a recording fake: nothing is installed and nothing restarts. */
function fakes(
	patch: {
		release?: CompanionRelease;
		run?: UpdateRun;
		installed?: string | null;
		canRestart?: boolean;
		gate?: Promise<void>;
	} = {},
): Fakes {
	const calls: string[] = [];
	return {
		calls,
		deps: {
			release: async () => patch.release ?? available,
			runUpdate: async () => {
				calls.push("update");
				await patch.gate;
				return patch.run ?? { code: 0, output: "Updated to 19.7.0" };
			},
			installedBuild: async () =>
				patch.installed === undefined ? "collab-v19.7.0-10 (ctrlc03/oh-my-pi)" : patch.installed,
			restart: () => {
				calls.push("restart");
				return patch.canRestart ?? true;
			},
			startedByHandHint: "Restart it by hand.",
		},
	};
}

describe("self-update", () => {
	it("installs, then restarts once the install is verified", async () => {
		const { deps, calls } = fakes();
		const result = await createSelfUpdater(deps).run("device-1");
		expect(result).toEqual({ output: "Updated to 19.7.0", restarting: true });
		expect(calls).toEqual(["update", "restart"]);
	});

	it("refuses a request that names no paired device, without running anything", async () => {
		const { deps, calls } = fakes();
		await expect(createSelfUpdater(deps).run(undefined)).rejects.toThrow("paired");
		expect(calls).toEqual([]);
	});

	it("refuses a checkout or an upstream build with the reason it gives", async () => {
		const { deps, calls } = fakes({
			release: { ...available, canUpdate: false, reason: "This companion runs from a source checkout." },
		});
		await expect(createSelfUpdater(deps).run("d")).rejects.toThrow("source checkout");
		expect(calls).toEqual([]);
	});

	it("refuses when there is nothing newer", async () => {
		const { deps, calls } = fakes({ release: { ...available, updateAvailable: false } });
		await expect(createSelfUpdater(deps).run("d")).rejects.toThrow("newest release");
		expect(calls).toEqual([]);
	});

	it("runs one update at a time", async () => {
		const gate = Promise.withResolvers<void>();
		const { deps } = fakes({ gate: gate.promise });
		const updater = createSelfUpdater(deps);
		const first = updater.run("a");
		await Bun.sleep(0);
		expect(updater.updating).toBe(true);
		await expect(updater.run("b")).rejects.toThrow("already running");
		gate.resolve();
		await first;
		expect(updater.updating).toBe(false);
	});

	it("reports the installer's failure and does not restart", async () => {
		const { deps, calls } = fakes({ run: { code: 1, output: "download failed" } });
		const updater = createSelfUpdater(deps);
		await expect(updater.run("d")).rejects.toThrow("download failed");
		expect(calls).toEqual(["update"]);
		expect(updater.lastError).toBe("download failed");
	});

	it("does not call an update that installed nothing a success", async () => {
		const unsupported = fakes({
			run: { code: 0, output: "kept up to date by brew" },
			installed: "collab-v19.7.0-2 (ctrlc03/oh-my-pi)",
		});
		await expect(createSelfUpdater(unsupported.deps).run("d")).rejects.toThrow("did not install a newer build");
		expect(unsupported.calls).toEqual(["update"]);
		const unreadable = fakes({ installed: null });
		await expect(createSelfUpdater(unreadable.deps).run("d")).rejects.toThrow("did not install a newer build");
	});

	it("says so when the update timed out", async () => {
		const { deps } = fakes({ run: { code: null, output: "" } });
		await expect(createSelfUpdater(deps).run("d")).rejects.toThrow("too long");
	});

	it("leaves the restart to omp update when it already arranged one", async () => {
		const { deps, calls } = fakes({
			run: { code: 0, output: "Installed.\nThe companion restarts in a few seconds to run the new version" },
		});
		const result = await createSelfUpdater(deps).run("d");
		expect(result.restarting).toBe(true);
		expect(calls).toEqual(["update"]);
	});

	it("tells a hand-started companion to be restarted by hand", async () => {
		const { deps } = fakes({ canRestart: false });
		const result = await createSelfUpdater(deps).run("d");
		expect(result.restarting).toBe(false);
		expect(result.output).toContain("Restart it by hand.");
	});

	it("announces when it starts and stops, and clears the last error on the next run", async () => {
		const states: boolean[] = [];
		let updater: ReturnType<typeof createSelfUpdater>;
		let run: UpdateRun = { code: 1, output: "boom" };
		const { deps } = fakes();
		deps.runUpdate = async () => run;
		updater = createSelfUpdater(deps, () => states.push(updater.updating));
		await expect(updater.run("d")).rejects.toThrow("boom");
		expect(updater.lastError).toBe("boom");
		run = { code: 0, output: "ok" };
		await updater.run("d");
		expect(updater.lastError).toBeNull();
		expect(states).toEqual([true, false, true, false]);
	});
});
