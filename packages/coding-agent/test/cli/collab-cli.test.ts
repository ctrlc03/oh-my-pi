import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as collabCli from "@oh-my-pi/pi-coding-agent/cli/collab-cli";
import * as registry from "@oh-my-pi/pi-coding-agent/collab/registry";
import {
	COLLAB_REGISTRY_VERSION,
	type CollabHostPublication,
	type CollabHostSnapshot,
	type CollabIdleRegistrySource,
	type CollabIdleSnapshot,
	CollabLinkError,
	publishCollabHost,
	publishCollabIdle,
	resolveCollabHostLink,
} from "@oh-my-pi/pi-coding-agent/collab/registry";
import Collab from "@oh-my-pi/pi-coding-agent/commands/collab";
import { type CliConfig, CliUsageError } from "@oh-my-pi/pi-utils/cli";

interface HostFixture {
	snapshot: CollabHostSnapshot;
	controlUrl: string;
	viewUrl: string;
}

function host(name: string, fields: Partial<CollabHostSnapshot>): HostFixture {
	return {
		snapshot: {
			instanceId: `host-${name}`,
			generation: 1,
			pid: process.pid,
			sessionId: `sess-${name}`,
			sessionName: null,
			cwd: `/tmp/work/${name}`,
			model: null,
			startedAt: 1_700_000_000_000,
			participants: 1,
			relayConnected: false,
			inputRequired: false,
			busy: false,
			background: null,
			access: "view",
			...fields,
		},
		controlUrl: `https://collab.test/#${name}-CONTROL-url`,
		viewUrl: `https://collab.test/#${name}-VIEW-url`,
	};
}

const ALPHA = host("alpha", {
	generation: 2,
	sessionName: "Alpha Session",
	model: { provider: "test", id: "alpha-model" },
	participants: 3,
	relayConnected: true,
	inputRequired: true,
	busy: true,
	access: "control",
});
const BRAVO = host("bravo", { generation: 7, startedAt: 1_700_000_100_000 });

const publications: CollabHostPublication[] = [];
const tmpDirs: string[] = [];
const CONFIG: CliConfig = { bin: "omp", version: "0.0.0-test", commands: new Map() };

async function makeTmpDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-collab-cli-"));
	tmpDirs.push(dir);
	return dir;
}

async function publish(dir: string, fixture: HostFixture): Promise<void> {
	const pub = await publishCollabHost(
		{
			snapshot: () => fixture.snapshot,
			link: access =>
				access === "view" ? fixture.viewUrl : fixture.snapshot.access === "control" ? fixture.controlUrl : null,
		},
		{ dir, instanceId: fixture.snapshot.instanceId },
	);
	publications.push(pub);
}

const IDLE: CollabIdleSnapshot = {
	instanceId: "idle-delta",
	pid: process.pid,
	sessionId: "sess-delta",
	sessionName: "Delta Session",
	cwd: "/tmp/work/delta",
	model: { provider: "test", id: "delta-model" },
	startedAt: 1_700_000_200_000,
	busy: false,
};

async function publishIdle(dir: string, source: Partial<CollabIdleRegistrySource> = {}): Promise<void> {
	const pub = await publishCollabIdle(
		{
			snapshot: () => IDLE,
			start: async access => ({ generation: 1, access, url: `https://collab.test/#delta-${access}-url` }),
			...source,
		},
		{ dir, instanceId: IDLE.instanceId },
	);
	publications.push(pub);
}

/** Runs `omp collab <argv>` through parsing and the real handlers with the registry in `dir`; returns printed lines. */
async function runCommand(argv: string[], dir: string): Promise<string[]> {
	const calls: string[] = [];
	const print = (line: string) => {
		calls.push(line);
	};
	const list = collabCli.runCollabListCommand;
	const link = collabCli.runCollabLinkCommand;
	const listSpy = spyOn(collabCli, "runCollabListCommand").mockImplementation(args =>
		list({ ...args, registry: { dir } }, print),
	);
	const linkSpy = spyOn(collabCli, "runCollabLinkCommand").mockImplementation(args =>
		link({ ...args, registry: { dir } }, print),
	);
	const start = collabCli.runCollabStartCommand;
	const startSpy = spyOn(collabCli, "runCollabStartCommand").mockImplementation(args =>
		start({ ...args, registry: { dir } }, print),
	);
	try {
		await new Collab(argv, CONFIG).run();
	} finally {
		listSpy.mockRestore();
		linkSpy.mockRestore();
		startSpy.mockRestore();
	}
	return calls;
}

