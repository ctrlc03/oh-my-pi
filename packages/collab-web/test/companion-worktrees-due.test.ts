import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createWorktree, discardWorktree } from "../scripts/companion-gitflow";
import {
	createWorktreeSweeper,
	DEFAULT_GIT_FLOW_SETTINGS,
	dueNotice,
	type GitFlowFile,
	parseGitFlowFile,
	parseGitFlowSettings,
	removeDueWorktrees,
	sweepWorktrees,
} from "../scripts/companion-worktrees";

const DAY = 86_400_000;

let tmp: string;
let repo: string;
let trees: string;

async function run(cwd: string, ...args: string[]): Promise<string> {
	const proc = Bun.spawn(args, { cwd, stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (code !== 0) throw new Error(err);
	return out.trim();
}

const exists = (dir: string) =>
	fs.stat(dir).then(
		() => true,
		() => false,
	);

beforeAll(async () => {
	tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "companion-worktrees-due-")));
	repo = path.join(tmp, "repo");
	trees = path.join(tmp, "trees");
	await fs.mkdir(repo);
	await run(repo, "git", "init", "-q", "-b", "main");
	for (const [key, value] of [
		["user.name", "t"],
		["user.email", "t@t"],
		["commit.gpgsign", "false"],
	] as const) {
		await run(repo, "git", "config", key, value);
	}
	await fs.writeFile(path.join(repo, "a.txt"), "one\n");
	await run(repo, "git", "add", ".");
	await run(repo, "git", "commit", "-q", "-m", "init");
});

afterAll(async () => {
	await fs.rm(tmp, { recursive: true, force: true });
});

beforeEach(async () => {
	await fs.rm(trees, { recursive: true, force: true });
});

afterEach(async () => {
	await fs.rm(trees, { recursive: true, force: true });
	await run(repo, "git", "worktree", "prune");
	const branches = (await run(repo, "git", "branch", "--format=%(refname:short)")).split("\n");
	for (const branch of branches) if (branch !== "main") await run(repo, "git", "branch", "-D", branch);
});

/** Branches starting with `done` have a merged pull request; the others an open one. */
const prState = async (_root: string, branch: string) =>
	branch.startsWith("done") ? ("MERGED" as const) : ("OPEN" as const);
const cleanup = (mode: GitFlowFile["settings"]["cleanup"]["mode"]) => ({ mode, days: 14 });

const find = (runningCwds: string[] = [], now = Date.now()) =>
	sweepWorktrees({
		dirs: [trees],
		cleanup: cleanup("ask"),
		runningCwds,
		now,
		prState,
		measure: async () => 1_000_000,
	});

const removeDue = (paths: string[], now = Date.now(), runningCwds: string[] = []) =>
	removeDueWorktrees(paths, { dirs: [trees], cleanup: cleanup("ask"), runningCwds, now, prState });

/** A detached checkout under `<trees>/repo/<name>`, as a pull request review leaves one. */
async function detached(name: string): Promise<string> {
	const folder = path.join(trees, "repo", name);
	await run(repo, "git", "worktree", "add", "--detach", folder, "HEAD");
	return await fs.realpath(folder);
}

describe("cleanup settings", () => {
	it("defaults to asking after 14 days", () => {
		expect(DEFAULT_GIT_FLOW_SETTINGS.cleanup).toEqual({ mode: "ask", days: 14 });
		expect(parseGitFlowFile(null).settings.cleanup).toEqual({ mode: "ask", days: 14 });
	});

	it("reads the automatic modes of older settings as auto and keeps their days", () => {
		for (const old of ["merged", "inactive"]) {
			for (const strict of [true, false]) {
				expect(
					parseGitFlowSettings({ ...DEFAULT_GIT_FLOW_SETTINGS, cleanup: { mode: old, days: 30 } }, strict).cleanup,
				).toEqual({
					mode: "auto",
					days: 30,
				});
			}
		}
		expect(parseGitFlowFile({ settings: { cleanup: { mode: "merged" } } }).settings.cleanup).toEqual({
			mode: "auto",
			days: 14,
		});
		expect(parseGitFlowFile({ settings: { cleanup: { mode: "off", days: 3 } } }).settings.cleanup).toEqual({
			mode: "off",
			days: 3,
		});
		expect(() =>
			parseGitFlowSettings({ ...DEFAULT_GIT_FLOW_SETTINGS, cleanup: { mode: "sometimes", days: 3 } }, true),
		).toThrow("invalid cleanup");
	});
});

