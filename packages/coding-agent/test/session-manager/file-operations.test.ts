import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SessionHeader } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	findMostRecentSession,
	listSessions,
	resolveResumableSession,
	resolveResumeTarget,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getSessionsDir, removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { useTempAgentDir } from "../helpers/session-dirs-3";
import { makeAssistantMessage } from "./helpers";

const header = (id: string, cwd = "/tmp") =>
	JSON.stringify({ type: "session", id, timestamp: "2025-01-01T00:00:00Z", cwd });
const userMsg = (extra: object = {}) =>
	JSON.stringify({
		type: "message",
		...extra,
		timestamp: "2025-01-01T00:00:01Z",
		message: { role: "user", content: "hello", timestamp: 1 },
	});
let tempDir: string;
beforeEach(() => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "session-test-"));
});
afterEach(() => removeSyncWithRetries(tempDir));

describe("session file discovery", () => {
	it("loadEntriesFromFile skips malformed lines but keeps valid ones", async () => {
		const file = path.join(tempDir, "mixed.jsonl");
		fs.writeFileSync(file, `${header("abc")}\nnot valid json\n${userMsg({ id: "1", parentId: null })}\n`);
		expect((await loadEntriesFromFile(file)).map(e => e.type)).toEqual(["session", "message"]);
	});

	it("findMostRecentSession picks the newest valid session file", async () => {
		const write = (name: string, body: string, mtime: number) => {
			const file = path.join(tempDir, name);
			fs.writeFileSync(file, `${body}\n`);
			fs.utimesSync(file, mtime, mtime);
			return file;
		};
		write("older.jsonl", header("old"), 1);
		const newer = write("newer.jsonl", header("new"), 2);
		write("newest-invalid.jsonl", '{"type":"not-session"}', 3);
		expect(await findMostRecentSession(tempDir)).toBe(newer);
	});
});

describe("resolveResumableSession", () => {
	let sessionDir: string;
	beforeEach(() => {
		sessionDir = path.join(tempDir, "sessions");
		fs.mkdirSync(sessionDir);
	});
	const writeSession = (fileName: string, cwd: string, id: string) =>
		fs.writeFileSync(
			path.join(sessionDir, fileName),
			`${header(id, cwd)}\n${userMsg({ id: "m1", parentId: null })}\n`,
		);

	// "moved" was recorded under another cwd but lives in this dir, so it stays a local match.
	it.each([
		["missing", undefined],
		["resume", "resume1234"],
		["2025-02-03T04-05", "legacyabcd"],
		["legacy", "legacyabcd"],
		["moved", "moved1234"],
	])("query %p resolves %p, ignoring dangling links", async (query, expected) => {
		writeSession("2025-01-01_resume.jsonl", "/tmp/project", "resume1234");
		writeSession("2025-02-03T04-05-06-789Z_legacyabcd.jsonl", "/tmp/project", "legacyabcd");
		writeSession("2025-01-01_moved.jsonl", "/Users/old-user/project", "moved1234");
		fs.symlinkSync(path.join(tempDir, "missing.jsonl"), path.join(sessionDir, "dangling.jsonl"));
		const match = await resolveResumableSession(query, "/tmp/project", sessionDir);
		expect(match?.session.id).toBe(expected);
		if (expected) expect(match?.scope).toBe("local");
	});

	it("never reads past the start of a session to find one, and leaves listings their first prompt", async () => {
		const ids = ["019a0000-0000-7000-8000-000000000001", "019a0000-0000-7000-8000-000000000002"];
		// The first prompt sits past the prefix a scan reads, so a listing has to read the file to it.
		const filler = JSON.stringify({ type: "custom", id: "f", parentId: null, data: "x".repeat(16_384) });
		for (const [i, id] of ids.entries()) {
			fs.writeFileSync(
				path.join(sessionDir, `2025-01-0${i + 1}T00-00-00-000Z_${id}.jsonl`),
				`${header(id)}\n${filler}\n${userMsg({ id: "m1", parentId: "f" })}\n`,
			);
		}
		const scanLines = vi.spyOn(FileSessionStorage.prototype, "scanLines");
		try {
			for (const id of ids) expect((await resolveResumeTarget(id, "/tmp", sessionDir))?.session.id).toBe(id);
			expect(scanLines).not.toHaveBeenCalled();
			const listed = await listSessions(sessionDir, new FileSessionStorage());
			expect(listed.map(session => session.firstMessage)).toEqual(["hello", "hello"]);
		} finally {
			scanLines.mockRestore();
		}
	});

	it("finds a session by the id its file holds when the file is named after another", async () => {
		const [named, held] = ["019a0000-0000-7000-8000-00000000000a", "019a0000-0000-7000-8000-00000000000b"];
		const file = `2025-01-01T00-00-00-000Z_${named}.jsonl`;
		writeSession(file, "/tmp", held);
		const match = await resolveResumableSession(held, "/tmp", sessionDir);
		expect(match && path.basename(match.session.path)).toBe(file);
	});
});

