import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MissionBoard, MissionGrid } from "../src/components/mission/MissionBoard";
import { parseAnsi } from "../src/lib/ansi";
import { type CompanionHost, type CompanionPhase, INITIAL_SNAPSHOT } from "../src/lib/companion";
import type { ComputerHandle } from "../src/lib/computers";
import {
	activityLine,
	agoLabel,
	bySpeed,
	collectMission,
	elapsedLabel,
	MISSION_STATES,
	type MissionComputer,
	missionCounts,
	missionState,
	peekPosition,
	summaryText,
	tailLines,
	todoSegments,
	turnStartedAt,
} from "../src/lib/mission";

const NOW = 1_800_000_000_000;

function host(id: string, over: Partial<CompanionHost> = {}): CompanionHost {
	return {
		instanceId: id,
		sessionId: `s-${id}`,
		sessionName: id,
		cwd: `/work/${id}`,
		model: null,
		startedAt: NOW,
		participants: 1,
		busy: false,
		inputRequired: false,
		relayConnected: true,
		...over,
	};
}

const computer = (id: string, hosts: CompanionHost[], phase: CompanionPhase = "live"): MissionComputer => ({
	id,
	name: id,
	snap: { phase, hosts },
});
const lineOf = (over: Partial<CompanionHost>) => {
	const row = host("a", over);
	return activityLine(row, missionState(row));
};

describe("missionState", () => {
	it("puts a dropped relay over a question, and a question over work", () => {
		const asking = { busy: true, inputRequired: true };
		expect(missionState(host("a", { ...asking, relayConnected: false }))).toBe("offline");
		expect(missionState(host("a", asking))).toBe("needs-you");
		expect(missionState(host("a", { busy: true, backgroundWork: true }))).toBe("working");
	});

	it("tells background work from idle, and unreported from both", () => {
		expect(missionState(host("a", { backgroundWork: true }))).toBe("background");
		expect(missionState(host("a", { activity: { subagents: 1 } }))).toBe("background");
		expect(missionState(host("a"))).toBe("idle");
		expect(missionState(host("a", { busy: null }))).toBe("unknown");
	});
});

describe("collectMission", () => {
	it("groups by urgency across computers and keeps the listed order inside a group", () => {
		const { sessions } = collectMission([
			computer("mac", [host("idle-1"), host("work-1", { busy: true }), host("idle-2")]),
			computer("server", [host("work-2", { busy: true }), host("ask", { inputRequired: true })]),
		]);
		expect(sessions.map(session => session.host.instanceId)).toEqual(["ask", "work-1", "work-2", "idle-1", "idle-2"]);
	});

	it("keeps two computers' sessions apart when they share an instance id", () => {
		const { sessions } = collectMission([computer("mac", [host("x")]), computer("server", [host("x")])]);
		expect(new Set(sessions.map(session => session.key)).size).toBe(2);
	});

	it("keeps the sessions through a reconnect, and names a computer that is gone instead of listing it", () => {
		const { sessions, away } = collectMission([
			computer("mac", [host("a")], "connecting"),
			computer("server", [host("b")], "offline"),
		]);
		expect(sessions.map(session => session.host.instanceId)).toEqual(["a"]);
		expect(away).toEqual(["server"]);
	});
});

describe("summaryText", () => {
	it("counts each state and leaves out the empty ones", () => {
		const { sessions } = collectMission([
			computer("mac", [
				host("a", { busy: true }),
				host("b", { busy: true }),
				host("c", { inputRequired: true }),
				host("d"),
			]),
		]);
		expect(summaryText(missionCounts(sessions))).toBe("2 working · 1 needs you · 1 idle");
		expect(summaryText(missionCounts([]))).toBe("No sessions");
	});
});

