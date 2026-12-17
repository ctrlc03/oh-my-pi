/**
 * Guest-side session replica for the collab web client.
 *
 * Owns the relay socket, applies host frames in strict arrival order, and
 * exposes an immutable {@link GuestSnapshot} through a
 * `useSyncExternalStore`-compatible subscribe/getSnapshot pair. The snapshot
 * object (and every replaced collection inside it) gets a new reference per
 * commit, so React change detection is reference equality all the way.
 *
 * High-rate frames (streaming `message_update`, `tool_execution_update`,
 * subagent progress) are applied immediately but published at most once per
 * animation frame; every other frame publishes synchronously, flushing any
 * pending state with it, so the published end state is unchanged.
 */

import type {
	AgentRef,
	AgentSnapshot,
	AssistantMessage,
	CollabCommand,
	CollabFeature,
	CollabUiRequest,
	ContextItemRow,
	SessionReceipts,
	TurnDiffFile,
	InspectRow,
	RequestPreview,
	CollabUiResponseValue,
	CompactionEntry,
	HostFrame,
	ImageContent,
	PromptMention,
	RewindFilesPlan,
	SessionCommand,
	SessionEntry,
	SessionHeader,
	SessionState,
	SubagentLifecyclePayload,
	SubagentProgressPayload,
	WireModel,
	WireProfile,
	WireLimitWindow,
} from "@oh-my-pi/pi-wire";
import { takeAutoRejoin } from "@oh-my-pi/pi-wire";
import {
	IDLE_COMPACTION_MARKER_MESSAGE_TYPE,
	type IdleCompactionMarkerInfo,
	isIdleCompactionMarkerInfo,
} from "../../../coding-agent/src/session/compaction/labels";
import { CAN_INFLATE, importRoomKey } from "./codec";
import { compactionNotice } from "./compaction";
import { recordEvent } from "./diag-log";
import { COLLAB_PROTO, encodeBase64Url, parseCollabLink } from "./link";
import { recordQuietHost } from "./prefetch-hosts";
import { type CachedReplica, type ReplicaStore, replicaStore } from "./replica-cache";
import { loadPromptQueue, type QueuedPrompt, savePromptQueue } from "./rooms";
import { CollabSocket } from "./socket";

export type ConnectionPhase = "connecting" | "waiting" | "live" | "reconnecting" | "ended";

/** A model (and optionally a thinking level) one prompt runs on, instead of the session's. */
/** Optional extras of a prompt beyond its text, images, delivery and model. */
export interface PromptExtras {
	/** References in the text the host expands into context (host feature `mentions`). */
	mentions?: readonly PromptMention[];
}

export interface PromptModelChoice {
	/** `provider/id`, one of `GuestSnapshot.models`. */
	model: string;
	/** One of that model's `thinkingLevels`; absent keeps the session's level. */
	thinking?: string;
}

export interface ActiveTool {
	toolCallId: string;
	toolName: string;
	args: unknown;
	intent?: string;
	partialResult?: unknown;
	startedAt: number;
}

/** What restoring the files before one prompt would change; `files` is null when the host recorded no snapshot for it. */
export interface RewindPreview {
	entryId: string;
	files: RewindFilesPlan | null;
}

/** A file restore the host performed (`restore`, with a rewind) or undid (`redo`). */
export interface FileRestoreInfo {
	kind: "restore" | "redo";
	plan: RewindFilesPlan;
	/** Files left alone because a path the snapshot does not cover was in the way. */
	skipped: number;
	/** Whether `redo-files` can still undo it. */
	canRedo: boolean;
}

/** What the host's last `undo` or `redo` did; every reply is a new object, so a consumer acts on each exactly once. */
export interface TurnUndoInfo {
	kind: "undo" | "redo";
	/** `undo`: the prompt that was undone, to put back in the message box. */
	text?: string;
	images?: readonly ImageContent[];
	/** `redo`: the draft the matching undo handed out, to drop if the message box still holds it. */
	staleText?: string;
	/** The file restore that ran; absent when the files already matched or the host does not snapshot. */
	files?: RewindFilesPlan;
	skipped?: number;
	/** The host snapshots files but recorded none before that prompt, so only the conversation moved. */
	filesUnavailable?: true;
}

/** The host's latest subscription limit windows (`usage-limits` frame). */
export interface UsageLimitsInfo {
	windows: readonly WireLimitWindow[];
	/** When the host read them (epoch ms, the host's clock). */
	fetchedAt: number;
}

/** The host's latest ranking of what fills the context (`context-items` frame). */
export interface ContextItemsInfo {
	items: readonly ContextItemRow[];
	usedTokens: number;
	/** 0 when the host has no model selected. */
	contextWindow: number;
	/** Present on the reply to a prune: the session entries it elided and the tokens it freed. */
	pruned?: { entries: number; tokensFreed: number };
}

/** The host's latest answer to a `turn-diff` / `session-diff` request. */
export interface TurnDiffInfo {
	scope: "turn" | "session";
	/** The prompt it was asked about; null for the session scope. */
	entryId: string | null;
	/** Changed files, or null when the host could not tell (see `reason`). */
	files: readonly TurnDiffFile[] | null;
	/** Turns the diff covers. */
	spansTurns: number;
	/** Changed files the host did not list. */
	omitted: number;
	reason: string | null;
}

/** The host's latest per-request timeline (`inspect` frame). */
export interface InspectInfo {
	/** Oldest first; the newest requests when the host cut the list. */
	rows: readonly InspectRow[];
	/** Requests on the active path, which may exceed `rows.length`. */
	total: number;
	/** Local epoch ms the frame arrived. */
	receivedAt: number;
}

/** The host's latest provider-request preview (`request-preview` frame). */
export interface RequestPreviewInfo {
	preview: RequestPreview;
	/** Local epoch ms the frame arrived; every reply is a new object. */
	receivedAt: number;
}

export interface Notice {
	id: number;
	level: "info" | "warning" | "error";
	message: string;
	at: number;
	/** Lets progress indicators track a pass independently of its displayed method or outcome. */
	compaction?: "running" | "ended";
}