describe("SessionManager with an isolated agent dir", () => {
	useTempAgentDir("session-agent-");
	const originalTmuxPane = process.env.TMUX_PANE;
	beforeEach(() => {
		// Deterministic terminal id so newSession/continueRecent breadcrumbs stay scoped to this test.
		process.env.TMUX_PANE = "%legacy-migration-test";
	});
	afterEach(() => {
		if (originalTmuxPane === undefined) delete process.env.TMUX_PANE;
		else process.env.TMUX_PANE = originalTmuxPane;
	});

	it("stores temp-root cwd sessions under a -tmp- dir, migrating the legacy absolute dir", () => {
		const cwd = path.join(tempDir, "cwd");
		fs.mkdirSync(cwd);
		const oldDir = path.join(
			getSessionsDir(),
			`--${path
				.resolve(cwd)
				.replace(/^[/\\]/, "")
				.replace(/[/\\:]/g, "-")}--`,
		);
		fs.mkdirSync(oldDir, { recursive: true });
		fs.writeFileSync(path.join(oldDir, "carried.jsonl"), "marker\n");

		const tmpDir = path.join(getSessionsDir(), `-tmp-${path.relative(os.tmpdir(), cwd).replace(/[/\\:]/g, "-")}`);
		expect(path.dirname(SessionManager.create(cwd).getSessionFile()!)).toBe(tmpDir);
		expect(fs.existsSync(oldDir)).toBe(false);
		expect(fs.existsSync(path.join(tmpDir, "carried.jsonl"))).toBe(true);
	});

	describe("legacy session migration persistence", () => {
		const cleanup: Array<() => Promise<void>> = [];
		afterEach(async () => {
			for (const close of cleanup.splice(0)) await close();
		});
		function writeLegacy(...extra: string[]) {
			const file = path.join(tempDir, "legacy.jsonl");
			fs.writeFileSync(file, `${[header("legacy-session", tempDir), userMsg(), ...extra].join("\n")}\n`);
			fs.utimesSync(file, 1, 1);
			return { file, mtime: fs.statSync(file).mtimeMs };
		}
		async function expectRewritten(file: string, mtime: number, count: number) {
			const entries = await loadEntriesFromFile(file);
			expect(fs.statSync(file).mtimeMs).toBeGreaterThan(mtime);
			expect(entries.find((e): e is SessionHeader => e.type === "session")?.version).toBe(3);
			expect(entries).toHaveLength(count);
			for (const entry of entries.slice(1)) expect(typeof entry.id).toBe("string");
			return entries;
		}

		it("keeps legacy migration in memory until later persisted activity rewrites the file", async () => {
			const { file, mtime } = writeLegacy(
				JSON.stringify({ type: "message", timestamp: "2025-01-01T00:00:02Z", message: makeAssistantMessage() }),
			);
			const session = await SessionManager.open(file, tempDir);
			cleanup.push(() => session.close());
			const [first, second] = session.getEntries();
			expect(first.parentId).toBeNull();
			expect(second.parentId).toBe(first.id);

			await session.flush();
			expect(fs.statSync(file).mtimeMs).toBe(mtime);
			session.appendMessage({ role: "user", content: "follow up", timestamp: Date.now() });
			await session.flush();
			await expectRewritten(file, mtime, 4);
		});

		it.each(["rewriteEntries", "ensureOnDisk"] as const)("%s forces the deferred legacy rewrite", async method => {
			const { file, mtime } = writeLegacy();
			const session = await SessionManager.open(file, tempDir);
			cleanup.push(() => session.close());
			await session[method]();
			const entries = await expectRewritten(file, mtime, 2);
			expect(entries[1]).toMatchObject({ type: "message", parentId: null });
		});

		// #5730: the /new boundary is durable, so relaunch resumes the fresh session.
		it("keeps an explicitly started session resumable after its first turn", async () => {
			const session = SessionManager.create(tempDir, tempDir);
			const turn = async (content: string) => {
				session.appendMessage({ role: "user", content, timestamp: Date.now() });
				session.appendMessage(makeAssistantMessage());
				await session.flush();
			};
			await turn("hello");
			const fresh = (await session.newSession())!;
			expect(fs.existsSync(fresh)).toBe(true);
			await turn("first message of fresh session");

			const resumed = await SessionManager.continueRecent(tempDir, tempDir);
			cleanup.push(
				() => resumed.close(),
				() => session.close(),
			);
			expect(resumed.getSessionFile()).toBe(fresh);
		});
	});
});
