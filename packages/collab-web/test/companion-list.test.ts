import { describe, expect, it } from "bun:test";
import { createSessionLister, type RegistryModule } from "../scripts/companion-list";

class FakeLinkError extends Error {}

function lister(registry: Partial<RegistryModule>, cli: string[][]) {
	return createSessionLister({
		sandboxOverlayPath: "/nonexistent",
		runOmp: async args => {
			cli.push(args);
			return JSON.stringify({ url: "https://cli/link" });
		},
		loadRegistry: async () => ({ CollabLinkError: FakeLinkError, ...registry }) as RegistryModule,
	});
}

describe("session links", () => {
	it("come from the registry without spawning omp", async () => {
		const cli: string[][] = [];
		const asked: string[] = [];
		const sessions = lister(
			{
				resolveCollabHostLink: async (selector, access) => {
					asked.push(`${selector}:${access}`);
					return { instanceId: selector, generation: 1, access, url: "https://registry/link" };
				},
			},
			cli,
		);
		expect(await sessions.link("abc12345")).toBe("https://registry/link");
		expect(asked).toEqual(["abc12345:control"]);
		expect(cli).toEqual([]);
	});

	it("do not fall back to the CLI when the registry refuses: a stale generation must not hand out the successor room", async () => {
		const cli: string[][] = [];
		const sessions = lister(
			{
				resolveCollabHostLink: async () => {
					throw new FakeLinkError("started a new room since it was listed");
				},
			},
			cli,
		);
		await expect(sessions.link("abc12345")).rejects.toThrow("new room");
		expect(cli).toEqual([]);
	});

	it("fall back to the CLI when the registry fails unexpectedly", async () => {
		const cli: string[][] = [];
		const sessions = lister(
			{
				startCollabSession: async () => {
					throw new Error("socket closed");
				},
			},
			cli,
		);
		expect(await sessions.share("abc12345")).toBe("https://cli/link");
		expect(cli).toEqual([["collab", "start", "abc12345", "--json"]]);
	});

	it("use the CLI when the registry module cannot load", async () => {
		const cli: string[][] = [];
		const sessions = createSessionLister({
			sandboxOverlayPath: "/nonexistent",
			runOmp: async args => {
				cli.push(args);
				return JSON.stringify({ url: "https://cli/link" });
			},
			loadRegistry: async () => {
				throw new Error("cannot find module");
			},
		});
		expect(await sessions.link("abc12345")).toBe("https://cli/link");
		expect(cli).toEqual([["collab", "link", "abc12345", "--json"]]);
	});
});

describe("listed activity", () => {
	const row = (over: object) => ({
		instanceId: "abc12345",
		generation: 1,
		pid: 0,
		sessionId: "s-1",
		sessionName: null,
		cwd: "/work/app",
		model: null,
		startedAt: 1,
		participants: 1,
		relayConnected: true,
		inputRequired: false,
		busy: true,
		access: "control" as const,
		...over,
	});
	const listed = async (over: object) => {
		const sessions = createSessionLister({
			sandboxOverlayPath: "/nonexistent",
			runOmp: async () => JSON.stringify({ hosts: [row(over)] }),
			loadRegistry: async () => {
				throw new Error("cannot find module");
			},
		});
		return (await sessions.list()).hosts[0]!;
	};

	it("passes on what the session is doing, its pending question and its background work", async () => {
		const activity = {
			turnStartedAt: 1_000,
			tool: { name: "bash", intent: "Running the tests", startedAt: 2_000 },
			subagents: 2,
			recent: [{ name: "read", ok: true, at: 1_500 }],
		};
		const host = await listed({ activity, inputRequired: true, inputKind: "approval", background: true });
		expect(host).toMatchObject({ activity, inputKind: "approval", backgroundWork: true });
	});

	it("passes on how fast the session's model answers, without the malformed parts", async () => {
		const speed = { requests: 20, tokensPerSecond: 142.5, ttftMs: 1_300, hitPct: 94 };
		expect((await listed({ speed })).speed).toEqual(speed);
		expect((await listed({ speed: { ...speed, tokensPerSecond: "fast", hitPct: 0 } })).speed).toEqual({
			requests: 20,
			ttftMs: 1_300,
			hitPct: 0,
		});
		for (const none of [undefined, null, [], {}, { requests: 0, ttftMs: 5 }, { requests: 4 }]) {
			expect(await listed({ speed: none })).not.toHaveProperty("speed");
		}
	});

	it("drops the malformed parts and keeps the rest", async () => {
		const host = await listed({
			activity: {
				turnStartedAt: "yesterday",
				tool: { name: "", startedAt: 2_000 },
				text: 7,
				subagents: -1,
				recent: [{ name: "read", ok: "yes", at: 1 }, { name: "edit", intent: 5, ok: false, at: 2 }, null],
			},
			inputKind: "telepathy",
		});
		expect(host.activity).toEqual({ recent: [{ name: "edit", ok: false, at: 2 }] });
		expect(host.inputKind).toBeUndefined();
	});

	it("bounds strings to one short line and the steps to the last five", async () => {
		const { activity } = await listed({
			activity: {
				text: `first\n\x1b[31msecond ${"x".repeat(300)}`,
				tool: { name: "n".repeat(100), startedAt: 1 },
				recent: Array.from({ length: 8 }, (_, i) => ({ name: `step${i}`, ok: true, at: i + 1 })),
			},
		});
		expect(activity?.text?.length).toBe(160);
		expect(activity?.text).toStartWith("first [31msecond");
		expect(activity?.tool?.name.length).toBe(64);
		expect(activity?.recent?.map(step => step.name)).toEqual(["step3", "step4", "step5", "step6", "step7"]);
	});

	it("lists a session without a usable activity as one that reports none", async () => {
		for (const activity of [undefined, null, "busy", [], {}, { subagents: 0 }]) {
			expect(await listed({ activity })).not.toHaveProperty("activity");
		}
	});
});
