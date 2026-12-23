/**
 * What the fixture sessions of scripts/mock-companion.ts are doing, so Mission control can be tried without a real omp:
 * two working ones that go through a loop of tools and streamed text, one that waits for an approval, one with only
 * subagents running, one that dropped off the relay, and the steps an idle one finished. Everything is worked out from
 * the time, so nothing has to be ticked. The `pane` request answers with a terminal that shows the same steps.
 */

import type { CollabActivity, CompanionHost, PaneCapture } from "../src/lib/companion";

/** One step of a session's loop: a tool, or (without a `name`) the reply it streams between tools. */
interface Step {
	name?: string;
	/** The tool's intent, or the streamed text. */
	text: string;
	seconds: number;
	failed?: true;
	/** What the terminal shows under the step. */
	output?: readonly string[];
}

const REFACTOR: readonly Step[] = [
	{
		name: "read",
		text: "Reading the session store",
		seconds: 6,
		output: ["src/auth/session-store.ts · 214 lines"],
	},
	{
		name: "edit",
		text: "Moving token refresh behind the store",
		seconds: 11,
		output: [
			"\x1b[31m- const token = await refresh(user.token);\x1b[0m",
			"\x1b[32m+ const token = await store.freshToken(user.id);\x1b[0m",
		],
	},
	{
		name: "bash",
		text: "Running the auth tests",
		seconds: 17,
		failed: true,
		output: [
			"\x1b[32m✓\x1b[0m login keeps the session",
			"\x1b[31m✗\x1b[0m refresh is single-flight",
			"41 pass, 1 fail",
		],
	},
	{ text: "Two callers can still refresh at once, so I'm sharing the pending promise.", seconds: 8 },
	{
		name: "edit",
		text: "Sharing the pending refresh",
		seconds: 9,
		output: ["\x1b[32m+ this.#pending ??= this.#refresh(id);\x1b[0m"],
	},
	{
		name: "bash",
		text: "Running the auth tests again",
		seconds: 15,
		output: ["\x1b[32m✓\x1b[0m refresh is single-flight", "\x1b[32m42 pass\x1b[0m, 0 fail"],
	},
];

const SPIKE: readonly Step[] = [
	{ text: "The wasm build is 2.4× faster on large inputs, but slower under 1 KB because of the copy.", seconds: 14 },
	{
		name: "bash",
		text: "Benchmarking small inputs",
		seconds: 19,
		output: ["wasm  \x1b[33m1.82 µs\x1b[0m/iter", "js    \x1b[32m0.94 µs\x1b[0m/iter"],
	},
	{ name: "grep", text: "Finding the callers that pass small buffers", seconds: 7, output: ["9 matches in 4 files"] },
];

const DOCS: readonly Step[] = [
	{ name: "read", text: "Reading the setup guide", seconds: 5, output: ["docs/setup.md · 96 lines"] },
	{
		name: "edit",
		text: "Rewriting the install section",
		seconds: 12,
		output: ["\x1b[32m+ npm install -g @acme/cli\x1b[0m"],
	},
];

const PROFILING: readonly Step[] = [
	{ name: "bash", text: "Recording a CPU profile", seconds: 24, output: ["profile written to out/cpu.prof"] },
	{ name: "task", text: "Handing the three hot paths to subagents", seconds: 6, output: ["3 agents started"] },
];

const NOTES: readonly Step[] = [
	{ name: "bash", text: "Listing the merged pull requests", seconds: 5, output: ["31 merged since v0.41"] },
	{ name: "write", text: "Drafting the release notes", seconds: 16, output: ["docs/releases/0.42.md"] },
];

/** How a fixture session behaves: `loop` keeps working through its steps, `done` finished them `agoSeconds` before the mock started. */
interface Script {
	steps: readonly Step[];
	mode: "loop" | "done";
	agoSeconds: number;
	row: Partial<CompanionHost>;
	/** Laid over the activity worked out from the steps. */
	activity?: CollabActivity;
}

const MAX_RECENT = 5;

export interface MockActivity {
	/** The rows with what each session is doing now; rows without a script stay as they are. */
	decorate(hosts: readonly CompanionHost[]): CompanionHost[];
	pane(instanceId: string): PaneCapture;
}