describe("due worktrees", () => {
	it("lists a clean merged tree, with its size, and removes nothing in ask mode", async () => {
		const done = await createWorktree(repo, trees, "done-listed");
		const open = await createWorktree(repo, trees, "wip-recent");
		const found = await find();
		expect(found.removed).toEqual([]);
		expect(found.due).toEqual([
			{
				path: done.path,
				repo: "repo",
				branch: "done-listed",
				reason: "merged",
				lastActivity: expect.any(Number),
				sizeBytes: 1_000_000,
			},
		]);
		expect(await exists(done.path)).toBe(true);
		expect(await exists(open.path)).toBe(true);
	});

	it("lists a tree unused for the period, whatever its pull request", async () => {
		await createWorktree(repo, trees, "wip-old");
		expect((await find()).due).toEqual([]);
		const later = await find([], Date.now() + 15 * DAY);
		expect(later.due.map(tree => [tree.branch, tree.reason])).toEqual([["wip-old", "inactive"]]);
	});

	it("is not due when dirty (tracked or untracked) or when an omp works in it", async () => {
		const edited = await createWorktree(repo, trees, "done-edited");
		await fs.writeFile(path.join(edited.path, "a.txt"), "changed\n");
		const untracked = await createWorktree(repo, trees, "done-untracked");
		await fs.writeFile(path.join(untracked.path, "new.txt"), "work\n");
		const busy = await createWorktree(repo, trees, "done-running");
		const idle = await createWorktree(repo, trees, "wip-idle");
		const found = await find([path.join(busy.path, "src")], Date.now() + 15 * DAY);
		expect(found.due.map(tree => tree.path)).toEqual([idle.path]);
		expect((await find([path.join(busy.path, "src")])).due).toEqual([]);
	});

	it("takes a detached tree only when inactive and every commit in it is on a branch or remote", async () => {
		const reachable = await detached("review-reachable");
		const orphaning = await detached("scratch-commit");
		await run(orphaning, "git", "commit", "-q", "--allow-empty", "-m", "only here");
		// Not inactive yet: a detached tree has no pull request to wait for.
		expect((await find()).due).toEqual([]);
		const later = await find([], Date.now() + 15 * DAY);
		expect(later.due.map(tree => [tree.path, tree.branch, tree.reason])).toEqual([[reachable, null, "inactive"]]);
		// A branch that holds the commit makes the same tree removable.
		await run(repo, "git", "branch", "keeps-it", await run(orphaning, "git", "rev-parse", "HEAD"));
		const after = await find([], Date.now() + 15 * DAY);
		expect(after.due.map(tree => tree.path).sort()).toEqual([orphaning, reachable].sort());
	});

	it("never removes with `--force`: a dirty tree is the same refusal git gives", async () => {
		const done = await createWorktree(repo, trees, "done-auto");
		await fs.writeFile(path.join(done.path, "x.txt"), "work\n");
		const result = await sweepWorktrees({
			dirs: [trees],
			cleanup: cleanup("auto"),
			runningCwds: [],
			now: Date.now(),
			prState,
		});
		expect(result.removed).toEqual([]);
		expect(await Bun.file(path.join(done.path, "x.txt")).text()).toBe("work\n");
	});
});

describe("removing due worktrees", () => {
	it("removes what the user picked and keeps its branch", async () => {
		const done = await createWorktree(repo, trees, "done-pick");
		const other = await createWorktree(repo, trees, "done-other");
		const result = await removeDue([done.path]);
		expect(result).toEqual({ removed: [done.path], refused: [] });
		expect(await exists(done.path)).toBe(false);
		expect(await exists(other.path)).toBe(true);
		expect(await run(repo, "git", "branch", "--list", "done-pick")).toContain("done-pick");
	});

	it("refuses a tree that became dirty, got a session, or stopped being due, and says why", async () => {
		const dirty = await createWorktree(repo, trees, "done-became-dirty");
		expect((await find()).due.map(tree => tree.path)).toContain(dirty.path);
		await fs.writeFile(path.join(dirty.path, "late.txt"), "work\n");
		const busy = await createWorktree(repo, trees, "done-became-busy");
		const recent = await createWorktree(repo, trees, "wip-never-due");
		const stranger = await createWorktree(repo, path.join(tmp, "outside-due"), "done-stranger");
		const missing = path.join(trees, "repo", "missing");
		const result = await removeDue([dirty.path, busy.path, recent.path, stranger.path, missing], Date.now(), [
			busy.path,
		]);
		expect(result.removed).toEqual([]);
		expect(result.refused).toEqual([
			{ path: dirty.path, reason: "the worktree has uncommitted changes" },
			{ path: busy.path, reason: "a session is running or hibernated in this worktree" },
			{ path: recent.path, reason: "its pull request has not merged and it was used within 14 days" },
			{ path: stranger.path, reason: "not one of the companion's worktrees" },
			{ path: missing, reason: "the worktree is gone" },
		]);
		for (const tree of [dirty, busy, recent, stranger]) expect(await exists(tree.path)).toBe(true);
		expect(await Bun.file(path.join(dirty.path, "late.txt")).text()).toBe("work\n");
		await discardWorktree(stranger);
	});

	it("refuses a detached tree that gained a commit no branch holds", async () => {
		const clean = await detached("review-clean");
		expect((await removeDue([clean], Date.now() + 15 * DAY)).removed).toEqual([clean]);
		const committed = await detached("review-committed");
		await run(committed, "git", "commit", "-q", "--allow-empty", "-m", "late");
		const refused = await removeDue([committed], Date.now() + 30 * DAY);
		expect(refused.refused).toEqual([{ path: committed, reason: "it has commits that no branch or remote holds" }]);
		expect(await exists(committed)).toBe(true);
	});
});