describe("bySpeed", () => {
	it("puts the fastest first across states and the unmeasured last, and does not swap equal readings", () => {
		const { sessions } = collectMission([
			computer("mac", [
				host("unmeasured", { busy: true }),
				host("slow", { busy: true, speed: { requests: 9, tokensPerSecond: 52 } }),
				host("even-a", { speed: { requests: 9, tokensPerSecond: 119.6 } }),
				host("even-b", { speed: { requests: 9, tokensPerSecond: 120.4 } }),
			]),
		]);
		expect(bySpeed(sessions).map(session => session.host.instanceId)).toEqual([
			"even-a",
			"even-b",
			"slow",
			"unmeasured",
		]);
	});
});

describe("activityLine", () => {
	const todo = { done: 1, total: 3, current: "Write the parser", lastDone: "Read the spec" };

	it("prefers the running tool, then the reply, then the todo list", () => {
		const tool = { name: "bash", intent: "Running the tests", startedAt: NOW };
		expect(lineOf({ busy: true, todo, activity: { tool, text: "So" } })).toEqual({
			kind: "tool",
			label: "bash",
			text: "Running the tests",
			since: NOW,
		});
		expect(lineOf({ busy: true, todo, activity: { text: "So" } })).toMatchObject({ kind: "reply", text: "So" });
		expect(lineOf({ busy: true, todo })).toMatchObject({ kind: "todo", text: "Write the parser" });
		expect(lineOf({ todo: { ...todo, current: null } })).toMatchObject({ kind: "todo", text: "Read the spec" });
	});

	it("asks for the answer a session waits on, whatever tool raised it", () => {
		const activity = { tool: { name: "bash", startedAt: NOW } };
		expect(lineOf({ inputRequired: true, inputKind: "approval", activity })).toMatchObject({
			kind: "input",
			label: "bash",
			text: "Waiting for your approval",
		});
	});

	it("does not call a session of an older omp idle", () => {
		expect(lineOf({ busy: true })).toMatchObject({ kind: "busy" });
		expect(lineOf({ busy: null })).toMatchObject({ kind: "unknown" });
		expect(lineOf({})).toEqual({ kind: "idle", text: "Idle" });
	});
});

describe("clocks", () => {
	it("tick up without rounding into the next unit, and never run backwards", () => {
		expect([-500, 59_999, 60_000, 247_000, 3_599_999, 3_840_000, 90_000_000].map(elapsedLabel)).toEqual([
			"0s",
			"59s",
			"1m 00s",
			"4m 07s",
			"59m 59s",
			"1h 04m",
			"1d 01h",
		]);
		expect([1_000, 42_000, 300_000, 7_200_000].map(agoLabel)).toEqual(["just now", "42s ago", "5m ago", "2h ago"]);
	});

	it("show a turn only while the session is on one", () => {
		expect(turnStartedAt({ turnStartedAt: NOW }, "working")).toBe(NOW);
		expect(turnStartedAt({ turnStartedAt: NOW }, "idle")).toBeNull();
		expect(turnStartedAt(undefined, "working")).toBeNull();
	});
});

describe("todoSegments", () => {
	it("draws one segment per task, and shares of a long list that never look finished early", () => {
		expect(todoSegments({ done: 1, total: 3 })).toEqual(["done", "current", "todo"]);
		expect(todoSegments({ done: 2, total: 2 })).toEqual(["done", "done"]);
		const long = todoSegments({ done: 99, total: 100 });
		expect(long.length).toBe(12);
		expect(long.at(-1)).toBe("current");
	});
});

describe("tailLines", () => {
	it("keeps the last written lines with their style and drops the pane's blank foot", () => {
		const lines = tailLines(parseAnsi("one\n\x1b[31mtwo\nthree\x1b[0m\n\n  \n"), 2);
		expect(lines.map(spans => spans.map(span => [span.text, span.fg]))).toEqual([[["two", 1]], [["three", 1]]]);
	});
});