export interface GuestSnapshot {
	phase: ConnectionPhase;
	endedReason: string | null;
	header: SessionHeader | null;
	entries: readonly SessionEntry[];
	state: SessionState | null;
	agents: readonly AgentSnapshot[];
	/** Keyed by `payload.progress.id`. */
	progress: ReadonlyMap<string, SubagentProgressPayload>;
	/** Keyed by `payload.id`. */
	lifecycle: ReadonlyMap<string, SubagentLifecyclePayload>;
	/** Streaming assistant ghost; held until the matching entry lands. */
	stream: AssistantMessage | null;
	streamDone: boolean;
	activeTools: ReadonlyMap<string, ActiveTool>;
	/** agent_start..agent_end, reconciled by state.isStreaming. */
	working: boolean;
	/** True when this guest joined through a read-only (view) link. */
	readOnly: boolean;
	/** Pending host-side UI request (`ask` select/editor) this guest can answer. */
	uiRequest: CollabUiRequest | null;
	/** Capped at 50, newest last. */
	notices: readonly Notice[];
	/** Snapshot download progress between `welcome` and its final chunk, else null. */
	loading: { received: number; total: number } | null;
	/** Host-session entries before the first one this guest holds, not loaded yet; null when the replica holds the whole session. */
	earlier: number | null;
	/** A `loadEarlier` is in flight. */
	loadingEarlier: boolean;
	/** Prompts typed while not live, oldest first; sent in order once the session is live. */
	queued: readonly QueuedPrompt[];
	/** Models the host lets this writer switch to; null when the host predates `session-cmd`. */
	models: readonly WireModel[] | null;
	/** Profiles the host lets this writer switch to; null for view-only guests and hosts that predate `profiles`. The active one is `state.profile`. */
	profiles: readonly WireProfile[] | null;
	/** The vendor agent behind the session (Claude Code, Codex, …); null for an omp session and hosts that predate the field. */
	agent: AgentRef | null;
	/** Optional host capabilities from the latest welcome; `{}` until welcomed and on hosts that predate the field. */
	features: Readonly<Partial<Record<CollabFeature, true>>>;
	/** Slash commands the host lets this writer run (`/name args` as a prompt); `[]` for read-only links and hosts that predate `commands`. */
	commands: readonly CollabCommand[];
	/** Texts of the host's queued follow-ups, oldest first. */
	followUps: readonly string[];
	/** Stable ids of `followUps`, same order; empty on hosts without `queue-edit`. */
	followUpIds: readonly string[];
	/** Latest answer to a `rewind-preview` request; null until one arrives and after a reconnect. */
	rewindPreview: RewindPreview | null;
	/** The file restore the host last reported, while it can still be undone or just happened; cleared when a turn starts. */
	fileRestore: FileRestoreInfo | null;
	/** The host's reply to the last `undo` or `redo` this guest ran; null until one arrives and after a reconnect. */
	turnUndo: TurnUndoInfo | null;
	/** Latest ranking of what fills the context, from a `context-items` request; null until one arrives and after a reconnect. */
	contextItems: ContextItemsInfo | null;
	/** Latest answer to a `turn-diff` or `session-diff` request; null until one arrives and after a reconnect. */
	turnDiff: TurnDiffInfo | null;
	/** Latest answer to a `receipts` request; null until one arrives and after a reconnect. */
	receipts: SessionReceipts | null;
	/** Latest subscription limit windows, pushed by hosts with `usage-limits`; null until one arrives and after a reconnect. */
	usageLimits: UsageLimitsInfo | null;
	/** Latest per-request timeline, from an `inspect` request; null until one arrives and after a reconnect. */
	inspect: InspectInfo | null;
	/** Latest provider-request preview, from a `preview-request`; null until one arrives and after a reconnect. */
	requestPreview: RequestPreviewInfo | null;
}

const MAX_NOTICES = 50;
const NO_FEATURES: Readonly<Partial<Record<CollabFeature, true>>> = Object.freeze({});
const NO_FOLLOW_UPS: readonly string[] = Object.freeze([]);
const NO_COMMANDS: readonly CollabCommand[] = Object.freeze([]);
const TRANSCRIPT_TIMEOUT_MS = 10_000;
/** One `fetch-history` page must come back within this window. */
const HISTORY_TIMEOUT_MS = 20_000;
/** Entries one `loadEarlier` brings in (whole pages, so it may overshoot). */
const EARLIER_STEP_ENTRIES = 300;
/** A connection the host has not welcomed within this window is dropped and retried. */
const WELCOME_TIMEOUT_MS = 30_000;
/** Each snapshot chunk must arrive within this window, or the connection is dropped and retried. */
const SNAPSHOT_PROGRESS_TIMEOUT_MS = 30_000;
/** Commit delay when `requestAnimationFrame` is unavailable (tests, non-DOM hosts). */
const FRAME_FALLBACK_MS = 16;
/** Entry changes are written to the device's transcript store at most this often. */
const PERSIST_DELAY_MS = 1000;

/** Runs `callback` on the next animation frame; returns its cancel function. */
function scheduleFrame(callback: () => void): () => void {
	if (typeof requestAnimationFrame === "function") {
		const id = requestAnimationFrame(callback);
		return () => cancelAnimationFrame(id);
	}
	const timer = setTimeout(callback, FRAME_FALLBACK_MS);
	return () => clearTimeout(timer);
}

/** High-rate frames whose publish is deferred to the next animation frame. */
function isCoalescable(frame: HostFrame): boolean {
	if (frame.t === "event")
		return frame.event.type === "message_update" || frame.event.type === "tool_execution_update";
	return frame.t === "bus" && frame.channel === "task:subagent:progress";
}

/**
 * One fetch-transcript round trip.
 * - `rows`: decoded JSONL from `fromByte`; `newSize` is the next offset base.
 * - `error`: terminal read failure reported by the host (unchanged cursor);
 *   callers must surface it and stop polling instead of hot retrying.
 * Transient failures (timeout, session end) resolve `null` and are retryable.
 */
export type TranscriptResult = { kind: "rows"; text: string; newSize: number } | { kind: "error"; message: string };

interface PendingTranscript {
	resolve: (result: TranscriptResult | null) => void;
	timer: Timer;
}

interface PendingHistory {
	resolve: (reply: Extract<HostFrame, { t: "history" }> | null) => void;
	timer: Timer;
}

/** A frame buffered behind an in-flight snapshot, replayed in arrival order once it completes. */
type LiveOp = { entry: SessionEntry } | { keep: string | null; entries: SessionEntry[] };

/** The replica cut back to `keep` (null = nothing) with `added` appended; null when `keep` is not in it. */
function branchEntries(
	entries: readonly SessionEntry[],
	keep: string | null,
	added: readonly SessionEntry[],
): SessionEntry[] | null {
	const at = keep === null ? -1 : entries.findLastIndex(entry => entry.id === keep);
	if (keep !== null && at < 0) return null;
	return entries.slice(0, at + 1).concat(added);
}

function featureMap(features: readonly CollabFeature[] | undefined): Readonly<Partial<Record<CollabFeature, true>>> {
	if (features === undefined || features.length === 0) return NO_FEATURES;
	const map: Partial<Record<CollabFeature, true>> = {};
	for (const feature of features) map[feature] = true;
	return map;
}

export class GuestClient {
	readonly #socket: CollabSocket;
	readonly #name: string;
	/** base64url write token from a full link; absent when joined via a view link. */
	readonly #writeToken: string | undefined;
	/** A background client that only warms the device transcript store; see the constructor's `prefetch` option. */
	readonly #prefetch: boolean;
	readonly #listeners = new Set<() => void>();
	readonly #pendingTranscripts = new Map<number, PendingTranscript>();
	readonly #pendingHistory = new Map<number, PendingHistory>();
	/**
	 * Entries of the host session before the replica's first that were never loaded (the host
	 * sent only the newest turns); null when the replica holds the whole session. Saved with the
	 * replica, so a reopened one still knows what it lacks.
	 */
	#earlier: number | null = null;
	/** The in-flight `loadEarlier`, shared by callers that ask meanwhile. */
	#loadingEarlier: Promise<number> | null = null;
	#reqSeq = 0;
	#noticeSeq = 0;
	#everConnected = false;
	#welcomed = false;
	#autoRejoins: number[] = [];
	#welcomeTimer: Timer | null = null;
	#snapshotProgressTimer: Timer | null = null;

