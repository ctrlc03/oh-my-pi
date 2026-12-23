import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as crypto from "node:crypto";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	COLLAB_IDLE_REGISTRY_VERSION,
	COLLAB_REGISTRY_VERSION,
	type CollabActivity,
	type CollabHostPublication,
	type CollabHostRegistrySource,
	type CollabHostSnapshot,
	type CollabIdleRegistrySource,
	type CollabIdleSnapshot,
	CollabLinkError,
	listCollabHosts,
	listCollabSessions,
	publishCollabHost,
	publishCollabIdle,
	resolveCollabHostLink,
	startCollabSession,
} from "@oh-my-pi/pi-coding-agent/collab/registry";
import { IpcConnection, IpcServer, ipcEndpoint } from "@oh-my-pi/pi-natives";

const cleanupDirs: string[] = [];
const openPublications: CollabHostPublication[] = [];
const openServers: { server: IpcServer; connections: Set<IpcConnection> }[] = [];

afterEach(async () => {
	for (const pub of openPublications.splice(0)) await pub.close().catch(() => {});
	for (const { server, connections } of openServers.splice(0)) {
		// Hung fixture connections must not outlive the test.
		for (const connection of connections) connection.destroy();
		await server.close();
	}
	for (const dir of cleanupDirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-collab-registry-"));
	cleanupDirs.push(dir);
	return dir;
}

interface Fixture {
	snapshot: CollabHostSnapshot;
	roomKey: string;
	writeToken: string;
	controlUrl: string;
	viewUrl: string;
}

const hex = (bytes: number) => crypto.randomBytes(bytes).toString("hex");

function makeFixture(over: Partial<CollabHostSnapshot> = {}): Fixture {
	const roomKey = `ROOMKEY-${hex(6)}`;
	const writeToken = `WRITETOKEN-${hex(6)}`;
	return {
		snapshot: {
			instanceId: hex(8),
			generation: 1,
			sessionId: `sess-${hex(4)}`,
			sessionName: "Fixture Session",
			cwd: "/tmp/fixture-cwd",
			pid: process.pid,
			model: { provider: "test", id: "fixture-model" },
			startedAt: 1_700_000_000_000,
			participants: 3,
			relayConnected: true,
			inputRequired: false,
			busy: false,
			background: false,
			access: "control",
			...over,
		},
		roomKey,
		writeToken,
		controlUrl: `https://collab.example/control/#room=${roomKey}&k=${writeToken}`,
		viewUrl: `https://collab.example/view/#room=${roomKey}`,
	};
}

function sourceFor(f: Fixture): CollabHostRegistrySource {
	return {
		snapshot: () => f.snapshot,
		link: access => (access === "view" ? f.viewUrl : f.snapshot.access === "control" ? f.controlUrl : null),
	};
}

async function publish(dir: string, f: Fixture, source = sourceFor(f)): Promise<CollabHostPublication> {
	const pub = await publishCollabHost(source, { dir, instanceId: f.snapshot.instanceId });
	openPublications.push(pub);
	return pub;
}

/** Sends one JSON request line authenticated with the sole metadata file's token (unless overridden). */
async function rawRequest(dir: string, pub: CollabHostPublication, request: object): Promise<unknown> {
	const names = (await fs.readdir(dir)).filter(n => n.endsWith(".json"));
	expect(names).toHaveLength(1);
	const { token } = await Bun.file(path.join(dir, names[0]!)).json();
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const connection = await IpcConnection.connect(pub.endpoint, { framing: "lines" });
	connection.start(
		line => {
			resolve(line);
			connection.destroy();
		},
		reason => reject(new Error(`connection closed before a response: ${reason ?? "EOF"}`)),
	);
	connection.send(JSON.stringify({ v: COLLAB_REGISTRY_VERSION, token, ...request }));
	return JSON.parse(await promise);
}

const ok = (url: string) => ({ ok: true, v: COLLAB_REGISTRY_VERSION, url });
const refused = (error: string) => ({ ok: false, v: COLLAB_REGISTRY_VERSION, error });

async function writeMetadata(dir: string, name: string, meta: Record<string, unknown>): Promise<void> {
	await Bun.write(
		path.join(dir, name),
		JSON.stringify({
			instanceId: hex(8),
			version: COLLAB_REGISTRY_VERSION,
			createdAt: Date.now(),
			token: hex(16),
			...meta,
		}),
	);
}

function auxEndpoint(dir: string, label: string): string {
	return ipcEndpoint(dir, `${label}-${hex(4)}`);
}

/** A real PID whose process has already exited. */
const freshDeadPid = () => Bun.spawnSync([process.execPath, "-e", ""]).pid;

async function collectRegularFiles(dir: string): Promise<string[]> {
	const out: string[] = [];
	for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...(await collectRegularFiles(full)));
		else if (entry.isFile()) out.push(full);
	}
	return out;
}