export function createMockActivity(startedAt: number): MockActivity {
	const scripts: Record<string, Script> = {
		"inst-1": {
			steps: REFACTOR,
			mode: "loop",
			agoSeconds: 94,
			row: { participants: 2, speed: { requests: 20, tokensPerSecond: 126.4, ttftMs: 1_640, hitPct: 98.4 } },
			activity: { subagents: 2 },
		},
		"inst-3": {
			steps: DOCS,
			mode: "done",
			agoSeconds: 48,
			row: {
				inputKind: "approval",
				speed: { requests: 20, tokensPerSecond: 80.2, ttftMs: 6_120, hitPct: 98.1 },
			},
			activity: {
				turnStartedAt: startedAt - 130_000,
				tool: { name: "bash", intent: "Publishing the docs preview", startedAt: startedAt - 48_000 },
			},
		},
		"inst-5": {
			steps: SPIKE,
			mode: "loop",
			agoSeconds: 402,
			row: { speed: { requests: 14, tokensPerSecond: 150.3, ttftMs: 1_310, hitPct: 94.2 } },
		},
		"inst-8": {
			steps: NOTES,
			mode: "done",
			agoSeconds: 3 * 3600,
			row: { speed: { requests: 20, tokensPerSecond: 104.8, ttftMs: 1_420, hitPct: 95 } },
		},
		"inst-9": {
			steps: PROFILING,
			mode: "done",
			agoSeconds: 210,
			row: { backgroundWork: true },
			activity: { subagents: 3 },
		},
		"inst-10": { steps: [], mode: "done", agoSeconds: 0, row: { relayConnected: false } },
	};

	/** The steps finished by `now`, oldest first and at most `max`, and the one running (a loop always has one). */
	function progress(
		script: Script,
		now: number,
		max: number,
	): { past: { step: Step; at: number }[]; running?: Step; since: number } {
		const { steps, mode, agoSeconds } = script;
		const past: { step: Step; at: number }[] = [];
		let at = startedAt - agoSeconds * 1000;
		if (mode === "done") {
			for (const step of steps.toReversed()) {
				past.unshift({ step, at });
				at -= step.seconds * 1000;
			}
			return { past: past.slice(-max), since: at };
		}
		// Whole rounds are skipped, all but the last two, whose steps are what `recent` and the terminal can still show.
		const round = steps.reduce((sum, step) => sum + step.seconds * 1000, 0);
		at += Math.max(0, Math.floor((now - at) / round) - 2) * round;
		for (let i = 0; ; i++) {
			const step = steps[i % steps.length]!;
			const end = at + step.seconds * 1000;
			if (end > now) return { past: past.slice(-max), running: step, since: at };
			past.push({ step, at: end });
			at = end;
		}
	}

	return {
		decorate: hosts =>
			hosts.map(host => {
				const script = scripts[host.instanceId];
				if (script === undefined) return host;
				const { past, running, since } = progress(script, Date.now(), 12);
				const recent = past.flatMap(({ step, at }) =>
					step.name === undefined ? [] : [{ name: step.name, intent: step.text, ok: step.failed !== true, at }],
				);
				const activity: CollabActivity = {
					...(running === undefined
						? {}
						: {
								turnStartedAt: startedAt - script.agoSeconds * 1000,
								...(running.name === undefined
									? { text: running.text }
									: { tool: { name: running.name, intent: running.text, startedAt: since } }),
							}),
					...(recent.length === 0 ? {} : { recent: recent.slice(-MAX_RECENT) }),
					...script.activity,
				};
				return { ...host, ...script.row, ...(Object.keys(activity).length === 0 ? {} : { activity }) };
			}),
		pane: instanceId => {
			const at = Date.now();
			const script = scripts[instanceId];
			if (script === undefined || script.steps.length === 0)
				return { target: null, text: "This session does not run inside tmux.", cols: 0, rows: 0, at };
			const { past, running, since } = progress(script, at, 12);
			const lines = past.flatMap(({ step }) =>
				step.name === undefined
					? ["", step.text, ""]
					: [
							`${step.failed ? "\x1b[31m●" : "\x1b[32m●"}\x1b[0m \x1b[1m${step.name}\x1b[0m \x1b[90m${step.text}\x1b[0m`,
							...(step.output ?? []).map(line => `  \x1b[90m│\x1b[0m ${line}`),
						],
			);
			const waiting = script.activity?.tool;
			if (running?.name === undefined && running !== undefined) lines.push("", running.text);
			else if (running !== undefined) {
				const spinner = "⠋⠙⠹⠸⠼⠴⠦⠧"[Math.floor(at / 1000) % 8];
				lines.push(
					`\x1b[35m${spinner}\x1b[0m \x1b[1m${running.name}\x1b[0m \x1b[90m${running.text} (${Math.floor((at - since) / 1000)}s)\x1b[0m`,
				);
			} else if (waiting !== undefined)
				lines.push(
					"",
					`\x1b[33m? Allow ${waiting.name}\x1b[0m  npm run docs:preview -- --publish`,
					"  \x1b[7m Allow \x1b[0m  Deny",
				);
			lines.push("", "\x1b[90m" + "─".repeat(84) + "\x1b[0m", "\x1b[35m❯\x1b[0m ", "");
			return { target: `omp-${instanceId}:0.0`, text: lines.join("\n"), cols: 100, rows: 40, at };
		},
	};
}