/** A registry dir publishing `fixtures`. */
async function registryWith(...fixtures: HostFixture[]): Promise<string> {
	const dir = await makeTmpDir();
	for (const fixture of fixtures) await publish(dir, fixture);
	return dir;
}

const plain = (calls: string[]) => Bun.stripANSI(calls.join("\n"));

function expectNoUrls(text: string): void {
	for (const fixture of [ALPHA, BRAVO]) {
		expect(text).not.toContain(fixture.controlUrl);
		expect(text).not.toContain(fixture.viewUrl);
	}
}

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(publications.splice(0).map(pub => pub.close()));
	for (const dir of tmpDirs.splice(0)) {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

describe("Collab CLI", () => {
	it("reports no active hosts against an empty registry", async () => {
		expect(plain(await runCommand(["list"], await makeTmpDir()))).toBe("No active Collab hosts.");
	});

	it("lists host identities, sessions, generations and attention state without either capability", async () => {
		const text = plain(await runCommand(["list"], await registryWith(BRAVO, ALPHA)));

		for (const fragment of [
			"2 active Collab hosts",
			"host-alpha  Alpha Session (sess-alpha)  /tmp/work/alpha",
			"host-bravo  sess-bravo  /tmp/work/bravo",
			`pid ${process.pid}`,
			"gen 2 · test/alpha-model",
			"gen 7 · no model",
			"2 guests · control · relay connected · input required · working",
			"0 guests · view · relay reconnecting · idle",
		]) {
			expect(text).toContain(fragment);
		}
		expect(text.indexOf(ALPHA.snapshot.instanceId)).toBeLessThan(text.indexOf(BRAVO.snapshot.instanceId));
		expectNoUrls(text);
	});

	it("renders no activity token for a host that does not report busy", async () => {
		const text = plain(await runCommand(["list"], await registryWith(host("charlie", { busy: null }))));
		expect(text).toContain("host-charlie");
		// An older host reports nothing, and the row guesses nothing.
		expect(text).not.toMatch(/working|idle/);
	});

	it("emits repeatable, two-space metadata-only JSON for list and the default action with -j", async () => {
		const dir = await registryWith(BRAVO, ALPHA);
		const text = plain(await runCommand(["list", "--json"], dir));

		expect(text).toBe(
			JSON.stringify(
				{ version: COLLAB_REGISTRY_VERSION, hosts: [ALPHA.snapshot, BRAVO.snapshot], idle: [] },
				null,
				2,
			),
		);
		expectNoUrls(text);
		expect(plain(await runCommand(["-j"], dir))).toBe(text);
	});

	it("lists idle sessions in their own section, apart from hosts, and under `idle` in JSON", async () => {
		const dir = await registryWith(ALPHA);
		await publishIdle(dir);
		const text = plain(await runCommand(["list"], dir));

		expect(text).toContain("1 active Collab host");
		expect(text).toContain("1 idle omp session (not shared)");
		expect(text).toContain("idle-delta  Delta Session (sess-delta)  /tmp/work/delta");
		expect(text).toContain("omp collab start <instanceId|pid>");
		// Hosts come first; the idle process is not rendered as a host row.
		expect(text.indexOf("host-alpha")).toBeLessThan(text.indexOf("1 idle omp session"));
		expect(text.indexOf("idle-delta")).toBeGreaterThan(text.indexOf("1 idle omp session"));
		expect(text).not.toContain("gen 1");

		expect(JSON.parse(plain(await runCommand(["list", "--json"], dir)))).toEqual({
			version: COLLAB_REGISTRY_VERSION,
			hosts: [ALPHA.snapshot],
			idle: [IDLE],
		});
	});

	it("starts an idle session with control by default or view on request and prints only that link", async () => {
		const dir = await makeTmpDir();
		const requested: string[] = [];
		await publishIdle(dir, {
			start: async access => {
				requested.push(access);
				return { generation: 3, access, url: `https://collab.test/#delta-${access}-url` };
			},
		});
		expect(await runCommand(["start", String(process.pid)], dir)).toEqual(["https://collab.test/#delta-control-url"]);
		expect(await runCommand(["start", IDLE.instanceId, "--view"], dir)).toEqual([
			"https://collab.test/#delta-view-url",
		]);
		expect(requested).toEqual(["control", "view"]);

		expect(JSON.parse(plain(await runCommand(["start", IDLE.instanceId, "-j"], dir)))).toEqual({
			version: COLLAB_REGISTRY_VERSION,
			instanceId: IDLE.instanceId,
			generation: 3,
			access: "control",
			url: "https://collab.test/#delta-control-url",
		});
	});

	it("reports why an idle session could not start as a nonzero failure without output", async () => {
		const dir = await makeTmpDir();
		await publishIdle(dir, {
			start: () => Promise.reject(new Error("No relay configured.\nSet collab.relayUrl")),
		});
		const errors: string[] = [];
		spyOn(process.stderr, "write").mockImplementation(chunk => {
			errors.push(String(chunk));
			return true;
		});
		const previousExitCode = process.exitCode;
		try {
			expect(await runCommand(["start", IDLE.instanceId], dir)).toEqual([]);
			expect(process.exitCode).toBe(1);
			expect(errors.join("")).toBe(
				`error: session ${IDLE.instanceId} failed to start hosting: No relay configured. Set collab.relayUrl\n`,
			);
		} finally {
			process.exitCode = previousExitCode ?? 0;
		}
	});

	it.each([
		[[ALPHA.snapshot.instanceId], [ALPHA.controlUrl]],
		[[ALPHA.snapshot.instanceId, "--view"], [ALPHA.viewUrl]],
		// A unique PID selects the host too.
		[[String(process.pid)], [ALPHA.controlUrl]],
		[
			[ALPHA.snapshot.instanceId, "-j"],
			[
				JSON.stringify(
					{
						version: COLLAB_REGISTRY_VERSION,
						instanceId: "host-alpha",
						generation: 2,
						access: "control",
						url: ALPHA.controlUrl,
					},
					null,
					2,
				),
			],
		],
	])("link %j prints exactly the requested link", async (args, expected) => {
		expect(await runCommand(["link", ...args], await registryWith(ALPHA))).toEqual(expected);
	});

	it.each([
		{ code: "not_found", selector: "missing-host", fixtures: [] },
		{ code: "ambiguous", selector: String(process.pid), fixtures: [ALPHA, BRAVO] },
	])("surfaces $code as a nonzero failure with the registry message and no URL or stack", async testCase => {
		const dir = await registryWith(...testCase.fixtures);
		const error = await resolveCollabHostLink(testCase.selector, "control", { dir }).catch((error: unknown) => error);
		if (!(error instanceof CollabLinkError)) throw new Error("expected a registry selection failure");
		expect(error.code).toBe(testCase.code);
		const errors: string[] = [];
		spyOn(process.stderr, "write").mockImplementation(chunk => {
			errors.push(String(chunk));
			return true;
		});
		const previousExitCode = process.exitCode;
		try {
			expect(await runCommand(["link", testCase.selector, "--json"], dir)).toEqual([]);
			expect(process.exitCode).toBe(1);
			expect(errors.join("")).toBe(`error: ${error.message}\n`);
			expectNoUrls(errors.join(""));
		} finally {
			process.exitCode = previousExitCode ?? 0;
		}
	});

	it.each<[string[]]>([
		[["list", "--view"]],
		[["list", "extra"]],
		[["link"]],
		[["link", "a", "b"]],
		[["start"]],
		[["start", "a", "b"]],
	])("rejects %j through the usage path before invoking the registry", async argv => {
		const unexpected = new Error("registry must not be invoked for invalid usage");
		const listSpy = spyOn(registry, "listCollabSessions").mockRejectedValue(unexpected);
		const linkSpy = spyOn(registry, "resolveCollabHostLink").mockRejectedValue(unexpected);
		const startSpy = spyOn(registry, "startCollabSession").mockRejectedValue(unexpected);

		await expect(new Collab(argv, CONFIG).run()).rejects.toBeInstanceOf(CliUsageError);
		expect(listSpy).not.toHaveBeenCalled();
		expect(linkSpy).not.toHaveBeenCalled();
		expect(startSpy).not.toHaveBeenCalled();
	});
});