const realConnect = IpcConnection.connect.bind(IpcConnection);

describe("collab registry", () => {
	it("lists metadata without capabilities and resolves only the requested access by instance ID", async () => {
		const dir = await tempDir();
		const f = makeFixture();
		await publish(dir, f);

		const hosts = await listCollabHosts({ dir });
		expect(hosts.map(host => host.instanceId)).toEqual([f.snapshot.instanceId]);
		expect(hosts[0]).not.toHaveProperty("url");
		expect(JSON.stringify(hosts)).not.toContain(f.roomKey);
		for (const access of ["control", "view"] as const) {
			expect(await resolveCollabHostLink(f.snapshot.instanceId, access, { dir })).toEqual({
				instanceId: f.snapshot.instanceId,
				generation: 1,
				access,
				url: access === "control" ? f.controlUrl : f.viewUrl,
			});
		}
	});

	it("carries a private host's `private: true` row through the registry and omits it otherwise", async () => {
		const privateDir = await tempDir();
		const privateFixture = makeFixture({ private: true });
		await publish(privateDir, privateFixture);
		const [privateRow] = await listCollabHosts({ dir: privateDir });
		expect(privateRow?.private).toBe(true);

		const plainDir = await tempDir();
		await publish(plainDir, makeFixture());
		const [plainRow] = await listCollabHosts({ dir: plainDir });
		expect(plainRow).not.toHaveProperty("private");
	});

	it("serves link requests on the wire per access, generation, and bearer", async () => {
		const dir = await tempDir();
		const f = makeFixture();
		const pub = await publish(dir, f);
		const link = { op: "link", access: "control", generation: 1 };

		expect(await rawRequest(dir, pub, link)).toEqual(ok(f.controlUrl));
		// The view answer is exactly the view URL: never the control capability.
		expect(await rawRequest(dir, pub, { ...link, access: "view" })).toEqual(ok(f.viewUrl));
		expect(await rawRequest(dir, pub, { ...link, access: "write" })).toEqual(refused("invalid_access"));
		expect(await rawRequest(dir, pub, {})).toEqual(refused("invalid_operation"));
		expect(await rawRequest(dir, pub, { op: "unknown" })).toEqual(refused("invalid_operation"));
		for (const op of [{ op: "snapshot" }, link]) {
			expect(await rawRequest(dir, pub, { ...op, token: "not-the-real-token" })).toEqual(
				refused("authentication_failed"),
			);
		}
		// A listed generation is stale once the room rotates; the successor's URL is not returned.
		f.snapshot.generation++;
		expect(await rawRequest(dir, pub, link)).toEqual(refused("stale_generation"));
	});

	it("refuses control access to a view-only host through resolution and the wire", async () => {
		const dir = await tempDir();
		const f = makeFixture({ access: "view" });
		const pub = await publish(dir, f);

		await expect(resolveCollabHostLink(f.snapshot.instanceId, "control", { dir })).rejects.toMatchObject({
			name: "CollabLinkError",
			code: "access_unavailable",
		});
		expect(await rawRequest(dir, pub, { op: "link", access: "control", generation: 1 })).toEqual(
			refused("access_unavailable"),
		);
		expect(await resolveCollabHostLink(f.snapshot.instanceId, "view", { dir })).toMatchObject({ url: f.viewUrl });
	});

	it("surfaces stale_generation when the host rotates between resolution's snapshot and link requests", async () => {
		const dir = await tempDir();
		const f = makeFixture();
		let rotate = false;
		await publish(dir, f, {
			...sourceFor(f),
			snapshot: () => {
				const snapshot = { ...f.snapshot };
				if (rotate) {
					f.snapshot.generation++;
					rotate = false;
				}
				return snapshot;
			},
		});
		await listCollabHosts({ dir });
		rotate = true;
		await expect(resolveCollabHostLink(f.snapshot.instanceId, "control", { dir })).rejects.toMatchObject({
			code: "stale_generation",
		});
	});

	// The listing inside resolution answers from generation 1; before the link request connects the room
	// rotates to its own endpoint. The caller must re-list, never be told control is unavailable.
	it.each([
		["the same access", "control"],
		["a view-only generation upgraded to control", "view"],
	] as const)("surfaces stale_generation when the room rotated to a new endpoint from %s", async (_, access) => {
		const dir = await tempDir();
		const pub = await publish(dir, makeFixture({ instanceId: "rotating", access }));
		const second = makeFixture({ instanceId: "rotating", generation: 2 });
		let connections = 0;
		const connect = spyOn(IpcConnection, "connect").mockImplementation(async (endpoint, options) => {
			if (++connections === 2) {
				await pub.close();
				await publish(dir, second);
			}
			return realConnect(endpoint, options);
		});
		try {
			await expect(resolveCollabHostLink("rotating", "control", { dir })).rejects.toMatchObject({
				code: "stale_generation",
			});
		} finally {
			connect.mockRestore();
		}
		expect(await listCollabHosts({ dir })).toMatchObject([{ instanceId: "rotating", generation: 2 }]);
		expect(await resolveCollabHostLink("rotating", "control", { dir })).toMatchObject({
			generation: 2,
			url: second.controlUrl,
		});
	});

	it("keeps a host with an oversized session name or cwd listable by bounding snapshot fields on the wire", async () => {
		const dir = await tempDir();
		// Each alone would push the snapshot JSON past the 64 KiB response cap.
		await publish(dir, makeFixture({ sessionName: "n".repeat(100_000), cwd: `/deep/${"d".repeat(100_000)}` }));
		expect(await listCollabHosts({ dir })).toMatchObject([
			{ sessionName: "n".repeat(1024), cwd: `/deep/${"d".repeat(1024 - "/deep/".length)}` },
		]);
	});

	it("lists the vendor agent behind a session and omits it for an omp session", async () => {
		const dir = await tempDir();
		const vendor = makeFixture({ instanceId: "vendor-one", agent: { id: "claude", name: "Claude Code" } });
		const omp = makeFixture({ instanceId: "omp-host-one" });
		await publish(dir, vendor);
		await publish(dir, omp);

		const hosts = await listCollabHosts({ dir });
		expect(hosts.find(host => host.instanceId === "vendor-one")?.agent).toEqual({
			id: "claude",
			name: "Claude Code",
		});
		expect(hosts.find(host => host.instanceId === "omp-host-one")).not.toHaveProperty("agent");
	});

	it("drops a malformed agent field instead of the host and bounds a long one", async () => {
		const dir = await tempDir();
		const garbled = makeFixture({ instanceId: "agent-garbled" });
		Object.assign(garbled.snapshot, { agent: { id: 7, name: "x" } });
		const long = makeFixture({
			instanceId: "agent-long",
			agent: { id: "custom:" + "a".repeat(5000), name: "n".repeat(5000) },
		});
		await publish(dir, garbled);
		await publish(dir, long);

		const hosts = await listCollabHosts({ dir });
		expect(hosts).toHaveLength(2);
		expect(hosts.find(host => host.instanceId === "agent-garbled")).not.toHaveProperty("agent");
		const bounded = hosts.find(host => host.instanceId === "agent-long")?.agent;
		expect(bounded?.id.length).toBeLessThanOrEqual(1024);
		expect(bounded?.name.length).toBeLessThanOrEqual(1024);
	});

	it("resolves selectors by instance ID first, then a unique PID, else ambiguous or not_found", async () => {
		const dir = await tempDir();
		const first = makeFixture({ instanceId: "99999999" });
		await publish(dir, first);
		expect(await resolveCollabHostLink(String(process.pid), "control", { dir })).toMatchObject({
			url: first.controlUrl,
		});
		// An exact numeric instance ID wins over a matching PID.
		await publish(dir, makeFixture({ instanceId: "numeric-pid", pid: 99_999_999 }));
		expect(await resolveCollabHostLink("99999999", "control", { dir })).toMatchObject({ instanceId: "99999999" });

		await publish(dir, makeFixture({ instanceId: "pid-second" }));
		await expect(resolveCollabHostLink(String(process.pid), "control", { dir })).rejects.toMatchObject({
			name: "CollabLinkError",
			code: "ambiguous",
		});
		await expect(resolveCollabHostLink("missing-host", "control", { dir })).rejects.toMatchObject({
			code: "not_found",
		});
	});

	it("lists a host that omits busy as unknown and drops one that reports garbage", async () => {
		const dir = await tempDir();
		// An omp older than the `busy` field: same protocol version, one key short.
		const older = makeFixture({ sessionId: "older-host" });
		const { busy: _busy, ...withoutBusy } = older.snapshot;
		await publish(dir, older, { snapshot: () => withoutBusy as CollabHostSnapshot, link: () => null });
		await publish(dir, makeFixture({ sessionId: "broken-host", busy: "yes" as unknown as boolean }));
		expect((await listCollabHosts({ dir })).map(host => [host.sessionId, host.busy])).toEqual([["older-host", null]]);
	});

	it("lists a host's activity, bounded, and drops a malformed one without dropping the row", async () => {
		const dir = await tempDir();
		const activity = {
			turnStartedAt: 1_700_000_100_000,
			tool: { name: "bash", intent: "Run the tests", startedAt: 1_700_000_101_000 },
			subagents: 2,
			recent: [{ name: "read", ok: false, at: 1_700_000_099_000 }],
		};
		await publish(dir, makeFixture({ sessionId: "busy-host", activity }));
		await publish(
			dir,
			makeFixture({
				sessionId: "long-host",
				activity: { text: `line one\n${"x".repeat(500)}`, tool: { name: "n".repeat(200), startedAt: 1 } },
			}),
		);
		await publish(dir, makeFixture({ sessionId: "plain-host" }));
		await publish(
			dir,
			// A tool that never says when it started: well-typed strings, not an activity.
			makeFixture({ sessionId: "broken-host", activity: { tool: { name: "bash" } } as unknown as CollabActivity }),
		);
		await publish(
			dir,
			makeFixture({
				sessionId: "overfull-host",
				activity: { recent: Array.from({ length: 6 }, (_, at) => ({ name: "t", ok: true, at })) },
			}),
		);

		const byId = new Map((await listCollabHosts({ dir })).map(host => [host.sessionId, host]));
		expect(byId.get("busy-host")?.activity).toEqual(activity);
		// The wire carries one line of at most 160 characters, so the newline never reaches a consumer.
		expect(byId.get("long-host")?.activity?.text).toBe(`line one ${"x".repeat(151)}`);
		expect(byId.get("long-host")?.activity?.tool?.name).toHaveLength(64);
		expect(byId.get("plain-host")).not.toHaveProperty("activity");
		expect(byId.get("broken-host")).toMatchObject({ sessionId: "broken-host" });
		expect(byId.get("broken-host")).not.toHaveProperty("activity");
		// A host that reports more steps than the contract allows is cut to the newest five, not dropped.
		expect(byId.get("overfull-host")?.activity?.recent?.map(step => step.at)).toEqual([1, 2, 3, 4, 5]);
	});

	it("lists a host's speed, and drops a malformed one without dropping the row", async () => {
		const dir = await tempDir();
		const speed = { requests: 20, tokensPerSecond: 142.5, ttftMs: 1_300, hitPct: 0 };
		await publish(dir, makeFixture({ sessionId: "fast-host", speed }));
		await publish(dir, makeFixture({ sessionId: "broken-host", speed: { requests: 3, hitPct: 140 } }));
		const byId = new Map((await listCollabHosts({ dir })).map(host => [host.sessionId, host]));
		expect(byId.get("fast-host")?.speed).toEqual(speed);
		expect(byId.get("broken-host")).toMatchObject({ sessionId: "broken-host" });
		expect(byId.get("broken-host")).not.toHaveProperty("speed");
	});

	it("keeps a legacy host's unclassified input distinct from no input", async () => {
		const dir = await tempDir();
		await publish(dir, makeFixture({ inputRequired: true }));
		const [host] = await listCollabHosts({ dir });
		expect(host?.inputRequired).toBe(true);
		expect(host).not.toHaveProperty("inputKind");
	});

	it("lists a host waiting on an unrecognized input kind without exposing the kind", async () => {
		const dir = await tempDir();
		// @ts-expect-error A newer host can publish a kind this client does not know.
		const f = makeFixture({ inputRequired: true, inputKind: "elicitation" });
		await publish(dir, f);
		const [host] = await listCollabHosts({ dir });
		expect(host).toMatchObject({ instanceId: f.snapshot.instanceId, inputRequired: true });
		expect(host).not.toHaveProperty("inputKind");
	});

	it("lists a host that omits background as unknown work in progress, not as none", async () => {
		const dir = await tempDir();
		// An omp older than the `background` field: it reports `busy` but not what else is running.
		const older = makeFixture({ sessionId: "no-background-host" });
		const { background: _background, ...withoutBackground } = older.snapshot;
		openPublications.push(
			await publishCollabHost(
				{ snapshot: () => withoutBackground as CollabHostSnapshot, link: () => null },
				{ dir, instanceId: older.snapshot.instanceId },
			),
		);
		const reporting = makeFixture({ sessionId: "reporting-host", background: true });
		await publish(dir, reporting);

		const hosts = await listCollabHosts({ dir });
		expect(hosts.map(host => [host.sessionId, host.background]).sort()).toEqual([
			["no-background-host", null],
			["reporting-host", true],
		]);
	});

	it("keeps both URLs and room secrets off disk even after resolving links", async () => {
		const dir = await tempDir();
		const f = makeFixture();
		await publish(dir, f);
		await resolveCollabHostLink(f.snapshot.instanceId, "control", { dir });
		await resolveCollabHostLink(f.snapshot.instanceId, "view", { dir });

		const files = (await fs.readdir(dir, { recursive: true, withFileTypes: true }))
			.filter(entry => entry.isFile())
			.map(entry => path.join(entry.parentPath, entry.name));
		expect(files.filter(file => file.endsWith(".json"))).toHaveLength(1);
		for (const file of files) {
			const content = await Bun.file(file).text();
			for (const secret of [f.controlUrl, f.viewUrl, f.roomKey, f.writeToken]) expect(content).not.toContain(secret);
		}
	});

	it("sorts hosts by startedAt, pid, then instanceId regardless of publication order", async () => {
		const dir = await tempDir();
		for (const [instanceId, startedAt, pid] of [
			["high-pid", 1000, 50],
			["tie-bravo", 1000, 30],
			["early-host", 900, 99],
			["tie-alpha", 1000, 30],
		] as const) {
			await publish(dir, makeFixture({ instanceId, startedAt, pid }));
		}
		expect((await listCollabHosts({ dir })).map(h => h.instanceId)).toEqual([
			"early-host",
			"tie-alpha",
			"tie-bravo",
			"high-pid",
		]);
	});

	it("lists healthy hosts, prunes malformed or dead entries, and preserves live incompatible or timed-out entries", async () => {
		const dir = await tempDir();
		await publish(dir, makeFixture({ sessionId: "healthy" }));
		await Bun.write(path.join(dir, "garbage.json"), "{not json");
		await writeMetadata(dir, "version-mismatch.json", {
			version: 99,
			pid: freshDeadPid(),
			endpoint: auxEndpoint(dir, "v"),
		});
		await writeMetadata(dir, "live-version-mismatch.json", {
			version: 99,
			pid: process.pid,
			endpoint: auxEndpoint(dir, "lv"),
		});
		await writeMetadata(dir, "stale.json", { pid: freshDeadPid(), endpoint: auxEndpoint(dir, "stale") });
		// A live PID whose endpoint is gone: endpoint death is authoritative over a reused PID.
		await writeMetadata(dir, "reused-pid.json", { pid: process.pid, endpoint: auxEndpoint(dir, "reused") });

		const endpoint = auxEndpoint(dir, "unresponsive");
		const connections = new Set<IpcConnection>();
		const server = await IpcServer.listen(endpoint, { framing: "lines" }, connection => {
			connections.add(connection);
			// Accept and read requests, but never answer.
			connection.start(
				() => {},
				() => connections.delete(connection),
			);
		});
		openServers.push({ server, connections });
		await writeMetadata(dir, "unresponsive.json", { pid: process.pid, endpoint });

		expect((await listCollabHosts({ dir, timeoutMs: 250 })).map(h => h.sessionId)).toEqual(["healthy"]);
		const remaining = await fs.readdir(dir);
		for (const pruned of ["garbage.json", "version-mismatch.json", "stale.json", "reused-pid.json"]) {
			expect(remaining).not.toContain(pruned);
		}
		expect(remaining).toContain("live-version-mismatch.json");
		expect(remaining).toContain("unresponsive.json");
	});

	it("skips a transient connection error without pruning a host that becomes reachable again", async () => {
		const dir = await tempDir();
		const f = makeFixture();
		await publish(dir, f);
		const connect = spyOn(IpcConnection, "connect").mockRejectedValue(
			Object.assign(new Error("file limit"), { code: "EMFILE" }),
		);
		try {
			expect(await listCollabHosts({ dir })).toEqual([]);
		} finally {
			connect.mockRestore();
		}
		expect(await resolveCollabHostLink(f.snapshot.instanceId, "control", { dir })).toMatchObject({
			url: f.controlUrl,
		});
	});

	it("cannot duplicate a genuine host using a forged token and does not prune its live endpoint", async () => {
		const dir = await tempDir();
		const f = makeFixture({ sessionId: "genuine" });
		const pub = await publish(dir, f);
		await writeMetadata(dir, "forged.json", { pid: process.pid, endpoint: pub.endpoint });

		expect((await listCollabHosts({ dir })).map(host => host.instanceId)).toEqual([f.snapshot.instanceId]);
		expect(await Bun.file(path.join(dir, "forged.json")).exists()).toBe(true);
	});

	it("does not prune a successor room that republished under the same instance between stale-entry validation and removal", async () => {
		const dir = await tempDir();
		await writeMetadata(dir, "rotating-host.json", {
			instanceId: "rotating-host",
			pid: process.pid,
			endpoint: ipcEndpoint(dir, "rotating-host"),
		});
		// Before the stale entry's first unlink lands, the successor publishes under the same instance.
		const successor = makeFixture({ instanceId: "rotating-host", sessionId: "generation-2" });
		const realRm = nodeFs.promises.rm;
		let republished: Promise<CollabHostPublication> | undefined;
		const rm = spyOn(nodeFs.promises, "rm").mockImplementation(async (target, options) => {
			republished ??= publish(dir, successor);
			await republished;
			return realRm(target, options);
		});
		let hosts: CollabHostSnapshot[];
		try {
			hosts = await listCollabHosts({ dir });
		} finally {
			rm.mockRestore();
		}
		expect(republished).toBeDefined();
		expect(hosts).toEqual([]);
		expect(await fs.readdir(dir)).not.toContain("rotating-host.json");
		expect(await listCollabHosts({ dir })).toMatchObject([
			{ instanceId: "rotating-host", sessionId: "generation-2" },
		]);
		expect(await resolveCollabHostLink("rotating-host", "control", { dir })).toMatchObject({
			url: successor.controlUrl,
		});
	});

	it("leaves no artifacts behind when the metadata write fails, and the instance can publish again", async () => {
		const dir = await tempDir();
		const f = makeFixture();
		const realOpen = nodeFs.promises.open;
		const open = spyOn(nodeFs.promises, "open").mockImplementation(async (...args: Parameters<typeof realOpen>) => {
			const handle = await realOpen(...args);
			// The exclusive create succeeded; the write then hits a full disk.
			handle.writeFile = () =>
				Promise.reject(Object.assign(new Error("no space left on device"), { code: "ENOSPC" }));
			return handle;
		});
		try {
			await expect(publish(dir, f)).rejects.toMatchObject({ code: "ENOSPC" });
		} finally {
			open.mockRestore();
		}
		expect(await fs.readdir(dir)).toEqual([]);
		await publish(dir, f);
		expect(await listCollabHosts({ dir })).toMatchObject([{ instanceId: f.snapshot.instanceId }]);
	});

	it("removes metadata and socket and disappears from listings after close", async () => {
		const dir = await tempDir();
		const pub = await publish(dir, makeFixture());
		expect(await listCollabHosts({ dir })).toHaveLength(1);
		await pub.close();
		expect(await listCollabHosts({ dir })).toEqual([]);
		expect((await fs.readdir(dir)).filter(n => n.endsWith(".json"))).toEqual([]);
		if (process.platform !== "win32") await expect(fs.stat(pub.endpoint)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it.skipIf(process.platform === "win32")(
		"creates an owner-only directory, metadata file, and socket, tightening a pre-existing 0755 directory",
		async () => {
			for (const dir of [path.join(await tempDir(), "r"), await tempDir()]) {
				await fs.mkdir(dir, { recursive: true });
				await fs.chmod(dir, 0o755);
				const pub = await publish(dir, makeFixture());
				const [metaName] = (await fs.readdir(dir)).filter(n => n.endsWith(".json"));
				expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
				expect((await fs.stat(path.join(dir, metaName!))).mode & 0o777).toBe(0o600);
				expect((await fs.stat(pub.endpoint)).mode & 0o777).toBe(0o600);
			}
		},
	);

	it("refuses a symlinked registry directory instead of listing or pruning through it", async () => {
		// Listing prunes malformed `*.json`: a planted symlink must not turn that into deletion elsewhere.
		const target = await tempDir();
		const bystander = path.join(target, "important.json");
		await Bun.write(bystander, "{not registry metadata");
		const link = path.join(await tempDir(), "collab-hosts");
		await fs.symlink(target, link, process.platform === "win32" ? "junction" : "dir");
		const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
		try {
			// Exercise the Windows branch on Unix CI too; native Windows uses a junction.
			for (const platform of new Set([process.platform, "win32"])) {
				Object.defineProperty(process, "platform", { configurable: true, value: platform });
				await expect(listCollabHosts({ dir: link })).rejects.toThrow();
				expect(await Bun.file(bystander).text()).toBe("{not registry metadata");
				await expect(publishCollabHost(sourceFor(makeFixture()), { dir: link })).rejects.toThrow(/symlink/);
				expect(await fs.readdir(target)).toEqual(["important.json"]);
			}
		} finally {
			Object.defineProperty(process, "platform", descriptor);
		}
	});

	it.skipIf(process.platform === "win32")(
		"publishes, lists, and links a host whose canonical socket path overflows sun_path",
		async () => {
			// The endpoint relocates natively; listers find it through the metadata's recorded endpoint.
			const dir = path.join(await tempDir(), "n".repeat(60), "m".repeat(60), "collab-hosts");
			await fs.mkdir(dir, { recursive: true, mode: 0o700 });
			const f = makeFixture({ instanceId: "deep-config-root" });
			const pub = await publish(dir, f);

			const [metaName] = (await fs.readdir(dir)).filter(n => n.endsWith(".json"));
			expect(pub.endpoint).toBe(ipcEndpoint(dir, path.basename(metaName!, ".json")));
			expect(pub.endpoint.startsWith(dir + path.sep)).toBe(false);
			expect((await fs.stat(pub.endpoint)).mode & 0o777).toBe(0o600);
			expect(await resolveCollabHostLink("deep-config-root", "control", { dir })).toMatchObject({
				url: f.controlUrl,
			});

			await pub.close();
			await expect(fs.stat(pub.endpoint)).rejects.toMatchObject({ code: "ENOENT" });
			await expect(fs.stat(`${pub.endpoint}.bind.lock`)).rejects.toMatchObject({ code: "ENOENT" });
			expect(await listCollabHosts({ dir })).toEqual([]);
		},
	);

	describe("idle entries", () => {
		function makeIdle(over: Partial<CollabIdleSnapshot> = {}): CollabIdleSnapshot {
			return {
				instanceId: crypto.randomBytes(8).toString("hex"),
				pid: process.pid,
				sessionId: "idle-session",
				sessionName: null,
				cwd: "/tmp/idle-cwd",
				model: null,
				startedAt: 1_700_000_000_000,
				busy: false,
				...over,
			};
		}

		async function publishIdle(
			dir: string,
			snapshot: CollabIdleSnapshot,
			source: Partial<CollabIdleRegistrySource> = {},
		): Promise<CollabHostPublication> {
			const pub = await publishCollabIdle(
				{
					snapshot: () => snapshot,
					start: async access => ({ generation: 1, access, url: `https://collab.example/${access}/started` }),
					...source,
				},
				{ dir, instanceId: snapshot.instanceId },
			);
			openPublications.push(pub);
			return pub;
		}

		it("lists an idle process under `idle`, never as a host, and tags its metadata with a version old listers skip", async () => {
			const dir = await tempDir();
			const host = makeFixture();
			await publish(dir, host);
			const idle = makeIdle({ sessionId: "not-shared", sessionName: "Quiet", model: { provider: "p", id: "m" } });
			await publishIdle(dir, idle);

			expect((await listCollabHosts({ dir })).map(h => h.instanceId)).toEqual([host.snapshot.instanceId]);
			expect(await listCollabSessions({ dir })).toEqual({ hosts: [host.snapshot], idle: [idle] });

			// An omp that only knows version 1 never connects to, lists, or prunes a
			// live entry whose version it does not recognise.
			const metas = await Promise.all(
				(await fs.readdir(dir))
					.filter(name => name.endsWith(".json"))
					.map(name => Bun.file(path.join(dir, name)).json() as Promise<Record<string, unknown>>),
			);
			const idleMeta = metas.find(meta => meta.instanceId === idle.instanceId);
			expect(idleMeta).toMatchObject({ version: COLLAB_IDLE_REGISTRY_VERSION, kind: "idle", pid: process.pid });
			expect(COLLAB_IDLE_REGISTRY_VERSION).not.toBe(COLLAB_REGISTRY_VERSION);
			expect(metas.find(meta => meta.instanceId === host.snapshot.instanceId)?.version).toBe(
				COLLAB_REGISTRY_VERSION,
			);
		});

		it("starts hosting through the idle endpoint for the requested access and returns that link", async () => {
			const dir = await tempDir();
			const idle = makeIdle();
			const requested: string[] = [];
			await publishIdle(dir, idle, {
				start: async access => {
					requested.push(access);
					return { generation: 4, access, url: `https://collab.example/${access}/room` };
				},
			});

			expect(await startCollabSession(String(process.pid), "control", { dir })).toEqual({
				instanceId: idle.instanceId,
				generation: 4,
				access: "control",
				url: "https://collab.example/control/room",
			});
			expect(await startCollabSession(idle.instanceId, "view", { dir })).toMatchObject({
				access: "view",
				url: "https://collab.example/view/room",
			});
			expect(requested).toEqual(["control", "view"]);
		});

		it("hands out the existing link of a process that is already hosting instead of starting it again", async () => {
			const dir = await tempDir();
			const f = makeFixture();
			await publish(dir, f);
			const start = spyOn(
				{ start: async () => ({ generation: 1, access: "control" as const, url: "unused" }) },
				"start",
			);
			await publishIdle(dir, makeIdle({ instanceId: f.snapshot.instanceId }), { start });

			expect(await startCollabSession(f.snapshot.instanceId, "view", { dir })).toMatchObject({ url: f.viewUrl });
			expect(start).not.toHaveBeenCalled();
			// A view-only room refuses a control request exactly as `link` does.
			const viewOnly = makeFixture({ access: "view" });
			await publish(dir, viewOnly);
			await expect(startCollabSession(viewOnly.snapshot.instanceId, "control", { dir })).rejects.toMatchObject({
				code: "access_unavailable",
			});
		});

		it("lists a process once it hosts only as a host, and again as idle when its idle source says it can start", async () => {
			const dir = await tempDir();
			const idle = makeIdle();
			let startable = false;
			await publishIdle(dir, idle, {
				snapshot: () => {
					if (!startable) throw new Error("already hosting");
					return idle;
				},
			});
			const host = makeFixture({ instanceId: idle.instanceId });
			const hosting = await publish(dir, host);

			expect(await listCollabSessions({ dir })).toEqual({ hosts: [host.snapshot], idle: [] });
			await hosting.close();
			startable = true;
			expect(await listCollabSessions({ dir })).toEqual({ hosts: [], idle: [idle] });
		});

		it("reports the reason an idle process cannot start without leaking a link", async () => {
			const dir = await tempDir();
			const idle = makeIdle();
			await publishIdle(dir, idle, {
				start: () => Promise.reject(new CollabLinkError("not_startable", `joined as guest\n${"x".repeat(2000)}`)),
			});

			const error = await startCollabSession(idle.instanceId, "control", { dir }).catch((e: unknown) => e);
			if (!(error instanceof CollabLinkError)) throw new Error("expected a start failure");
			expect(error.code).toBe("not_startable");
			// Single line, bounded on the wire.
			expect(error.message).toStartWith(`session ${idle.instanceId} cannot start hosting: joined as guest xxx`);
			expect(error.message.length).toBeLessThan(500);
			expect(error.message).not.toContain("\n");
		});

		it("never runs a start request that lacks the bearer token or speaks another protocol version", async () => {
			const dir = await tempDir();
			const idle = makeIdle();
			const start = spyOn(
				{ start: async () => ({ generation: 1, access: "control" as const, url: "unused" }) },
				"start",
			);
			const pub = await publishIdle(dir, idle, { start });

			const forged = await rawRequest(dir, pub, {
				v: COLLAB_IDLE_REGISTRY_VERSION,
				token: "not-the-real-token",
				op: "start",
				access: "control",
			});
			expect(forged).toEqual({ ok: false, v: COLLAB_IDLE_REGISTRY_VERSION, error: "authentication_failed" });
			const hostVersion = await rawRequest(dir, pub, { v: COLLAB_REGISTRY_VERSION, op: "start", access: "control" });
			expect(hostVersion).toEqual({ ok: false, v: COLLAB_IDLE_REGISTRY_VERSION, error: "unsupported_protocol" });
			// An idle endpoint never hands out host capabilities.
			const link = await rawRequest(dir, pub, {
				v: COLLAB_IDLE_REGISTRY_VERSION,
				op: "link",
				access: "control",
				generation: 1,
			});
			expect(link).toEqual({ ok: false, v: COLLAB_IDLE_REGISTRY_VERSION, error: "invalid_operation" });
			const badAccess = await rawRequest(dir, pub, {
				v: COLLAB_IDLE_REGISTRY_VERSION,
				op: "start",
				access: "admin",
			});
			expect(badAccess).toEqual({ ok: false, v: COLLAB_IDLE_REGISTRY_VERSION, error: "invalid_access" });
			expect(start).not.toHaveBeenCalled();
		});

		it("prunes a stale idle entry, keeps a live one that cannot be started right now, and never writes a link to disk", async () => {
			const dir = await tempDir();
			await writeMetadata(dir, "stale-idle.json", {
				version: COLLAB_IDLE_REGISTRY_VERSION,
				kind: "idle",
				pid: freshDeadPid(),
				endpoint: auxEndpoint(dir, "stale-idle"),
				createdAt: Date.now(),
				token: crypto.randomBytes(16).toString("hex"),
			});
			const busy = makeIdle({ sessionId: "guest-session" });
			await publishIdle(dir, busy, {
				snapshot: () => {
					throw new Error("collab guest owns the session");
				},
			});
			const idle = makeIdle({ sessionId: "startable" });
			await publishIdle(dir, idle);
			await startCollabSession(idle.instanceId, "control", { dir });

			expect((await listCollabSessions({ dir })).idle).toEqual([idle]);
			const names = await fs.readdir(dir);
			expect(names).not.toContain("stale-idle.json");
			expect(names.filter(name => name.endsWith(".json"))).toHaveLength(2);
			for (const file of await collectRegularFiles(dir)) {
				expect(await Bun.file(file).text()).not.toContain("https://collab.example");
			}
		});

		it("prunes a dead idle entry from a host-only listing but leaves a live one untouched", async () => {
			const dir = await tempDir();
			await writeMetadata(dir, "dead-idle.json", {
				version: COLLAB_IDLE_REGISTRY_VERSION,
				kind: "idle",
				pid: freshDeadPid(),
				endpoint: auxEndpoint(dir, "dead-idle"),
				createdAt: Date.now(),
				token: crypto.randomBytes(16).toString("hex"),
			});
			const live = makeIdle();
			await publishIdle(dir, live);

			expect(await listCollabHosts({ dir })).toEqual([]);
			const names = await fs.readdir(dir);
			expect(names).not.toContain("dead-idle.json");
			expect(names.filter(name => name.endsWith(".json"))).toHaveLength(1);
			expect((await listCollabSessions({ dir })).idle).toEqual([live]);
		});

		it.skipIf(process.platform === "win32")("creates the idle metadata file and socket owner-only", async () => {
			const dir = path.join(await tempDir(), "r");
			const pub = await publishIdle(dir, makeIdle());

			const [metaName] = (await fs.readdir(dir)).filter(n => n.endsWith(".json"));
			expect((await fs.stat(path.join(dir, metaName ?? ""))).mode & 0o777).toBe(0o600);
			expect((await fs.stat(pub.endpoint)).mode & 0o777).toBe(0o600);
			expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
		});
	});
});