describe("the sweeper in ask mode", () => {
	const make = (mode: () => GitFlowFile["settings"]["cleanup"]["mode"], onDue?: (count: number) => void) => {
		let clock = Date.now();
		const sweeper = createWorktreeSweeper({
			settings: () => ({ mode: mode(), days: 14 }),
			dirs: () => [trees],
			runningCwds: async () => [],
			now: () => clock,
			prState,
			measure: async () => 4096,
			onDue: due => onDue?.(due.length),
		});
		return { sweeper, advance: (ms: number) => (clock += ms) };
	};

	it("lists, tells the devices once when the list stops being empty, and removes only on request", async () => {
		const notified: number[] = [];
		const { sweeper, advance } = make(
			() => "ask",
			count => notified.push(count),
		);
		expect(sweeper.snapshot()).toEqual({ trees: [], checkedAt: null });
		expect((await sweeper.tick())?.due).toEqual([]);
		expect(notified).toEqual([]);

		const first = await createWorktree(repo, trees, "done-asked");
		const second = await createWorktree(repo, trees, "done-asked-too");
		advance(11 * 60_000);
		expect((await sweeper.tick())?.removed).toEqual([]);
		expect(notified).toEqual([2]);
		expect(sweeper.snapshot().trees.map(tree => tree.path)).toEqual([first.path, second.path]);
		expect(sweeper.snapshot().trees[0]?.sizeBytes).toBe(4096);
		expect(await exists(first.path)).toBe(true);

		// Still non-empty on the next round: no second notice.
		advance(11 * 60_000);
		await sweeper.tick();
		expect(notified).toEqual([2]);

		// One tree turns dirty before the user answers: it is refused, the other goes.
		await fs.writeFile(path.join(second.path, "late.txt"), "work\n");
		const outcome = await sweeper.remove([first.path, second.path]);
		expect(outcome.removed).toEqual([first.path]);
		expect(outcome.refused).toEqual([{ path: second.path, reason: "the worktree has uncommitted changes" }]);
		expect(sweeper.snapshot().trees.map(tree => tree.path)).toEqual([second.path]);
		expect(await exists(second.path)).toBe(true);
	});

	it("does not notify for a check the user asked for, and forgets the list when reset or switched off", async () => {
		const notified: number[] = [];
		let mode: GitFlowFile["settings"]["cleanup"]["mode"] = "ask";
		const { sweeper } = make(
			() => mode,
			count => notified.push(count),
		);
		await createWorktree(repo, trees, "done-forced");
		await sweeper.tick(true);
		expect(notified).toEqual([]);
		expect(sweeper.snapshot().trees).toHaveLength(1);
		sweeper.reset();
		expect(sweeper.snapshot()).toEqual({ trees: [], checkedAt: null });
		await sweeper.tick(true);
		mode = "off";
		expect(sweeper.snapshot().trees).toEqual([]);
		await expect(sweeper.remove([])).rejects.toThrow("worktree cleanup is off");
	});
});

describe("dueNotice", () => {
	it("names the count and size, and opens the settings that list them", () => {
		const notice = dueNotice(
			"studio",
			[
				{ path: "/a", repo: "r", branch: "b", reason: "merged", lastActivity: 0, sizeBytes: 2e9 },
				{ path: "/b", repo: "r", branch: null, reason: "inactive", lastActivity: 0, sizeBytes: null },
			],
			14,
		);
		expect(notice.title).toBe("studio has worktrees to clean up");
		expect(notice.body).toContain("2 worktrees (at least 2.0 GB)");
		expect(notice.tag).toBe("worktree-due");
	});
});