describe("peekPosition", () => {
	const view = { width: 1400, height: 900 };
	const size = { width: 480, height: 620 };

	it("stands beside its tile, flips at the window's edge, and stays inside", () => {
		const right = peekPosition({ left: 20, top: 100, right: 330, bottom: 260 }, view, size);
		expect(right.left).toBeGreaterThan(300);
		const flipped = peekPosition({ left: 1050, top: 800, right: 1380, bottom: 890 }, view, size);
		expect(flipped.left + size.width).toBeLessThan(1070);
		expect(flipped.top + size.height).toBeLessThan(view.height);
		expect(peekPosition({ left: 0, top: 0, right: 500, bottom: 90 }, { width: 500, height: 640 }, size).left).toBe(
			12,
		);
	});
});

describe("MissionGrid", () => {
	beforeEach(() => void setSystemTime(NOW));
	afterEach(() => void setSystemTime());
	const controls = { hoverIn: () => {}, hoverOut: () => {}, pin: () => {} };
	const html = (computers: MissionComputer[], several = false) =>
		renderToStaticMarkup(
			<MissionGrid
				sessions={collectMission(computers).sessions}
				several={several}
				states={MISSION_STATES}
				opening={null}
				peeking={null}
				controls={controls}
				onOpen={() => {}}
			/>,
		);

	it("draws a working session's tool, progress, model, subagents and people", () => {
		const text = html([
			computer("mac", [
				host("refactor", {
					busy: true,
					model: "anthropic/claude-sonnet-5-5",
					participants: 3,
					todo: { done: 2, total: 4, current: "Split it", lastDone: null },
					activity: { tool: { name: "bash", intent: "Running tests", startedAt: NOW }, subagents: 2 },
				}),
			]),
		]);
		for (const part of ["Open refactor", "Running tests", "2 of 4 tasks done", "claude-sonnet-5-5", "2 agents"])
			expect(text).toContain(part);
		expect(text).not.toContain("mac");
	});

	it("names an unnamed session after its folder and its computer when there are several", () => {
		const text = html([computer("mac", [host("a", { sessionName: null, cwd: "/work/website" })])], true);
		expect(text).toContain("Open website");
		expect(text).toContain("mac");
	});

	it("puts the session that needs an answer before the others", () => {
		const text = html([computer("mac", [host("busy", { busy: true }), host("asks", { inputRequired: true })])]);
		expect(text.indexOf("Open asks")).toBeLessThan(text.indexOf("Open busy"));
	});
});

describe("MissionBoard", () => {
	const handle = (hosts: CompanionHost[]): ComputerHandle => ({
		id: "mac",
		name: "mac",
		client: null,
		snap: { ...INITIAL_SNAPSHOT, phase: "live", hosts },
		error: null,
	});
	const html = (hosts: CompanionHost[], embedded = false) =>
		renderToStaticMarkup(
			<MissionBoard computers={[handle(hosts)]} embedded={embedded} onOpenHost={() => Promise.resolve()} />,
		);

	it("folds the quiet sessions into a row that names them, and keeps the others as tiles", () => {
		const text = html([
			host("resting"),
			host("dropped", { relayConnected: false }),
			host("coding", { busy: true }),
			host("older", { busy: null }),
		]);
		expect(text).toContain("Open coding");
		// Unreported is not idle: it may well be working.
		expect(text).toContain("Open older");
		expect(text).not.toContain("Open resting");
		expect(text).not.toContain("Open dropped");
		expect(text).toContain("1 idle · 1 disconnected");
		expect(text).toContain("resting, dropped");
	});

	it("says so when nothing is happening", () => {
		expect(html([host("resting")])).toContain("All quiet");
	});

	it("leads to the full pane from the start screen, and is not there without a session", () => {
		expect(html([host("coding", { busy: true })], true)).toContain("Open Mission control");
		expect(html([host("coding", { busy: true })])).not.toContain("Open Mission control");
		expect(html([], true)).toBe("");
	});
});