	#phase: ConnectionPhase = "connecting";
	#endedReason: string | null = null;
	#header: SessionHeader | null = null;
	#entries: SessionEntry[] = [];
	/** Session id of the replica in `#entries`; null while it is empty. A `resume` offer names it, not the latest welcome's header. */
	#replicaSessionId: string | null = null;
	/** `resume.entryId` the current connection's hello offered; null when it offered none. */
	#resumeEntryId: string | null = null;
	/**
	 * The current connection has received its welcome. Live `entry` frames the
	 * relay fans out before it are already inside the snapshot (the host
	 * serializes it when it handles our hello), so they are ignored rather
	 * than duplicated.
	 */
	#connWelcomed = false;
	/** `welcome` and `snapshot-chunk` frames received on the current relay connection; see {@link #ackSnapshotFrame}. */
	#snapshotFrames = 0;
	/**
	 * Snapshot in flight since `welcome`: chunk entries, plus live `entry`
	 * frames that arrived meanwhile (published after the snapshot, at the tail).
	 * A `resumed` snapshot holds only the entries after the replica's tail, which
	 * stays in `#entries` until completion appends them.
	 */
	#pendingSnapshot: {
		entries: SessionEntry[];
		live: LiveOp[];
		total: number;
		resumed: boolean;
		sessionId: string;
		/** What `#earlier` becomes when a full (not resumed) snapshot completes. */
		earlier: number | null;
	} | null = null;
	#state: SessionState | null = null;
	#agents: readonly AgentSnapshot[] = [];
	#progress: ReadonlyMap<string, SubagentProgressPayload> = new Map();
	#lifecycle: ReadonlyMap<string, SubagentLifecyclePayload> = new Map();
	/**
	 * Bus-map keys absent from the latest `agents` frame. Progress can arrive
	 * before its agent is listed, so such keys survive one `agents` frame and
	 * are pruned only if the next one still omits them.
	 */
	#unlistedBusIds = new Set<string>();
	#stream: AssistantMessage | null = null;
	#streamDone = false;
	#activeTools: ReadonlyMap<string, ActiveTool> = new Map();
	#working = false;
	#readOnly = false;
	#models: readonly WireModel[] | null = null;
	#profiles: readonly WireProfile[] | null = null;
	#agent: AgentRef | null = null;
	#features: Readonly<Partial<Record<CollabFeature, true>>> = NO_FEATURES;
	#commands: readonly CollabCommand[] = NO_COMMANDS;
	#rewindPreview: RewindPreview | null = null;
	#fileRestore: FileRestoreInfo | null = null;
	#turnUndo: TurnUndoInfo | null = null;
	#contextItems: ContextItemsInfo | null = null;
	#turnDiff: TurnDiffInfo | null = null;
	#receipts: SessionReceipts | null = null;
	#usageLimits: UsageLimitsInfo | null = null;
	#inspect: InspectInfo | null = null;
	#requestPreview: RequestPreviewInfo | null = null;
	/** Room the offline prompt queue is persisted under. */
	readonly #roomId: string;
	#queue: QueuedPrompt[] = [];
	#queueSeq = 0;
	#uiRequest: CollabUiRequest | null = null;
	#uiRequestQueue: CollabUiRequest[] = [];
	#notices: readonly Notice[] = [];
	/** Undefined between passes; null until a live entry identifies what this pass actually committed. */
	#compactionRecord: CompactionEntry | IdleCompactionMarkerInfo | null | undefined;
	#snapshot: GuestSnapshot;
	/**
	 * Published entries array, cached across commits: rebuilt only when
	 * `#entries` is mutated (welcome/snapshot-chunk/entry frames). Every
	 * other frame (streaming message_update, state, bus, agents) reuses the
	 * same reference, so entry-identity consumers (Transcript memo,
	 * useSyncExternalStore) skip their O(n) scans per token.
	 */
	#publishedEntries: readonly SessionEntry[] = [];
	/** Cancels the scheduled deferred commit; null when none is pending. */
	#cancelFrameCommit: (() => void) | null = null;
	/** Device transcript store; null where IndexedDB is unavailable. */
	readonly #store: ReplicaStore | null;
	/** Resolves once the saved transcript (if any) seeded the replica; null until `connect`. */
	#seeded: Promise<void> | null = null;
	#closed = false;
	/** Bumped whenever the replica is replaced rather than appended to. */
	#replicaGen = 0;
	/** Generation and length of the replica last handed to the store. */
	#savedGen = 0;
	#savedCount = 0;
	#persistTimer: Timer | null = null;

	/**
	 * `prefetch` makes a background client that only warms the device transcript store (see
	 * `use-prefetch-sessions.ts`): it joins without the link's write token, so the host treats it as a
	 * view-only guest, and it never loads the room's offline prompt queue, so nothing it receives
	 * can send a prompt or flush queued ones. Its hello says `prefetch`, which hosts that advertise
	 * `quiet-prefetch` keep out of their join and leave notices; the caller joins only such hosts.
	 * @throws Error when the link does not parse.
	 */
	constructor(
		link: string,
		displayName: string,
		store: ReplicaStore | null = replicaStore(),
		options: { prefetch?: boolean } = {},
	) {
		const parsed = parseCollabLink(link);
		if ("error" in parsed) throw new Error(parsed.error);
		this.#name = displayName;
		this.#prefetch = options.prefetch === true;
		this.#writeToken = parsed.writeToken && !this.#prefetch ? encodeBase64Url(parsed.writeToken) : undefined;
		this.#roomId = parsed.roomId;
		this.#store = store;
		// A view link never queues: the host would drop every prompt.
		if (this.#writeToken !== undefined) this.#queue = loadPromptQueue(parsed.roomId);
		this.#socket = new CollabSocket({
			wsUrl: parsed.wsUrl,
			localWsUrl: parsed.localWsUrl,
			lanWsUrls: parsed.lanWsUrls,
			role: "guest",
			key: importRoomKey(parsed.key),
		});
		this.#socket.onOpen = () => this.#handleOpen();
		this.#socket.onFrame = frame => this.#applyFrameSafe(frame);
		this.#socket.onClose = (reason, willReconnect) => this.#handleClose(reason, willReconnect);
		this.#snapshot = this.#buildSnapshot();
	}

	connect(): void {
		if (this.#phase === "ended") {
			this.#phase = "connecting";
			this.#endedReason = null;
			this.#commit();
		}
		if (this.#store === null) {
			this.#socket.connect();
			return;
		}
		// The first hello offers a delta resume from the saved transcript, so it waits for the read.
		this.#seeded ??= this.#store.load(this.#roomId).then(cached => this.#seed(cached));
		void this.#seeded.then(() => {
			if (!this.#closed) this.#socket.connect();
		});
	}

	close(): void {
		this.#closed = true;
		this.#clearWelcomeTimer();
		this.#clearSnapshotProgressTimer();
		this.persist();
		this.#socket.close();
	}

	/** Write pending transcript changes to the device now (the app is going to the background). */
	persist(): void {
		if (this.#persistTimer !== null) {
			clearTimeout(this.#persistTimer);
			this.#persistTimer = null;
		}
		const store = this.#store;
		const header = this.#header;
		// Mid-snapshot, `#entries` is still the previous replica while `#header` is the incoming
		// session's: completion schedules the write.
		if (store === null || header === null || this.#pendingSnapshot !== null) return;
		if (this.#replicaSessionId !== header.id) return;
		const fail = (err: unknown): void => console.warn("collab: saving the transcript failed", err);
		if (this.#savedGen !== this.#replicaGen) {
			const entries = this.#entries.slice();
			this.#savedGen = this.#replicaGen;
			this.#savedCount = entries.length;
			store.replace(this.#roomId, header, entries, this.#earlier).catch(fail);
		} else if (this.#entries.length > this.#savedCount) {
			const from = this.#savedCount;
			const added = this.#entries.slice(from);
			this.#savedCount = this.#entries.length;
			store.append(this.#roomId, header, from, added, this.#earlier).catch(fail);
		}
	}

	/** Shows the saved transcript, unless the connection already delivered one. */
	#seed(cached: CachedReplica | null): void {
		if (cached === null || this.#entries.length > 0 || this.#header !== null) return;
		this.#entries = cached.entries;
		this.#earlier = cached.earlier;
		this.#publishedEntries = cached.entries.slice();
		this.#header = cached.header;
		this.#replicaSessionId = cached.header.id;
		this.#savedGen = this.#replicaGen;
		this.#savedCount = cached.entries.length;
		this.#commit();
	}

	/** Entries were added (`replaced` false) or the replica was replaced: save them shortly. */
	#replicaChanged(replaced: boolean): void {
		if (replaced) this.#replicaGen++;
		if (this.#store === null || this.#persistTimer !== null) return;
		this.#persistTimer = setTimeout(() => {
			this.#persistTimer = null;
			this.persist();
		}, PERSIST_DELAY_MS);
	}

	/** The page is hidden on a device that suspends hidden pages; see {@link CollabSocket.suspend}. */
	suspend(): void {
		this.#socket.suspend();
	}

	/** Back in the foreground or online again: reconnect now, replacing a connection the background may have killed. */
	resume(cause: "foreground" | "online" = "foreground"): void {
		this.#socket.resume(cause);
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	/** Cached stable reference; replaced per commit (at most once per animation frame for streaming frames). */
	getSnapshot(): GuestSnapshot {
		return this.#snapshot;
	}

	/**
	 * Sends a prompt, or, while the connection is not live, queues it (and
	 * persists the queue) to go out in order once the next welcome completes.
	 * `model` runs this prompt alone on another model (and thinking level); it needs a host that
	 * advertises `prompt-model`. View-link guests never queue and never send.
	 */
	sendPrompt(
		text: string,
		images?: ImageContent[],
		deliver?: "follow-up",
		model?: PromptModelChoice,
		extras: PromptExtras = {},
	): void {
		if (this.#isReadOnly()) return;
		const attached = images && images.length > 0 ? images : undefined;
		const queued: QueuedPrompt = {
			id: `${Date.now().toString(36)}-${++this.#queueSeq}`,
			text,
			images: attached,
			deliver,
			model: model?.model,
			thinking: model?.thinking,
			mentions: extras.mentions && extras.mentions.length > 0 ? [...extras.mentions] : undefined,
		};
		if (this.#phase !== "live") {
			this.#queue = [...this.#queue, queued];
			savePromptQueue(this.#roomId, this.#queue);
			this.#commit();
			return;
		}
		this.#sendQueued(queued);
		this.#commit();
	}

	/**
	 * Sends one prompt. A host without `prompt-model` would run a chosen model's prompt on the
	 * session's model and drop the choice silently, so that prompt is refused instead.
	 */
	#sendQueued(prompt: QueuedPrompt): void {
		if (prompt.model !== undefined && !Object.hasOwn(this.#features, "prompt-model")) {
			this.#pushNotice("error", "Prompt not sent: this host cannot run a prompt on another model");
			return;
		}
		this.#socket.send({
			t: "prompt",
			text: prompt.text,
			images: prompt.images,
			deliver: prompt.deliver,
			model: prompt.model,
			thinking: prompt.thinking,
			mentions: prompt.mentions,
		});
	}

	/** Replaces the text of one queued follow-up (host feature `queue-edit`), keeping its place. */
	editQueuedFollowUp(id: string, text: string, mentions?: readonly PromptMention[]): void {
		this.#socket.send({
			t: "session-cmd",
			cmd: "queue-edit",
			id,
			arg: text,
			mentions: mentions && mentions.length > 0 ? [...mentions] : undefined,
		});
	}

	/** Puts one queued follow-up at `index` among the queued follow-ups (host feature `queue-edit`). */
	moveQueuedFollowUp(id: string, index: number): void {
		this.#socket.send({ t: "session-cmd", cmd: "queue-move", id, index });
	}

	/** Moves one queued follow-up into the running turn as a steer (host feature `queue-edit`). */
	steerQueuedFollowUp(id: string): void {
		this.#socket.send({ t: "session-cmd", cmd: "queue-steer", id });
	}

	/** Drops a queued prompt before it is sent. */
	cancelQueued(id: string): void {
		this.#queue = this.#queue.filter(prompt => prompt.id !== id);
		savePromptQueue(this.#roomId, this.#queue);
		this.#commit();
	}

	/**
	 * Runs a host session control (compact / model / thinking / rewind); the host reports failures as `error`
	 * frames. `restoreFiles` (only for `rewind`, on hosts with `rewind-files`) also puts the working tree back.
	 */
	sendSessionCommand(cmd: SessionCommand, arg?: string, restoreFiles?: boolean): void {
		this.#socket.send({ t: "session-cmd", cmd, arg, restoreFiles });
	}

	sendUiResponse(reqId: number, value?: CollabUiResponseValue): void {
		this.#socket.send({ t: "ui-response", reqId, value });
		if (this.#uiRequest?.reqId === reqId) {
			this.#showNextUiRequest();
			this.#commit();
		}
	}

	sendAbort(): void {
		this.#socket.send({ t: "abort" });
	}

	/** The `.`/`c` continue shortcut: the host resumes its agent, interrupting a running turn first. */
	sendResume(): void {
		this.#socket.send({ t: "resume" });
	}

	/** Empty Enter: the host interrupts a run that has queued input and continues it with that input. */
	sendDeliverQueue(): void {
		this.#socket.send({ t: "deliver-queue" });
	}

	sendAgentCmd(cmd: "chat" | "kill" | "revive", agentId: string, text?: string): void {
		this.#socket.send({ t: "agent-cmd", cmd, agentId, text });
	}

	/**
	 * Incremental subagent-transcript read. Resolves a {@link TranscriptResult}
	 * (`rows` or terminal `error`), or `null` on transient failure (10s timeout,
	 * session end) where re-polling from the same cursor is correct.
	 */
	fetchTranscript(agentId: string, fromByte: number): Promise<TranscriptResult | null> {
		const reqId = ++this.#reqSeq;
		const { promise, resolve } = Promise.withResolvers<TranscriptResult | null>();
		const timer = setTimeout(() => {
			this.#pendingTranscripts.delete(reqId);
			resolve(null);
		}, TRANSCRIPT_TIMEOUT_MS);
		this.#pendingTranscripts.set(reqId, { resolve, timer });
		this.#socket.send({ t: "fetch-transcript", reqId, agentId, fromByte });
		return promise;
	}

	/**
	 * Pages in the entries before the first one this guest holds (host feature `history-paging`): about
	 * {@link EARLIER_STEP_ENTRIES} of them, or the whole rest with `all`. They are prepended to the replica
	 * in one step. Resolves how many arrived; 0 when nothing was loaded (nothing is missing, the host did not
	 * answer, or the session changed under the request: a stale replica rejoins for a fresh snapshot).
	 * Callers that ask while a load runs share it.
	 */
	loadEarlier(options: { all?: boolean } = {}): Promise<number> {
		if (this.#loadingEarlier !== null) return this.#loadingEarlier;
		const first = this.#entries[0];
		const omitted = this.#earlier;
		if (omitted === null || first === undefined || this.#phase !== "live" || this.#pendingSnapshot !== null) {
			return Promise.resolve(0);
		}
		if (!Object.hasOwn(this.#features, "history-paging")) return Promise.resolve(0);
		const run = this.#fetchEarlier(first.id, omitted, options.all === true).finally(() => {
			this.#loadingEarlier = null;
			this.#commit();
		});
		this.#loadingEarlier = run;
		this.#commit();
		return run;
	}

	async #fetchEarlier(firstId: string, omitted: number, all: boolean): Promise<number> {
		const pages: SessionEntry[][] = [];
		let loaded = 0;
		let remaining = omitted;
		let anchor = firstId;
		while (remaining > 0 && (all || loaded < EARLIER_STEP_ENTRIES)) {
			const reply = await this.#fetchHistory(anchor);
			if (reply === null) break;
			if (reply.error !== undefined) {
				// The entry we asked before left the host's active path: this replica is stale.
				this.#rejoinForFullSnapshot(`history request refused (${reply.error}); rejoining for a fresh snapshot`);
				return 0;
			}
			const head = reply.entries[0];
			if (head === undefined) {
				remaining = 0;
				break;
			}
			pages.unshift(reply.entries);
			loaded += reply.entries.length;
			anchor = head.id;
			remaining = reply.remaining;
		}
		if (loaded === 0) {
			if (remaining === omitted) this.#pushNotice("warning", "The host did not send earlier history; try again");
			else {
				this.#earlier = null;
				this.#replicaChanged(true);
			}
			return 0;
		}
		// A reconnect or a rewind during the request may have replaced the start of the replica.
		if (this.#entries[0]?.id !== firstId || this.#pendingSnapshot !== null || this.#phase === "ended") return 0;
		this.#entries = pages.flat().concat(this.#entries);
		this.#earlier = remaining > 0 ? remaining : null;
		this.#publishedEntries = [...this.#entries];
		this.#replicaChanged(true);
		return loaded;
	}

	/** One `fetch-history` round trip: the reply, or null on timeout or session end. */
	#fetchHistory(beforeEntryId: string): Promise<Extract<HostFrame, { t: "history" }> | null> {
		const reqId = ++this.#reqSeq;
		const { promise, resolve } = Promise.withResolvers<Extract<HostFrame, { t: "history" }> | null>();
		const timer = setTimeout(() => {
			this.#pendingHistory.delete(reqId);
			resolve(null);
		}, HISTORY_TIMEOUT_MS);
		this.#pendingHistory.set(reqId, { resolve, timer });
		this.#socket.send({ t: "fetch-history", reqId, beforeEntryId });
		return promise;
	}

	/**
	 * Test seam: apply a synthetic host frame through the real apply path. With
	 * `flush` (default), a commit deferred to the next animation frame is
	 * published now, so the snapshot reflects the frame on return.
	 */
	applyFrameForTest(frame: HostFrame, options: { flush?: boolean } = {}): void {
		this.#applyFrameSafe(frame);
		if ((options.flush ?? true) && this.#cancelFrameCommit !== null) this.#commit();
	}

	#handleOpen(): void {
		recordEvent("session", this.#everConnected ? "reconnected" : "connected");
		this.#snapshotFrames = 0;
		this.#sendHello();
		this.#phase = this.#everConnected ? "reconnecting" : "waiting";
		this.#everConnected = true;
		// Every connection must be welcomed. Before the first welcome a silent host (a relay
		// still holding a dead host socket, a laptop asleep) is retried on a fresh connection,
		// not given up on: a phone coming back from the background lands here routinely. Once
		// joined, a reopened link says hello again through the auto-rejoin budget, then keeps
		// retrying on fresh connections the same way.
		if (this.#welcomed) {
			this.#armRejoinTimer("reconnect");
		} else {
			this.#clearWelcomeTimer();
			this.#welcomeTimer = setTimeout(() => {
				this.#welcomeTimer = null;
				this.#socket.reconnect("timed out waiting for the host's welcome");
			}, WELCOME_TIMEOUT_MS);
		}
		this.#commit();
	}

	/**
	 * Say hello to the host. Capabilities are per host connection; none are assumed until it welcomes
	 * this hello. Offers a delta resume when the replica is non-empty: the host answers with only the
	 * entries after `entryId` if it still has that entry in the same session.
	 */
	#sendHello(): void {
		const last = this.#entries.at(-1);
		const resume =
			last !== undefined && this.#replicaSessionId !== null
				? { sessionId: this.#replicaSessionId, entryId: last.id }
				: undefined;
		this.#resumeEntryId = resume?.entryId ?? null;
		this.#connWelcomed = false;
		this.#features = NO_FEATURES;
		this.#commands = NO_COMMANDS;
		this.#rewindPreview = null;
		this.#fileRestore = null;
		this.#turnUndo = null;
		this.#contextItems = null;
		this.#turnDiff = null;
		this.#receipts = null;
		this.#usageLimits = null;
		this.#inspect = null;
		this.#requestPreview = null;
		this.#socket.send({
			t: "hello",
			proto: COLLAB_PROTO,
			name: this.#name,
			writeToken: this.#writeToken,
			resume,
			zip: CAN_INFLATE ? true : undefined,
			pagedHistory: true,
			ackSnapshot: true,
			prefetch: this.#prefetch ? true : undefined,
		});
	}

	/**
	 * Say hello again after the host dropped this guest, within the auto-rejoin
	 * budget. A welcome that does not follow retries through the same budget. Once
	 * the budget is spent the session ends, leaving the rejoin to the user, or, for a
	 * reopened link (`whenSpent: "reconnect"`), retries on a fresh connection.
	 */
	#rejoin(message: string, whenSpent: "end" | "reconnect" = "end"): void {
		if (!takeAutoRejoin(this.#autoRejoins)) {
			if (whenSpent === "reconnect") this.#socket.reconnect(message);
			else this.#end(message);
			return;
		}
		this.#clearSnapshotProgressTimer();
		this.#pendingSnapshot = null;
		this.#clearUiRequests();
		this.#phase = "reconnecting";
		this.#sendHello();
		this.#armRejoinTimer(whenSpent);
		this.#commit();
	}

	/** A post-join hello the host never welcomes retries through the rejoin budget. */
	#armRejoinTimer(whenSpent: "end" | "reconnect" = "end"): void {
		this.#clearWelcomeTimer();
		this.#welcomeTimer = setTimeout(() => {
			this.#welcomeTimer = null;
			if (this.#phase === "live" || this.#phase === "ended") return;
			this.#rejoin("timed out waiting for the host's welcome", whenSpent);
		}, WELCOME_TIMEOUT_MS);
	}

	#handleClose(reason: string, willReconnect: boolean): void {
		this.#clearWelcomeTimer();
		this.#clearSnapshotProgressTimer();
		if (this.#phase === "ended") return;
		recordEvent("session", "closed", willReconnect ? `${reason}, retrying` : reason);
		if (willReconnect) {
			// The reopened socket's hello arms its own timer.
			this.#phase = "reconnecting";
			// The next welcome restarts the snapshot; drop the partial one.
			this.#pendingSnapshot = null;
			this.#commit();
			return;
		}
		this.#end(reason);
	}

	#end(reason: string): void {
		if (this.#phase === "ended") return;
		this.#clearWelcomeTimer();
		this.#clearSnapshotProgressTimer();
		this.#phase = "ended";
		this.#endedReason = reason;
		this.#pendingSnapshot = null;
		for (const [, pending] of this.#pendingTranscripts) {
			clearTimeout(pending.timer);
			pending.resolve(null);
		}
		this.#pendingTranscripts.clear();
		for (const [, pending] of this.#pendingHistory) {
			clearTimeout(pending.timer);
			pending.resolve(null);
		}
		this.#pendingHistory.clear();
		this.#clearUiRequests();
		this.#commit();
		this.#socket.close();
	}

	#clearWelcomeTimer(): void {
		if (this.#welcomeTimer !== null) {
			clearTimeout(this.#welcomeTimer);
			this.#welcomeTimer = null;
		}
	}

	#armSnapshotProgressTimer(): void {
		this.#clearSnapshotProgressTimer();
		// A stalled snapshot restarts on a fresh connection; the transcript already on screen stays.
		this.#snapshotProgressTimer = setTimeout(() => {
			this.#snapshotProgressTimer = null;
			this.#socket.reconnect("timed out waiting for the host's session snapshot");
		}, SNAPSHOT_PROGRESS_TIMEOUT_MS);
	}

	#clearSnapshotProgressTimer(): void {
		if (this.#snapshotProgressTimer !== null) {
			clearTimeout(this.#snapshotProgressTimer);
			this.#snapshotProgressTimer = null;
		}
	}

	/** Surfaces apply failures instead of letting the socket's recv chain swallow them. */
	#applyFrameSafe(frame: HostFrame): void {
		this.#ackSnapshotFrame(frame);
		try {
			this.#applyFrame(frame);
		} catch (err) {
			console.warn("collab: failed to apply frame", frame.t, err);
			if (frame.t === "welcome") {
				const reason = `failed to apply session snapshot: ${err instanceof Error ? err.message : String(err)}`;
				// A failed welcome must never go live through its snapshot chunks. A
				// guest already in the session says hello again instead, which also
				// drops any earlier welcome's snapshot and timer.
				if (this.#welcomed) this.#rejoin(reason);
				else this.#end(reason);
				return;
			}
			this.#pushNotice("error", `Failed to apply a ${frame.t} frame`);
			this.#commit();
		}
	}

	/**
	 * Tell the host how many snapshot frames arrived (`hello.ackSnapshot`), on receipt and before applying: the host
	 * keeps only a few unacknowledged, so the relay never buffers more than a few seconds of the snapshot for this guest.
	 */
	#ackSnapshotFrame(frame: HostFrame): void {
		if (frame.t !== "welcome" && frame.t !== "snapshot-chunk") return;
		this.#snapshotFrames++;
		this.#socket.send({ t: "snapshot-ack", frames: this.#snapshotFrames });
	}

	#applyFrame(frame: HostFrame): void {
		switch (frame.t) {
			case "welcome": {
				recordEvent("session", "welcome", frame.resumed ? "resumed" : `full snapshot, ${frame.entryCount} entries`);
				// Read every field that can throw on a malformed frame before any
				// state changes, so a failed welcome leaves the guest as it was.
				const agents = [...frame.agents];
				const working = frame.state.isStreaming;
				// A fresh welcome (first join or reconnect) restarts the snapshot.
				// Entries already on screen stay until the new snapshot replaces
				// them once complete, so a resync never blanks the transcript.
				this.#header = frame.header;
				this.#connWelcomed = true;
				{
					const offered = this.#resumeEntryId;
					this.#resumeEntryId = null;
					const resumed = frame.resumed === true && offered !== null;
					if (resumed) {
						// Keep the replica up to and including the offered entry; the chunks that
						// follow carry everything after it. `#publishedEntries` is a separate copy,
						// so truncating in place leaves what is on screen untouched.
						const at = this.#entries.findLastIndex(entry => entry.id === offered);
						if (at < 0) {
							// Unreachable while the replica only grows; a tail-only snapshot cannot repair it.
							this.#entries = [];
							this.#earlier = null;
							this.#publishedEntries = [];
							this.#replicaSessionId = null;
							this.#pendingSnapshot = null;
							this.#socket.reconnect("lost the session replica; rejoining for a full snapshot");
							return;
						}
						if (at + 1 < this.#entries.length) {
							this.#entries.length = at + 1;
							this.#replicaChanged(true);
						}
					}
					if (frame.entryCount === 0) {
						if (!resumed) {
							this.#entries = [];
							this.#publishedEntries = [];
							this.#earlier = null;
							this.#replicaChanged(true);
						}
						this.#replicaSessionId = frame.header.id;
						this.#pendingSnapshot = null;
					} else {
						this.#pendingSnapshot = {
							entries: [],
							live: [],
							total: frame.entryCount,
							resumed,
							sessionId: frame.header.id,
							earlier: frame.truncated?.omitted ?? null,
						};
					}
				}
				this.#state = frame.state;
				this.#agents = agents;
				this.#stream = null;
				this.#streamDone = false;
				this.#activeTools = new Map();
				this.#progress = new Map();
				this.#lifecycle = new Map();
				this.#unlistedBusIds.clear();
				this.#working = working;
				this.#compactionRecord = undefined;
				this.#readOnly = frame.readOnly === true;
				this.#models = frame.models ?? null;
				this.#profiles = frame.profiles ?? null;
				this.#agent = frame.agent ?? null;
				this.#features = featureMap(frame.features);
				// What lets the app prefetch this room later without a join notice on its host.
				if (!this.#prefetch) recordQuietHost(this.#roomId, Object.hasOwn(this.#features, "quiet-prefetch"));
				this.#commands = frame.commands ?? NO_COMMANDS;
				this.#clearUiRequests();
				this.#welcomed = true;
				this.#clearWelcomeTimer();
				if (frame.entryCount === 0) {
					this.#clearSnapshotProgressTimer();
					this.#phase = "live";
				} else {
					this.#armSnapshotProgressTimer();
				}
				this.#endedReason = null;
				break;
			}
			case "snapshot-chunk": {
				// Buffer fragments and publish the transcript once, when the
				// snapshot completes (as the TUI guest does). Intermediate chunks
				// only advance `loading`: publishing entries per chunk re-renders
				// the transcript per chunk, and a 50 MB session is ~100 chunks.
				const pending = this.#pendingSnapshot;
				if (pending === null) return;
				pending.entries.push(...frame.entries);
				// Complete on `final` or once every promised entry arrived, so a
				// lost final chunk doesn't strand a fully received transcript.
				if (!frame.final && pending.entries.length < pending.total) {
					this.#armSnapshotProgressTimer();
					break;
				}
				// A resumed snapshot appends to the kept prefix; a full one replaces the replica.
				// Frames buffered behind it replay in arrival order on top.
				{
					let entries = pending.resumed ? this.#entries.concat(pending.entries) : pending.entries;
					let branched = false;
					for (const op of pending.live) {
						if ("entry" in op) {
							entries.push(op.entry);
							continue;
						}
						const next = branchEntries(entries, op.keep, op.entries);
						if (next === null) {
							this.#rejoinForFullSnapshot(
								"a branch frame named an entry the replica lacks; rejoining for a full snapshot",
							);
							return;
						}
						entries = next;
						branched = true;
						// A branch from nothing carries the whole new path.
						if (op.keep === null) pending.earlier = null;
					}
					this.#entries = entries;
					this.#replicaSessionId = pending.sessionId;
					if (!pending.resumed) this.#earlier = pending.earlier;
					this.#publishedEntries = [...this.#entries];
					this.#pendingSnapshot = null;
					this.#clearSnapshotProgressTimer();
					this.#phase = "live";
					this.#replicaChanged(!pending.resumed || branched);
				}
				break;
			}
			case "entry":
				// Frames the relay delivered before this connection's welcome are in the snapshot.
				if (!this.#connWelcomed) break;
				if (this.#compactionRecord !== undefined) {
					const entry = frame.entry;
					if (entry.type === "compaction") this.#compactionRecord = entry;
					else if (
						entry.type === "custom_message" &&
						entry.customType === IDLE_COMPACTION_MARKER_MESSAGE_TYPE &&
						entry.display &&
						isIdleCompactionMarkerInfo(entry.details)
					) {
						this.#compactionRecord = entry.details;
					}
				}
				// The committed row supersedes the finished stream ghost, even when
				// the row is buffered behind an in-flight snapshot.
				if (this.#streamDone && frame.entry.type === "message" && frame.entry.message.role === "assistant") {
					this.#stream = null;
					this.#streamDone = false;
				}
				if (this.#pendingSnapshot !== null) {
					this.#pendingSnapshot.live.push({ entry: frame.entry });
					break;
				}
				this.#entries.push(frame.entry);
				this.#publishedEntries = [...this.#entries];
				this.#replicaChanged(false);
				break;
			case "branch": {
				// The relay can deliver this before our welcome; the snapshot already reflects it.
				if (!this.#connWelcomed) break;
				if (this.#pendingSnapshot !== null) {
					this.#pendingSnapshot.live.push({ keep: frame.keep, entries: frame.entries });
					break;
				}
				const next = branchEntries(this.#entries, frame.keep, frame.entries);
				if (next === null) {
					this.#rejoinForFullSnapshot(
						"a branch frame named an entry the replica lacks; rejoining for a full snapshot",
					);
					return;
				}
				this.#entries = next;
				// A branch from nothing carries the whole new path.
				if (frame.keep === null) this.#earlier = null;
				this.#publishedEntries = [...next];
				this.#replicaChanged(true);
				break;
			}
			case "event":
				this.#applyEvent(frame.event);
				break;
			case "state":
				this.#state = frame.state;
				// Host state is authoritative for liveness in both directions: the
				// payload is built at fire time, so `isStreaming` is never stale.
				// This covers a connected guest that misses the discrete `agent_start`
				// without receiving a new `welcome` (for example, mid-stream).
				this.#working = frame.state.isStreaming;
				if (frame.state.isStreaming) this.#fileRestore = null;
				if (!frame.state.isStreaming) {
					// Host idle implies no tool can be running, so clear any card
					// pinned by a dropped `tool_execution_end` off this signal.
					this.#activeTools = new Map();
					if (this.#streamDone) {
						this.#stream = null;
						this.#streamDone = false;
					}
				}
				break;
			case "agents":
				this.#agents = [...frame.agents];
				this.#pruneBusMaps();
				break;
			case "bus":
				if (frame.channel === "task:subagent:progress") {
					const payload = frame.data as SubagentProgressPayload;
					this.#progress = new Map(this.#progress).set(payload.progress.id, payload);
				} else if (frame.channel === "task:subagent:lifecycle") {
					const payload = frame.data as SubagentLifecyclePayload;
					this.#lifecycle = new Map(this.#lifecycle).set(payload.id, payload);
				}
				break;
			case "ui-request":
				if (this.#uiRequest) this.#uiRequestQueue = [...this.#uiRequestQueue, frame.request];
				else this.#uiRequest = frame.request;
				break;
			case "ui-request-end":
				if (this.#uiRequest?.reqId === frame.reqId) this.#showNextUiRequest();
				else this.#uiRequestQueue = this.#uiRequestQueue.filter(request => request.reqId !== frame.reqId);
				break;
			case "transcript": {
				const pending = this.#pendingTranscripts.get(frame.reqId);
				if (pending) {
					this.#pendingTranscripts.delete(frame.reqId);
					clearTimeout(pending.timer);
					pending.resolve(
						frame.error !== undefined
							? { kind: "error", message: frame.error }
							: { kind: "rows", text: frame.text, newSize: frame.newSize },
					);
				}
				break;
			}
			case "history": {
				const pending = this.#pendingHistory.get(frame.reqId);
				if (pending) {
					this.#pendingHistory.delete(frame.reqId);
					clearTimeout(pending.timer);
					pending.resolve(frame);
				}
				break;
			}
			case "rewind-preview":
				this.#rewindPreview = { entryId: frame.entryId, files: frame.files };
				break;
			case "files-restored":
				this.#fileRestore = { kind: frame.kind, plan: frame.plan, skipped: frame.skipped, canRedo: frame.canRedo };
				break;
			case "turn-undone":
				this.#turnUndo = {
					kind: frame.kind,
					text: frame.text,
					images: frame.images,
					staleText: frame.staleText,
					files: frame.files,
					skipped: frame.skipped,
					filesUnavailable: frame.filesUnavailable,
				};
				break;
			case "context-items":
				this.#contextItems = {
					items: frame.items,
					usedTokens: frame.usedTokens,
					contextWindow: frame.contextWindow,
					pruned: frame.pruned,
				};
				break;
			case "turn-diff":
				this.#turnDiff = {
					scope: frame.scope,
					entryId: frame.entryId,
					files: frame.files,
					spansTurns: frame.spansTurns ?? 1,
					omitted: frame.omitted ?? 0,
					reason: frame.reason ?? null,
				};
				break;
			case "receipts":
				this.#receipts = frame.receipts;
				break;
			case "usage-limits":
				this.#usageLimits = { windows: frame.windows, fetchedAt: frame.fetchedAt };
				break;
			case "inspect":
				this.#inspect = { rows: frame.rows, total: frame.total, receivedAt: Date.now() };
				break;
			case "request-preview":
				this.#requestPreview = { preview: frame.preview, receivedAt: Date.now() };
				break;
			case "bye":
				this.#end(frame.reason);
				return; // #end already committed
			case "error":
				if (frame.resync) {
					// The host dropped this guest but the relay link is intact. A hello
					// still awaiting its welcome is retried by the welcome timer.
					if (this.#phase === "ended" || this.#welcomeTimer !== null) break;
					this.#rejoin(frame.message);
					return; // #rejoin or #end already committed
				}
				if (!this.#welcomed) {
					// Pre-welcome errors are the host's targeted reply to our
					// hello (e.g. protocol mismatch): no welcome will follow.
					// End with the host's reason instead of waiting out the
					// welcome timeout.
					this.#end(frame.message);
					return; // #end already committed
				}
				this.#pushNotice("error", frame.message);
				break;
			default:
				// unknown frame type from a newer host — ignore
				break;
		}
		if (this.#phase === "live" && this.#queue.length > 0) this.#flushQueue();
		if (isCoalescable(frame)) this.#scheduleCommit();
		else this.#commit();
	}

	/** View links, and hosts that downgrade the guest, are read-only; before the first welcome the link decides. */
	#isReadOnly(): boolean {
		return this.#welcomed ? this.#readOnly : this.#writeToken === undefined;
	}

	/** Hands queued prompts to the socket in order. Dequeued first, so a prompt is never sent twice. */
	#flushQueue(): void {
		const queued = this.#queue;
		this.#queue = [];
		savePromptQueue(this.#roomId, this.#queue);
		if (this.#readOnly) return;
		for (const prompt of queued) this.#sendQueued(prompt);
	}

	/**
	 * The replica cannot be repaired from the frames at hand: forget it and rejoin without a
	 * resume offer, so the host answers with a full snapshot. What is on screen stays until that
	 * snapshot replaces it, and the connection ignores entry frames until its next welcome.
	 */
	#rejoinForFullSnapshot(reason: string): void {
		this.#entries = [];
		this.#earlier = null;
		this.#replicaSessionId = null;
		this.#pendingSnapshot = null;
		this.#connWelcomed = false;
		this.#socket.reconnect(reason);
	}

	/**
	 * Drops progress/lifecycle payloads of agents the host no longer lists.
	 * A key missing from this `agents` frame is pruned when it was already
	 * missing from the previous one; the one-frame grace covers progress that
	 * outran its agent's registration.
	 */
	#pruneBusMaps(): void {
		if (this.#progress.size === 0 && this.#lifecycle.size === 0) {
			this.#unlistedBusIds.clear();
			return;
		}
		const listed = new Set<string>();
		for (const agent of this.#agents) listed.add(agent.id);
		const previouslyUnlisted = this.#unlistedBusIds;
		const unlisted = new Set<string>();
		const prune = <V>(map: ReadonlyMap<string, V>): ReadonlyMap<string, V> => {
			let kept: Map<string, V> | null = null;
			for (const [id, value] of map) {
				const drop = !listed.has(id) && previouslyUnlisted.has(id);
				if (!listed.has(id) && !drop) unlisted.add(id);
				if (drop && kept === null) {
					kept = new Map();
					for (const [keptId, keptValue] of map) {
						if (keptId === id) break;
						kept.set(keptId, keptValue);
					}
				} else if (!drop && kept !== null) {
					kept.set(id, value);
				}
			}
			return kept ?? map;
		};
		this.#progress = prune(this.#progress);
		this.#lifecycle = prune(this.#lifecycle);
		this.#unlistedBusIds = unlisted;
	}

	#applyEvent(event: Extract<HostFrame, { t: "event" }>["event"]): void {
		switch (event.type) {
			case "message_start":
			case "message_update":
				if (event.message.role === "assistant") {
					this.#stream = event.message;
					this.#streamDone = false;
				}
				break;
			case "message_end":
				if (event.message.role === "assistant") {
					this.#stream = event.message;
					this.#streamDone = true;
				}
				break;
			case "tool_execution_start": {
				const tool: ActiveTool = {
					toolCallId: event.toolCallId,
					toolName: event.toolName,
					args: event.args,
					intent: event.intent,
					startedAt: Date.now(),
				};
				this.#activeTools = new Map(this.#activeTools).set(event.toolCallId, tool);
				break;
			}
			case "tool_execution_update": {
				const existing = this.#activeTools.get(event.toolCallId);
				const tool: ActiveTool = existing
					? { ...existing, partialResult: event.partialResult }
					: {
							toolCallId: event.toolCallId,
							toolName: event.toolName,
							args: event.args,
							partialResult: event.partialResult,
							startedAt: Date.now(),
						};
				this.#activeTools = new Map(this.#activeTools).set(event.toolCallId, tool);
				break;
			}
			case "tool_execution_end": {
				const next = new Map(this.#activeTools);
				next.delete(event.toolCallId);
				this.#activeTools = next;
				break;
			}
			case "agent_start":
				this.#working = true;
				// Files change again: the restore can no longer be undone as one step.
				this.#fileRestore = null;
				break;
			case "agent_end":
				this.#working = false;
				break;
			case "notice":
				this.#pushNotice(event.level, event.message);
				break;
			case "auto_retry_start":
				this.#pushNotice("info", `Retry ${event.attempt}/${event.maxAttempts}: ${event.errorMessage}`);
				break;
			case "auto_retry_end":
				if (!event.success) this.#pushNotice("error", event.finalError ?? "Retry failed");
				break;
			case "auto_compaction_start":
			case "auto_compaction_end": {
				const notice = compactionNotice(event, this.#compactionRecord ?? undefined);
				this.#compactionRecord = event.type === "auto_compaction_start" ? null : undefined;
				this.#pushNotice(notice.level, notice.message, notice.compaction);
				break;
			}
			default:
				// turn_start/turn_end/thinking_level_changed/unknown — ignore
				break;
		}
	}

	#pushNotice(level: Notice["level"], message: string, compaction?: Notice["compaction"]): void {
		const notice: Notice = { id: ++this.#noticeSeq, level, message, at: Date.now(), compaction };
		const next = [...this.#notices, notice];
		if (next.length > MAX_NOTICES) next.splice(0, next.length - MAX_NOTICES);
		this.#notices = next;
	}

	#clearUiRequests(): void {
		this.#uiRequest = null;
		this.#uiRequestQueue = [];
	}

	#showNextUiRequest(): void {
		const [next, ...rest] = this.#uiRequestQueue;
		this.#uiRequest = next ?? null;
		this.#uiRequestQueue = rest;
	}

	#buildSnapshot(): GuestSnapshot {
		return {
			phase: this.#phase,
			endedReason: this.#endedReason,
			header: this.#header,
			// Publish the cached array: identical reference until an
			// entry-mutating frame replaces it, so non-entry frames
			// (streaming updates, state, bus) don't invalidate entry-identity
			// consumers per token.
			entries: this.#publishedEntries,
			state: this.#state,
			agents: this.#agents,
			progress: this.#progress,
			lifecycle: this.#lifecycle,
			stream: this.#stream,
			streamDone: this.#streamDone,
			activeTools: this.#activeTools,
			working: this.#working,
			readOnly: this.#isReadOnly(),
			uiRequest: this.#uiRequest,
			notices: this.#notices,
			loading: this.#pendingSnapshot && {
				received: this.#pendingSnapshot.entries.length,
				total: this.#pendingSnapshot.total,
			},
			earlier: this.#earlier,
			loadingEarlier: this.#loadingEarlier !== null,
			queued: this.#queue,
			models: this.#models,
			profiles: this.#profiles,
			agent: this.#agent,
			features: this.#features,
			commands: this.#commands,
			followUps: this.#state?.followUps ?? NO_FOLLOW_UPS,
			followUpIds: this.#state?.followUpIds ?? NO_FOLLOW_UPS,
			rewindPreview: this.#rewindPreview,
			fileRestore: this.#fileRestore,
			turnUndo: this.#turnUndo,
			contextItems: this.#contextItems,
			turnDiff: this.#turnDiff,
			receipts: this.#receipts,
			usageLimits: this.#usageLimits,
			inspect: this.#inspect,
			requestPreview: this.#requestPreview,
		};
	}

	/** Publishes on the next animation frame; a synchronous commit before then supersedes it. */
	#scheduleCommit(): void {
		if (this.#cancelFrameCommit !== null) return;
		this.#cancelFrameCommit = scheduleFrame(() => {
			this.#cancelFrameCommit = null;
			this.#commit();
		});
	}

	#commit(): void {
		if (this.#cancelFrameCommit !== null) {
			this.#cancelFrameCommit();
			this.#cancelFrameCommit = null;
		}
		this.#snapshot = this.#buildSnapshot();
		for (const listener of this.#listeners) listener();
	}
}
