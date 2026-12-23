import type { AssistantMessage, ImageContent, SessionEntry, TextContent, ToolResultMessage } from "@oh-my-pi/pi-wire";
import { STAKES_MARKER_TYPE } from "@oh-my-pi/pi-wire/stakes";
import {
	Activity,
	ArrowDown,
	ArrowUp,
	Check,
	ChevronRight,
	Copy,
	FileDiff,
	Lightbulb,
	MessagesSquare,
	Pencil,
	Share2,
	ShieldAlert,
	X,
} from "lucide-react";
import type { ReactNode } from "react";
import { Fragment, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { portableCompactionSymbols } from "../../../../coding-agent/src/session/compaction/portable-symbols";
import { compactionEntryLabel } from "../../../../coding-agent/src/session/compaction/transcript-label";
import type { ActiveTool, ConnectionPhase } from "../../lib/client";
import { IS_MAC, shortcutFires } from "../../lib/shortcuts";
import { contentMarkdown, replyText, turnMarkdown, type TurnRange, turnRanges } from "../../lib/export";
import { type Block, buildBlocks, buildChatBlocks, replyId, toolResults } from "../../lib/blocks";
import { type HideControl, hiddenSlots, memberIds, withoutHidden } from "../../lib/hidden-messages";
import { fmtDuration, fmtTokens } from "../../lib/format";
import { ASYNC_RESULT_TYPE, asyncResultJobs } from "../../lib/async-result";
import {
	type AgentMessage,
	ASYNC_NOTIFY_TYPE,
	agentMessage,
	asyncNotifyReports,
	firstLinePlain,
	isAgentMessageType,
	type NotifyReport,
	PROVIDER_REFUSAL_NOTICE_TYPE,
	refusalNotice,
} from "../../lib/agent-notices";
import { useAgentMessagesInChat } from "../../lib/chat-view";
import { linkedFilePath } from "../../lib/file-viewer";
import { replyWriteText, toolResultReplies } from "../../lib/reply-write";
import {
	ADVISOR_TYPE,
	type AdvisorNote,
	type AdvisorSeverity,
	advisorAuthor,
	advisorNotes,
	severityLabel,
	sharedAdvisor,
	turnsAgoLabel,
	worstSeverity,
} from "../../lib/advisor";
import type { NewSince } from "../../lib/new-since";
import { answeredByOtherModel } from "../../lib/prompt-model";
import type { QueuedPrompt } from "../../lib/rooms";
import { copyText, shareText } from "../../lib/share";
import { focusedPane } from "../../lib/use-split";
import { toLayout } from "../../lib/zoom";
import type { ToolRenderHost } from "../../tool-render";
import { type HideArgs, useBlocks } from "./use-blocks";
import { buildChatItems, type ChatItem, type ChatToolCall } from "./chat-items";
import { useMarkdownFleet } from "./live-chips";
import { Markdown, type MarkdownFileAccess, MarkdownFiles, StreamingMarkdown } from "./Markdown";
import { BlockShell, BlocksContext, type HideView, HiddenRowContext, useFlash } from "./Block";
import { BlockTime, BlockTimeContext } from "./BlockTime";
import { HiddenMarker } from "./HiddenMarker";
import { ThinkingBlock } from "./ThinkingBlock";
import { ToolCard } from "./ToolCard";
import "./transcript.css";

export interface TranscriptProps {
	entries: readonly SessionEntry[];
	stream: AssistantMessage | null;
	streamDone: boolean;
	activeTools: ReadonlyMap<string, ActiveTool>;
	working: boolean;
	compact?: boolean; // dense variant for the agent drawer
	/** Chat view: prompts and replies only, tool runs folded into one line each. */
	chat?: boolean;
	/** Sub-session drill-down capabilities forwarded to tool renderers. */
	host?: ToolRenderHost;
	/** Main connection phase; absent for the agent drawer's compact transcript. */
	phase?: ConnectionPhase;
	/** Find-in-session: highlight `query` and bring entry `target` into view. */
	search?: { query: string; target: string | null };
	/** Entries that arrived since the reader last left: the first gets a divider, a pill jumps to it. */
	newSince?: NewSince;
	/** The reader has reached the divider; the pill is gone, the divider stays. */
	newSeen?: boolean;
	onNewSeen?(): void;
	/** Reader is at the tail of a live, visible transcript: `entryId` is the newest entry they have seen. */
	onTail?(entryId: string): void;
	/** Prompts waiting for the connection, shown as pending bubbles at the end. */
	queued?: readonly QueuedPrompt[];
	onCancelQueued?(id: string): void;
	/** Rows of prompts offer an edit action that calls this with the prompt's entry id. */
	onEditPrompt?: (entryId: string) => void;
	/** Prompts and finished turns offer a Changes action that calls this with the prompt's entry id. */
	onTurnChanges?: (entryId: string) => void;
	/**
	 * Kept latest turns: entries before `from` stay unmounted, and the top of the
	 * transcript offers *Show all* instead of earlier rows.
	 */
	trimmed?: { from: number; hiddenTurns: number; onShowAll(): void };
	/**
	 * Entries before the latest `/clear` (`from` is the boundary's index) stay unmounted behind a
	 * one-line expander; `onShow` unfolds them. Folds with `trimmed`: the later cut wins.
	 */
	cleared?: { from: number; hiddenMessages: number; onShow(): void };
	/**
	 * Entries before the first one held, which the host kept back when this guest joined a long session:
	 * the top of the transcript offers *Load earlier*, and `onLoad` fetches the next page of them and
	 * resolves how many arrived (they are prepended to `entries`).
	 */
	earlier?: { omitted: number; loading: boolean; onLoad(): Promise<number> };
	/** Id of the session's model: replies from any other model since its last change carry a note. */
	sessionModel?: string;
	/** Blocks offer *Send to agent*: this puts the quoted excerpt into the message box. */
	onSendToAgent?: (text: string) => void;
	/** The session's hidden messages and what hides them; absent where messages cannot be hidden (the agent drawer). */
	hide?: HideControl;
}

interface ScrollGeometry {
	scrollTop: number;
	readonly scrollHeight: number;
	readonly clientHeight: number;
}

interface TailLock {
	current: boolean;
}

/** Scroll to the tail while locked; `force` re-arms the lock for a `live` transition. */
export function followTranscriptTail(element: ScrollGeometry, lock: TailLock, force = false): void {
	if (force) lock.current = true;
	if (lock.current) element.scrollTop = element.scrollHeight;
}

/** Re-derive the lock from current scroll geometry (locked within 40px of the bottom). */
export function updateTranscriptTailLock(element: ScrollGeometry, lock: TailLock): void {
	lock.current = element.scrollHeight - element.scrollTop - element.clientHeight <= 40;
}

/**
 * The row to hold in place while earlier rows mount above the window: the first
 * entry row on screen. It skips the window's first row, which can remount under a
 * new key (in the chat view a folded tool run there absorbs the earlier calls and
 * grows upward), and anything outside the row flow, such as the sticky zero-height
 * "N new" dock, which keeps its place whatever mounts above and so would anchor nothing.
 */
function scrollAnchor(el: HTMLElement): { anchor: Element; entry: string | null; offset: number } | null {
	const top = el.getBoundingClientRect().top;
	const rows = Array.from(el.querySelectorAll(":scope > [data-entry]"));
	for (const row of rows.length > 1 ? rows.slice(1) : rows) {
		const rect = row.getBoundingClientRect();
		if (rect.bottom <= top) continue;
		// `scrollTop` is in layout px, rects in viewport px.
		return { anchor: row, entry: row.getAttribute("data-entry"), offset: toLayout(rect.top - top) };
	}
	return null;
}

function Row({
	kind,
	gutter,
	title,
	entryId,
	alsoEntries,
	blockIds,
	children,
}: {
	kind: "user" | "assistant" | "custom";
	gutter: ReactNode;
	title?: string;
	/** Session entry this row renders; search scrolls to it. */
	entryId?: string;
	/** Further entries this row also renders (a folded tool run spans several). */
	alsoEntries?: readonly string[];
	/** The blocks the row renders: while all of them are hidden the row gives way to the marker of their run. */
	blockIds?: readonly string[];
	children: ReactNode;
}): ReactNode {
	const hide = useContext(BlocksContext)?.hide ?? null;
	const slots = hide === null || blockIds === undefined ? [] : blockIds.map(id => hide.slots.get(id));
	const first = slots[0];
	const hiddenRow = hide !== null && first !== undefined && slots.every(slot => slot !== undefined);
	if (hiddenRow && !blockIds?.every(id => hide.isRevealed(id))) {
		return first.start ? <HiddenMarker slot={first} revealed={false} hide={hide} /> : null;
	}
	const row = (
		<div
			className={`tr-row tr-row--${kind}`}
			data-entry={entryId}
			data-entries={alsoEntries && alsoEntries.length > 1 ? alsoEntries.join(" ") : undefined}
		>
			<div className="tr-gutter" title={title}>
				{gutter}
			</div>
			<div className="tr-body">{children}</div>
		</div>
	);
	if (!hiddenRow) return row;
	return (
		<>
			{first.start && <HiddenMarker slot={first} revealed hide={hide} />}
			<HiddenRowContext.Provider value>{row}</HiddenRowContext.Provider>
		</>
	);
}

function NewDivider(): ReactNode {
	return (
		<div className="tr-divider tr-divider--new" data-new-divider>
			<span>New since you left</span>
		</div>
	);
}

/** Markdown + image thumbnails for user / custom message content. */
function MsgContent({ content }: { content: string | readonly (TextContent | ImageContent)[] }): ReactNode {
	if (typeof content === "string") return <Markdown text={content} />;
	return (
		<>
			{content.map((block, i) => {
				switch (block.type) {
					case "text":
						return <Markdown key={i} text={block.text} />;
					case "image":
						return (
							<img
								key={i}
								className="tr-msg-img"
								src={`data:${block.mimeType};base64,${block.data}`}
								alt="attachment"
							/>
						);
					default:
						return null;
				}
			})}
		</>
	);
}

/**
 * A finished background job: a collapsed card row like a tool call (status mark, what finished, how
 * long it took); the delivered output only on request.
 */
function AsyncResultRow({ entry }: { entry: Extract<SessionEntry, { type: "custom_message" }> }): ReactNode {
	const [open, setOpen] = useState(false);
	const jobs = asyncResultJobs(entry.details);
	const first = jobs[0];
	const durationMs = jobs.reduce<number | null>(
		(total, job) => (job.durationMs === null ? total : Math.max(total ?? 0, job.durationMs)),
		null,
	);
	return (
		<Row kind="custom" gutter="" title={entry.timestamp} entryId={entry.id}>
			<BlockShell id={null} kind="tool">
				<div className="tv-card">
					<div className="tr-block-head tr-block-head--tool">
						<button
							type="button"
							className="tr-block-toggle"
							aria-expanded={open}
							aria-label={open ? "Hide job output" : "Show job output"}
							onClick={() => setOpen(value => !value)}
						>
							<ChevronRight size={13} className={`tr-chev${open ? " tr-chev--open" : ""}`} />
						</button>
						<Check size={13} className="tr-mark tr-mark--ok" role="img" aria-label="Completed" />
						<span className="tr-block-label">
							<span className="tr-block-name">job</span>
							<span className="tr-block-sum">
								{first === undefined ? (
									<span>output delivered</span>
								) : (
									<>
										<span className="tv-pattern">{first.label ?? first.id}</span>
										{first.type !== null && <span className="tv-faint">{first.type}</span>}
										<span>{jobs.length > 1 ? `+${jobs.length - 1} more completed` : "completed"}</span>
									</>
								)}
							</span>
						</span>
						{durationMs !== null && <span className="tr-block-time">{fmtDuration(durationMs)}</span>}
						<BlockTime />
					</div>
					{open && (
						<div className="tv-body tr-job-body">
							<MsgContent content={entry.content} />
						</div>
					)}
				</div>
			</BlockShell>
		</Row>
	);
}

function lineCount(count: number): string {
	return `${count} line${count === 1 ? "" : "s"}`;
}

/** One job's or service's reported lines, collapsed to its newest line until opened. */
function NotifyReportCard({ report }: { report: NotifyReport }): ReactNode {
	const [open, setOpen] = useState(false);
	const total = report.lines.length + report.omitted;
	const newest = report.lines.at(-1);
	return (
		<div className="tv-card tr-notify">
			<div className="tr-block-head tr-block-head--tool">
				<button
					type="button"
					className="tr-block-toggle"
					aria-expanded={open}
					aria-label={open ? "Hide the reported lines" : "Show the reported lines"}
					onClick={() => setOpen(value => !value)}
				>
					<ChevronRight size={13} className={`tr-chev${open ? " tr-chev--open" : ""}`} />
				</button>
				<Activity size={13} className="tr-mark" aria-hidden="true" />
				<span className="tr-block-label">
					<span className="tr-block-name">{report.service ? "service" : "job"}</span>
					<span className="tr-block-sum">
						<span className="tv-pattern">{report.id}</span>
						<span>{lineCount(total)}</span>
						<span className="tv-faint">{report.running ? "running" : "ended"}</span>
						{!open && newest !== undefined && <span className="tr-sum-tail tr-sum-tail--mono">{newest}</span>}
					</span>
				</span>
				{report.stopped && (
					<span className="tr-chip tr-chip--warn" title="It matched too often; later matches are not reported">
						notify off
					</span>
				)}
				<BlockTime />
			</div>
			{open && (
				<div className="tv-body tr-notify-body">
					{report.pattern && <div className="tr-notify-pattern">matched /{report.pattern}/</div>}
					<pre className="tr-notify-lines">{report.lines.join("\n")}</pre>
					{report.omitted > 0 && (
						<div className="tr-notify-pattern">
							{report.omitted} more not shown · proc://{report.id}
						</div>
					)}
				</div>
			)}
		</div>
	);
}

/**
 * Output a running background job or service was asked to report (`notify`): a card per source,
 * like a tool call, with its newest line; the lines on request. A message whose details carry no
 * reports (an older host) shows its text.
 */
function AsyncNotifyRow({ entry }: { entry: Extract<SessionEntry, { type: "custom_message" }> }): ReactNode {
	const reports = asyncNotifyReports(entry.details);
	if (reports.length === 0) return <CustomRow entry={entry} />;
	return (
		<Row kind="custom" gutter="" title={entry.timestamp} entryId={entry.id}>
			<BlockShell id={null} kind="tool">
				<div className="tr-notify-stack">
					{/* A merged notice can name the same job twice; the position keeps each card's open state its own. */}
					{reports.map((report, i) => (
						<NotifyReportCard key={`${i}:${report.id}`} report={report} />
					))}
				</div>
			</BlockShell>
		</Row>
	);
}

const AGENT_MESSAGE_NOTE: Readonly<Record<AgentMessage["kind"], string | null>> = {
	incoming: null,
	autoreply: "auto-reply",
	relay: "between agents",
	workpool: "work pool",
};

/**
 * A message between agents (`irc:*`): who wrote to whom and the message's first line, like a tool
 * call; the whole message, as Markdown, on request. A message whose details carry no body (an older
 * host) shows its text.
 */
function AgentMessageRow({ entry }: { entry: Extract<SessionEntry, { type: "custom_message" }> }): ReactNode {
	const [open, setOpen] = useState(false);
	const message = agentMessage(entry.customType, entry.details);
	if (message === null) return <CustomRow entry={entry} />;
	const note = AGENT_MESSAGE_NOTE[message.kind];
	const firstLine = firstLinePlain(message.body);
	return (
		<Row kind="custom" gutter="" title={entry.timestamp} entryId={entry.id}>
			<BlockShell id={null} kind="tool">
				<div className="tv-card tr-agent-msg">
					<div className="tr-block-head tr-block-head--tool">
						<button
							type="button"
							className="tr-block-toggle"
							aria-expanded={open}
							aria-label={open ? "Hide the message" : "Show the message"}
							onClick={() => setOpen(value => !value)}
						>
							<ChevronRight size={13} className={`tr-chev${open ? " tr-chev--open" : ""}`} />
						</button>
						<MessagesSquare size={13} className="tr-mark" aria-hidden="true" />
						<span className="tr-block-label">
							<span className="tr-block-name">{message.from ?? "agent"}</span>
							<span className="tr-block-sum">
								{message.to !== null && <span className="tv-faint">→ {message.to}</span>}
								{note !== null && <span className="tv-faint">{note}</span>}
								{!open && firstLine && <span className="tr-sum-tail">{firstLine}</span>}
							</span>
						</span>
						<BlockTime />
					</div>
					{open && (
						<div className="tv-body tr-agent-msg-body">
							<Markdown text={message.body} />
						</div>
					)}
				</div>
			</BlockShell>
		</Row>
	);
}

/** A custom message the transcript has no card for: its type (or the compaction label that names it) as a chip, then its text. */
function CustomRow({
	entry,
	label,
}: {
	entry: Extract<SessionEntry, { type: "custom_message" }>;
	label?: string;
}): ReactNode {
	return (
		<Row kind="custom" gutter="" title={entry.timestamp} entryId={entry.id}>
			<div className="tr-custom">
				<span className="tr-custom-head">
					<span className="tr-chip">{label ?? entry.customType}</span>
					<BlockTime />
				</span>
				<MsgContent content={entry.content} />
			</div>
		</Row>
	);
}

/**
 * The model's provider refused a turn and nothing answered it: a warning card that stays in the transcript, so the
 * prompt above it is not left without a reply. The explanation is the provider's own (it may link to a program
 * that lifts the block).
 */
function RefusalRow({ entry }: { entry: Extract<SessionEntry, { type: "custom_message" }> }): ReactNode {
	const notice = refusalNotice(entry.details);
	const model = notice.model ?? "The model";
	return (
		<Row kind="custom" gutter="" title={entry.timestamp} entryId={entry.id}>
			<div className="tr-refusal" role="status">
				<div className="tr-refusal-head">
					<ShieldAlert size={15} aria-hidden="true" />
					<span>
						{model} refused this turn{notice.category !== null && <> · {notice.category}</>}
					</span>
					<BlockTime />
				</div>
				{notice.explanation !== null ? (
					<Markdown text={notice.explanation} />
				) : (
					<MsgContent content={entry.content} />
				)}
				<div className="tr-refusal-foot">Nothing was answered. The next prompt starts a new turn.</div>
			</div>
		</Row>
	);
}

function SeverityChip({ severity }: { severity: AdvisorSeverity }): ReactNode {
	return (
		<span className="tr-advisor-severity" data-severity={severity}>
			{severityLabel(severity)}
		</span>
	);
}

/** A note's severity, its advisor when the card mixes several, and how late it came, as a line of chips. */
function AdvisorNoteHead({ note, named }: { note: AdvisorNote; named: boolean }): ReactNode {
	const who = named ? note.advisor : null;
	if (note.severity === null && who === null && note.turnsAgo === null) return null;
	return (
		<span className="tr-advisor-meta">
			{note.severity !== null && <SeverityChip severity={note.severity} />}
			{who !== null && <span className="tr-advisor-who">{who}</span>}
			{note.turnsAgo !== null && <span className="tr-advisor-age">{turnsAgoLabel(note.turnsAgo)}</span>}
		</span>
	);
}

/**
 * An advisor's notes to the agent, drawn as a message under the advisor's name rather than the
 * agent-facing `<advisory>` text the content holds: each note's severity is a chip, a card's edge
 * takes the colour of its worst note, and a note the agent got late says how many turns ago it was
 * written. A message whose details carry no notes (an older host) shows its content as it is.
 */
function AdvisorRow({ entry }: { entry: Extract<SessionEntry, { type: "custom_message" }> }): ReactNode {
	const notes = advisorNotes(entry.details);
	const single = notes?.length === 1 ? notes[0] : undefined;
	// Each note names its advisor only when the card mixes several; a shared one is the card's author.
	const named = notes !== null && sharedAdvisor(notes) === null;
	return (
		<Row kind="custom" gutter="" entryId={entry.id} blockIds={[entry.id]}>
			<BlockShell
				id={entry.id}
				kind="advisor"
				title={entry.timestamp}
				label={
					<span className="tr-advisor-author">
						<Lightbulb size={13} aria-hidden="true" />
						<span>{notes === null ? "Advisor" : advisorAuthor(notes)}</span>
						{single !== undefined && <AdvisorNoteHead note={single} named={false} />}
						{notes !== null && notes.length > 1 && <span className="tr-advisor-count">{notes.length} notes</span>}
					</span>
				}
			>
				<div className="tr-advisor" data-severity={(notes && worstSeverity(notes)) ?? undefined}>
					{notes === null ? (
						<MsgContent content={entry.content} />
					) : single !== undefined ? (
						<Markdown text={single.note} />
					) : (
						<ul className="tr-advisor-notes">
							{notes.map((note, i) => (
								<li key={i} className="tr-advisor-note" data-severity={note.severity ?? undefined}>
									<AdvisorNoteHead note={note} named={named} />
									<Markdown text={note.note} />
								</li>
							))}
						</ul>
					)}
				</div>
			</BlockShell>
		</Row>
	);
}

/** The ids of the blocks an assistant entry renders: its texts and its tool calls, as the chat's blocks name them. */
function assistantBlockIds(entryId: string, message: AssistantMessage): string[] {
	const ids: string[] = [];
	message.content.forEach((block, i) => {
		if (block.type === "text" && block.text.trim()) ids.push(replyId(entryId, i));
		else if (block.type === "toolCall") ids.push(block.id);
	});
	return ids;
}

function AssistantBody({
	message,
	entryId,
	results,
	active,
	pending,
	host,
}: {
	message: AssistantMessage;
	/** Entry the message is, which names its blocks; null while it streams and is not in the session yet. */
	entryId: string | null;
	results: ReadonlyMap<string, ToolResultMessage>;
	active: ReadonlyMap<string, ActiveTool>;
	/** Still streaming — suppress stop-reason chips on the partial message. */
	pending: boolean;
	host?: ToolRenderHost;
}): ReactNode {
	const blocks = message.content.map((block, i) => {
		switch (block.type) {
			case "thinking":
				return <ThinkingBlock key={i} text={block.thinking} />;
			case "redactedThinking":
				return <ThinkingBlock key={i} text="" redacted />;
			case "text":
				if (!block.text.trim()) return null;
				return (
					<BlockShell key={i} id={entryId === null ? null : replyId(entryId, i)} kind="reply">
						{pending ? <StreamingMarkdown text={block.text} /> : <Markdown text={block.text} />}
					</BlockShell>
				);
			case "toolCall": {
				const act = active.get(block.id);
				const result = results.get(block.id);
				const args = act?.args ?? block.arguments;
				// A mid-turn reply (`out://`) is the agent talking to the user: prose, not a tool card.
				const reply = replyWriteText(block.name, args);
				if (reply !== undefined) {
					if (!reply.trim()) return null;
					const streaming = pending || (!result && act !== undefined);
					return (
						<BlockShell key={block.id} id={entryId === null ? null : block.id} kind="reply">
							{streaming ? <StreamingMarkdown text={reply} /> : <Markdown text={reply} />}
						</BlockShell>
					);
				}
				const replies = toolResultReplies(result?.details);
				return (
					<Fragment key={block.id}>
						<BlockShell id={entryId === null ? null : block.id} kind="tool">
							<ToolCard
								toolCallId={block.id}
								name={block.name}
								intent={block.intent ?? act?.intent}
								args={args}
								result={result}
								host={host}
								running={!result && (act !== undefined || pending)}
								partialResult={act?.partialResult}
								framed
							/>
						</BlockShell>
						{replies.map((text, n) => (
							<BlockShell key={n} id={null} kind="reply">
								<Markdown text={text} />
							</BlockShell>
						))}
					</Fragment>
				);
			}
			default:
				return null;
		}
	});
	const stop = message.stopReason;
	const failed = !pending && (stop === "error" || stop === "aborted");
	return (
		<>
			{blocks}
			{failed && (
				<div className="tr-stop">
					<span className={`tr-chip ${stop === "error" ? "tr-chip--err" : "tr-chip--warn"}`}>{stop}</span>
					{message.errorMessage !== undefined && message.errorMessage.length > 0 && (
						<span className="tr-stop-msg">{message.errorMessage}</span>
					)}
					<BlockTime />
				</div>
			)}
		</>
	);
}

function PromptActions({
	entryId,
	onEdit,
	onChanges,
}: {
	entryId: string;
	onEdit?: (entryId: string) => void;
	onChanges?: (entryId: string) => void;
}): ReactNode {
	return (
		<>
			{onChanges && (
				<button
					type="button"
					className="tr-act tr-changes"
					onClick={() => onChanges(entryId)}
					aria-label="Changes in this turn"
					title="Changes in this turn"
				>
					<FileDiff size={13} />
				</button>
			)}
			{onEdit && (
				<button
					type="button"
					className="tr-act tr-edit"
					onClick={() => onEdit(entryId)}
					aria-label="Edit and resend"
					title="Edit and resend"
				>
					<Pencil size={13} />
				</button>
			)}
		</>
	);
}

/** What the agent did in one turn, tallied for its action row. */
interface PlannedTurn extends TurnRange {
	/** The turn has an assistant message. */
	agent: boolean;
	/** Some assistant message carries reply text. */
	reply: boolean;
	/** The turn's last assistant message: the action row follows it in the full view. */
	endId: string | null;
}

/** Copy the reply or share the turn: quiet actions at the end of a finished agent turn. */
function TurnActions({
	entries,
	turn,
	hidden,
	onChanges,
}: {
	entries: readonly SessionEntry[];
	turn: PlannedTurn;
	/** Messages the copy and the share leave out: the hidden ones, unless they are being shown. */
	hidden: ReadonlySet<string>;
	onChanges?: () => void;
}): ReactNode {
	const [done, flash] = useFlash();
	const slice = (): readonly SessionEntry[] => withoutHidden(entries.slice(turn.from, turn.to), hidden);
	const copyReply = async (): Promise<void> => {
		if (await copyText(replyText(slice()))) flash("reply");
	};
	const share = async (): Promise<void> => {
		const turnEntries = slice();
		const title = replyText(turnEntries).split("\n", 1)[0]?.slice(0, 80) || "omp reply";
		if ((await shareText(title, turnMarkdown(turnEntries))) === "copied") flash("share");
	};
	return (
		<div className="tr-turn-actions">
			{turn.reply && (
				<button
					type="button"
					className="tr-turn-btn"
					data-copied={done === "reply" ? "" : undefined}
					onClick={() => void copyReply()}
				>
					{done === "reply" ? <Check size={12} /> : <Copy size={12} />}
					{done === "reply" ? "Copied" : "Copy reply"}
				</button>
			)}
			<button
				type="button"
				className="tr-turn-btn"
				data-copied={done === "share" ? "" : undefined}
				onClick={() => void share()}
			>
				{done === "share" ? <Check size={12} /> : <Share2 size={12} />}
				{done === "share" ? "Copied" : "Share"}
			</button>
			{onChanges && (
				<button type="button" className="tr-turn-btn" onClick={onChanges}>
					<FileDiff size={12} />
					Changes
				</button>
			)}
		</div>
	);
}

/** Which model gave a reply when it was not the session's (a per-prompt choice or a fallback). */
function ModelNote({ model }: { model: string }): ReactNode {
	return <div className="tr-model">Answered by {model}</div>;
}

interface EntryRowProps {
	entry: SessionEntry;
	results: ReadonlyMap<string, ToolResultMessage>;
	active: ReadonlyMap<string, ActiveTool>;
	host?: ToolRenderHost;
	onEdit?: (entryId: string) => void;
	onChanges?: (entryId: string) => void;
	/** Model id of a reply a model other than the session's gave. */
	answeredBy?: string;
}

/** Re-render only when the entry itself or one of its tool pairings changed. */
function entryRowEqual(prev: EntryRowProps, next: EntryRowProps): boolean {
	if (
		prev.entry !== next.entry ||
		prev.host !== next.host ||
		prev.onEdit !== next.onEdit ||
		prev.onChanges !== next.onChanges ||
		prev.answeredBy !== next.answeredBy
	) {
		return false;
	}
	const e = next.entry;
	if (e.type !== "message" || e.message.role !== "assistant") return true;
	for (const block of e.message.content) {
		if (block.type !== "toolCall") continue;
		if (prev.results.get(block.id) !== next.results.get(block.id)) return false;
		if (prev.active.get(block.id) !== next.active.get(block.id)) return false;
	}
	return true;
}

const EntryRow = memo(function EntryRow({
	entry,
	results,
	active,
	host,
	onEdit,
	onChanges,
	answeredBy,
}: EntryRowProps): ReactNode {
	const compaction = compactionEntryLabel(entry, portableCompactionSymbols);
	if (compaction && !(entry.type === "custom_message" && entry.customType === "handoff")) {
		if (entry.type === "custom_message" && !entry.display) return null;
		let label = compaction;
		let title = entry.timestamp;
		if (entry.type === "compaction") {
			title = entry.shortSummary ?? entry.summary;
			const after = entry.tokensAfter === undefined ? "" : ` → ${fmtTokens(entry.tokensAfter)}`;
			label += ` · ${fmtTokens(entry.tokensBefore)}${after} tokens`;
			if (entry.warning) label += ` · ${entry.warning}`;
		}
		return (
			<div className="tr-divider" title={title}>
				<span>
					{label} <BlockTime />
				</span>
			</div>
		);
	}
	switch (entry.type) {
		case "message": {
			const msg = entry.message;
			switch (msg.role) {
				case "user":
					return (
						<Row kind="user" gutter="" entryId={entry.id} blockIds={[entry.id]}>
							<BlockShell
								id={entry.id}
								kind="prompt"
								label="host"
								title={entry.timestamp}
								extra={
									(onEdit || onChanges) &&
									!msg.synthetic && <PromptActions entryId={entry.id} onEdit={onEdit} onChanges={onChanges} />
								}
							>
								<MsgContent content={msg.content} />
							</BlockShell>
						</Row>
					);
				case "assistant":
					return (
						<Row
							kind="assistant"
							gutter="agent"
							title={entry.timestamp}
							entryId={entry.id}
							blockIds={assistantBlockIds(entry.id, msg)}
						>
							<AssistantBody
								message={msg}
								entryId={entry.id}
								results={results}
								active={active}
								pending={false}
								host={host}
							/>
							{answeredBy && <ModelNote model={answeredBy} />}
						</Row>
					);
				default:
					// toolResult entries are consumed via pairing; developer & unknown roles skipped
					return null;
			}
		}
		case "custom_message": {
			if (entry.customType === "collab-prompt") {
				const details = entry.details;
				const from =
					details !== null &&
					typeof details === "object" &&
					typeof (details as Record<string, unknown>).from === "string"
						? ((details as Record<string, unknown>).from as string)
						: "guest";
				return (
					<Row kind="user" gutter="" entryId={entry.id} blockIds={[entry.id]}>
						<BlockShell
							id={entry.id}
							kind="prompt"
							label={<span className="tr-badge">{from}</span>}
							title={entry.timestamp}
							extra={
								(onEdit || onChanges) && (
									<PromptActions entryId={entry.id} onEdit={onEdit} onChanges={onChanges} />
								)
							}
						>
							<MsgContent content={entry.content} />
						</BlockShell>
					</Row>
				);
			}
			if (entry.customType === ASYNC_RESULT_TYPE) return <AsyncResultRow entry={entry} />;
			if (!entry.display) return null;
			if (entry.customType === ADVISOR_TYPE) return <AdvisorRow entry={entry} />;
			if (entry.customType === ASYNC_NOTIFY_TYPE) return <AsyncNotifyRow entry={entry} />;
			if (isAgentMessageType(entry.customType)) return <AgentMessageRow entry={entry} />;
			if (entry.customType === PROVIDER_REFUSAL_NOTICE_TYPE) return <RefusalRow entry={entry} />;
			if (entry.customType === STAKES_MARKER_TYPE) {
				return (
					<Row kind="custom" gutter="" title={entry.timestamp} entryId={entry.id}>
						<div className="tr-stakes">
							<ShieldAlert size={14} aria-hidden="true" />
							<span>{contentMarkdown(entry.content)}</span>
							<BlockTime />
						</div>
					</Row>
				);
			}
			return <CustomRow entry={entry} label={compaction ?? undefined} />;
		}
		case "branch_summary":
			return (
				<div className="tr-divider" title={entry.summary}>
					<span>
						Branch summary <BlockTime />
					</span>
				</div>
			);
		case "model_change":
			return (
				<div className="tr-divider tr-divider--marker" title={entry.timestamp}>
					<span>
						Model changed to <span className="tr-marker">{entry.model}</span> <BlockTime />
					</span>
				</div>
			);
		case "reset_boundary":
			return (
				<div className="tr-divider tr-divider--marker" title={entry.timestamp}>
					<span>
						Context cleared <span className="tr-marker">· the agent starts fresh from here</span> <BlockTime />
					</span>
				</div>
			);
		case "thinking_level_change":
			return (
				<div className="tr-divider tr-divider--marker" title={entry.timestamp}>
					<span>
						Thinking level set to <span className="tr-marker">{entry.thinkingLevel ?? "off"}</span> <BlockTime />
					</span>
				</div>
			);
		default:
			// unknown entry types from newer hosts — skip tolerantly
			return null;
	}
}, entryRowEqual);

const MAX_RUN_NAMES = 3;
const NO_IDS: ReadonlySet<string> = new Set();

/**
 * A folded run of tool calls: one line ("ran 7 tools · bash, edit, read", or the
 * running call's intent) that expands to the normal cards.
 */
function ToolRun({
	calls,
	results,
	active,
	host,
}: {
	calls: readonly ChatToolCall[];
	results: ReadonlyMap<string, ToolResultMessage>;
	active: ReadonlyMap<string, ActiveTool>;
	host?: ToolRenderHost;
}): ReactNode {
	const [open, setOpen] = useState(false);
	const isRunning = (call: ChatToolCall): boolean => !results.has(call.id) && (active.has(call.id) || call.pending);
	const running = calls.findLast(isRunning);
	let failed = 0;
	const names: string[] = [];
	for (const call of calls) {
		if (results.get(call.id)?.isError) failed++;
		if (!names.includes(call.name)) names.push(call.name);
	}
	const shown =
		names.slice(0, MAX_RUN_NAMES).join(", ") +
		(names.length > MAX_RUN_NAMES ? ` +${names.length - MAX_RUN_NAMES}` : "");
	const intent = running ? (active.get(running.id)?.intent ?? running.intent) : undefined;
	return (
		<div className={`tr-run${running ? " tr-run--live" : ""}`}>
			<button type="button" className="tr-run-head" onClick={() => setOpen(v => !v)} aria-expanded={open}>
				<ChevronRight size={12} className={`tr-chev${open ? " tr-chev--open" : ""}`} />
				{running ? (
					<span className="tr-run-label">
						<span className="tr-run-tool">{running.name}</span>
						{intent ? ` · ${intent}` : "…"}
					</span>
				) : (
					<span className="tr-run-label">
						ran {calls.length} tool{calls.length === 1 ? "" : "s"}
						<span className="tr-run-names"> · {shown}</span>
					</span>
				)}
				{failed > 0 && <span className="tr-run-failed">{failed} failed</span>}
				<BlockTime />
			</button>
			{open &&
				calls.map(call => {
					const act = active.get(call.id);
					return (
						<div key={call.id} className="tr-run-call">
							<BlockTimeContext.Provider value={call.at}>
								<BlockTime />
							</BlockTimeContext.Provider>
							<ToolCard
								toolCallId={call.id}
								name={call.name}
								intent={call.intent ?? act?.intent}
								args={act?.args ?? call.args}
								result={results.get(call.id)}
								host={host}
								running={isRunning(call)}
								partialResult={act?.partialResult}
							/>
						</div>
					);
				})}
		</div>
	);
}

function ChatRow({
	item,
	results,
	active,
	host,
	onEdit,
	onChanges,
	otherModels,
}: {
	item: ChatItem;
	results: ReadonlyMap<string, ToolResultMessage>;
	active: ReadonlyMap<string, ActiveTool>;
	host?: ToolRenderHost;
	onEdit?: (entryId: string) => void;
	onChanges?: (entryId: string) => void;
	/** Assistant entries a model other than the session's answered. */
	otherModels: ReadonlyMap<string, string>;
}): ReactNode {
	switch (item.kind) {
		case "entry":
			return (
				<BlockTimeContext.Provider value={item.entry.timestamp}>
					<EntryRow
						entry={item.entry}
						results={results}
						active={active}
						host={host}
						onEdit={onEdit}
						onChanges={onChanges}
						answeredBy={otherModels.get(item.entry.id)}
					/>
				</BlockTimeContext.Provider>
			);
		case "text": {
			const answeredBy = item.entryId === null ? undefined : otherModels.get(item.entryId);
			return (
				<Row
					kind="assistant"
					gutter={item.lead ? "agent" : ""}
					entryId={item.entryId ?? undefined}
					blockIds={item.entryId === null ? undefined : [item.key]}
				>
					<BlockTimeContext.Provider value={item.at}>
						<BlockShell id={item.entryId === null ? null : item.key} kind="reply">
							{item.pending ? <StreamingMarkdown text={item.text} /> : <Markdown text={item.text} />}
						</BlockShell>
					</BlockTimeContext.Provider>
					{answeredBy && <ModelNote model={answeredBy} />}
				</Row>
			);
		}
		case "tools":
			return (
				<Row
					kind="assistant"
					gutter={item.lead ? "agent" : ""}
					entryId={item.entryId ?? undefined}
					alsoEntries={item.entryIds}
					blockIds={item.entryId === null ? undefined : [item.key]}
				>
					<BlockTimeContext.Provider value={item.calls[0]?.at ?? null}>
						<BlockShell id={item.entryId === null ? null : item.key} kind="run">
							<ToolRun calls={item.calls} results={results} active={active} host={host} />
						</BlockShell>
					</BlockTimeContext.Provider>
				</Row>
			);
		case "stop":
			return (
				<Row kind="assistant" gutter="">
					<div className="tr-stop">
						<span className={`tr-chip ${item.stopReason === "error" ? "tr-chip--err" : "tr-chip--warn"}`}>
							{item.stopReason}
						</span>
						{item.errorMessage && <span className="tr-stop-msg">{item.errorMessage}</span>}
						<BlockTimeContext.Provider value={item.at}>
							<BlockTime />
						</BlockTimeContext.Provider>
					</div>
				</Row>
			);
	}
}

/**
 * Rows mounted at the tail. Large sessions carry thousands of entries; mounting
 * all of them makes every streamed token re-reconcile and re-lay-out the whole
 * transcript. Older rows mount a window at a time from the top.
 */
const WINDOW = 100;
/** Distance from the top (px) at which scrolling up mounts the previous window. */
const EARLIER_TRIGGER_PX = 200;

/**
 * Paint every visible occurrence of `query` with the CSS Custom Highlight API
 * (no DOM mutation, so React-owned and Markdown HTML stay untouched), the ones
 * inside `current` in a stronger tone. No-op where the API is missing.
 */
function paintSearch(root: HTMLElement, query: string, current: Element | null): void {
	const registry = typeof CSS !== "undefined" ? CSS.highlights : undefined;
	if (!registry || typeof Highlight === "undefined") return;
	registry.delete("tr-search");
	registry.delete("tr-search-current");
	const needle = query.trim().toLowerCase();
	if (!needle) return;
	const others: Range[] = [];
	const inCurrent: Range[] = [];
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
		const text = (node.textContent ?? "").toLowerCase();
		for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) {
			const range = document.createRange();
			range.setStart(node, at);
			range.setEnd(node, at + needle.length);
			(current?.contains(node) ? inCurrent : others).push(range);
		}
	}
	registry.set("tr-search", new Highlight(...others));
	registry.set("tr-search-current", new Highlight(...inCurrent));
}

export function Transcript(props: TranscriptProps): ReactNode {
	const {
		entries,
		stream,
		streamDone,
		activeTools,
		working,
		compact,
		chat,
		host,
		phase,
		search,
		newSince,
		newSeen,
		onNewSeen,
		onTail,
		queued,
		onCancelQueued,
		onEditPrompt,
		onTurnChanges,
		trimmed,
		cleared,
		earlier,
		sessionModel,
		onSendToAgent,
		hide,
	} = props;

	// null follows the tail. A number pins the first mounted entry while the
	// reader is scrolled away from the bottom, so appended entries never
	// unmount rows above the reader and shift the page under them.
	const [pinnedStart, setPinnedStart] = useState<number | null>(null);
	// Entries the host held back for the start of a long session land in front of the first one held: a
	// pinned window moves past them so the same rows stay mounted (a window that follows the tail needs no
	// move), and one whose entries were replaced (another session) falls back to the tail.
	const [firstId, setFirstId] = useState(entries[0]?.id);
	if (entries[0]?.id !== firstId) {
		setFirstId(entries[0]?.id);
		if (pinnedStart !== null) {
			const moved = firstId === undefined ? -1 : entries.findIndex(entry => entry.id === firstId);
			setPinnedStart(moved > 0 ? pinnedStart + moved : null);
		}
	}
	/** First entry that may mount: past the hidden turns when the transcript is trimmed, and past a folded `/clear`. */
	const floor = Math.max(trimmed?.from ?? 0, cleared?.from ?? 0);
	const tailStart = Math.max(floor, entries.length - WINDOW);
	const start = pinnedStart === null ? tailStart : Math.max(floor, Math.min(pinnedStart, tailStart));
	const visible = useMemo(() => entries.slice(start), [entries, start]);
	// A reply's link to a file on the host (`[ROADMAP.md](ROADMAP.md)`, `src/a.ts:42`) opens it in the session's viewer
	// or editor; an image it embeds by its path (`<img src="docs/arch.png">`) is read from the session's folder, an HTML
	// page by its path is previewed in a sandboxed frame, and `agent://<id>` chips show the session's agents live.
	const fleet = useMarkdownFleet(host);
	const markdownFiles = useMemo<MarkdownFileAccess>(() => {
		const open = host?.openFile;
		const read = host?.readImage;
		const readPage = host?.readPage;
		return {
			fleet,
			readPage:
				readPage &&
				(href => {
					const path = linkedFilePath(href);
					return path === null ? Promise.resolve(null) : readPage(path);
				}),
			open:
				open &&
				((href, line) => {
					const path = linkedFilePath(href);
					if (path !== null) open(path, line);
				}),
			readImage:
				read &&
				(href => {
					const path = linkedFilePath(href);
					return path === null ? Promise.resolve(null) : read(path);
				}),
		};
	}, [host, fleet]);
	const otherModels = useMemo(() => answeredByOtherModel(entries, sessionModel), [entries, sessionModel]);

	// A tool result always follows its call, so visible rows only pair with visible results.
	const results = useMemo(() => toolResults(visible), [visible]);

	const rootRef = useRef<HTMLDivElement | null>(null);
	const lockRef = useRef(true);
	/** Scrolled away from the tail: offers the jump-to-latest button. */
	const [away, setAway] = useState(false);
	/**
	 * A row on screen and its offset from the viewport top, captured before
	 * mounting earlier rows. Restoring against the row, not the total height
	 * delta, stays exact when the same commit also appends live entries. `entry`
	 * finds the row again when it remounted under a new key.
	 */
	const prependRef = useRef<{ anchor: Element; entry: string | null; offset: number } | null>(null);
	/** Where the last scroll event left the view: tells the reader scrolling up from the tail being followed. */
	const lastTopRef = useRef(0);
	/**
	 * The scrollTop this component set while re-laying out the window. Its scroll
	 * event is not the reader's: right after earlier rows mount, a short tail window
	 * can leave the restored position within the lock distance of the bottom, and
	 * taking that for "back at the tail" trimmed the rows again, which put the view
	 * near the top and mounted them again, in a loop.
	 */
	const ownTopRef = useRef<number | null>(null);

	/**
	 * Follow the tail while bottom-locked. The scroll event this raises is not the reader's: rows
	 * can grow again before it is delivered (a diagram finishing its render), and measured against
	 * the grown content it would read as scrolling away and release the lock.
	 */
	const follow = (force = false): void => {
		const el = rootRef.current;
		if (el === null) return;
		const before = el.scrollTop;
		followTranscriptTail(el, lockRef, force);
		if (lockRef.current && el.scrollTop !== before) ownTopRef.current = el.scrollTop;
	};

	// Follow the tail while bottom-locked; releasing/re-arming happens in onScroll.
	useEffect(() => {
		follow();
	}, [entries, stream, activeTools, working, queued]);

	// A shrinking viewport (mobile keyboard, rotation, composer growth) keeps a
	// bottom-locked reader on the latest message instead of stranding them mid-scroll.
	// So does a row that grows after it mounted (a diagram that finishes rendering, an image that loads).
	useEffect(() => {
		const el = rootRef.current;
		if (el === null || typeof ResizeObserver === "undefined") return;
		const resize = new ResizeObserver(() => follow());
		resize.observe(el);
		for (const child of el.children) resize.observe(child);
		const mounts = new MutationObserver(records => {
			for (const record of records) {
				for (const node of record.addedNodes) {
					if (node instanceof Element) resize.observe(node);
				}
			}
		});
		mounts.observe(el, { childList: true });
		return () => {
			resize.disconnect();
			mounts.disconnect();
		};
	}, []);

	// A `live` transition (initial connect or reconnect) jumps to the latest message
	// regardless of the prior scroll position. Absent for the agent drawer's compact transcript.
	useEffect(() => {
		if (phase !== "live") return;
		setPinnedStart(null);
		follow(true);
	}, [phase]);

	// Keep the reader's content in place when earlier rows mount above it, and on
	// the latest message when rows above are trimmed at the tail.
	useLayoutEffect(() => {
		const el = rootRef.current;
		if (el === null) return;
		const before = prependRef.current;
		prependRef.current = null;
		if (before !== null) {
			const anchor = before.anchor.isConnected
				? before.anchor
				: before.entry === null
					? null
					: el.querySelector(`[data-entry="${CSS.escape(before.entry)}"]`);
			if (anchor === null) return;
			el.scrollTop += toLayout(anchor.getBoundingClientRect().top - el.getBoundingClientRect().top) - before.offset;
		} else if (lockRef.current) {
			el.scrollTop = el.scrollHeight;
		} else {
			return;
		}
		ownTopRef.current = el.scrollTop;
	}, [start]);

	const showEarlier = (): void => {
		const el = rootRef.current;
		if (el === null || start <= floor || prependRef.current !== null) return;
		prependRef.current = scrollAnchor(el);
		// Reading back: new entries must not pull the view to the bottom, even when the
		// restored position lands within the lock distance of it.
		lockRef.current = false;
		setPinnedStart(Math.max(floor, start - WINDOW));
	};

	const showEarlierRef = useRef(showEarlier);
	showEarlierRef.current = showEarlier;
	// Fetches the next page of history the host held back, then mounts its newest rows above the reader.
	const loadRemote = async (): Promise<void> => {
		if (earlier === undefined || earlier.loading) return;
		lockRef.current = false;
		setPinnedStart(start);
		const loaded = await earlier.onLoad();
		if (loaded > 0) setTimeout(() => showEarlierRef.current(), 0);
	};

	// Revealing hidden turns keeps the mounted rows: *show earlier* then takes over.
	const showAll = (): void => {
		lockRef.current = false;
		setPinnedStart(start);
		trimmed?.onShowAll();
	};

	// Unfolding what `/clear` cut: the window before the boundary mounts above the reader's place.
	const showCleared = (): void => {
		const el = rootRef.current;
		if (el === null || cleared === undefined) return;
		prependRef.current = scrollAnchor(el);
		lockRef.current = false;
		const newFloor = trimmed?.from ?? 0;
		setPinnedStart(Math.max(newFloor, start - WINDOW));
		cleared.onShow();
	};

	/** Unfold whatever hides entry `index` so it can mount. */
	const reveal = (index: number): void => {
		if (trimmed !== undefined && index < trimmed.from) trimmed.onShowAll();
		if (cleared !== undefined && index < cleared.from) cleared.onShow();
	};

	// Tool calls committed anywhere in the session: rescanned when entries change,
	// not per streaming token or tool output update.
	const committedToolIds = useMemo(() => {
		const ids = new Set<string>();
		for (const entry of entries) {
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			for (const block of entry.message.content) {
				if (block.type === "toolCall") ids.add(block.id);
			}
		}
		return ids;
	}, [entries]);

	// Active tools not already represented as toolCall blocks in committed rows or the stream ghost.
	const tailTools = useMemo(() => {
		const tail: ActiveTool[] = [];
		for (const tool of activeTools.values()) {
			if (committedToolIds.has(tool.toolCallId)) continue;
			if (stream?.content.some(block => block.type === "toolCall" && block.id === tool.toolCallId)) continue;
			tail.push(tool);
		}
		return tail;
	}, [committedToolIds, stream, activeTools]);

	const agentMessages = useAgentMessagesInChat();
	const chatItems = useMemo(
		() => (chat ? buildChatItems(visible, stream, streamDone, tailTools, agentMessages) : null),
		[chat, visible, stream, streamDone, tailTools, agentMessages],
	);

	// Edit action: a stable callback so memoized rows re-render only when editing turns on or off.
	const editRef = useRef(onEditPrompt);
	editRef.current = onEditPrompt;
	const canEdit = onEditPrompt !== undefined && compact !== true;
	const onEdit = useMemo(() => (canEdit ? (entryId: string) => editRef.current?.(entryId) : undefined), [canEdit]);
	// Changes action: the same, for hosts that can say what a turn changed.
	const changesRef = useRef(onTurnChanges);
	changesRef.current = onTurnChanges;
	const canChanges = onTurnChanges !== undefined && compact !== true;
	const onChanges = useMemo(
		() => (canChanges ? (entryId: string) => changesRef.current?.(entryId) : undefined),
		[canChanges],
	);

	// The blocks the view renders, in order, for selecting and copying. Chat items are built here without
	// the live stream, so token updates do not churn the list.
	const blockItems = useMemo(
		() => (chat ? buildChatItems(visible, null, true, [], agentMessages) : null),
		[chat, visible, agentMessages],
	);
	const allBlocks = useMemo(
		() => (blockItems === null ? buildBlocks(visible, results) : buildChatBlocks(blockItems, results)),
		[blockItems, visible, results],
	);

	// Hidden messages: runs of adjacent hidden blocks fold into one marker, which shows them in place (dimmed) on request.
	const canHide = hide !== undefined;
	const hiddenIds = hide?.hidden ?? NO_IDS;
	const showingHidden = hide?.showing === true;
	const slots = useMemo(() => hiddenSlots(allBlocks, hiddenIds), [allBlocks, hiddenIds]);
	/** Hidden blocks the reader showed in place. */
	const [revealed, setRevealed] = useState<ReadonlySet<string>>(NO_IDS);
	const hideRef = useRef(hide);
	hideRef.current = hide;
	const hideView = useMemo<HideView | null>(() => {
		if (!canHide) return null;
		const groupBlocks = (group: string): Block[] => allBlocks.filter(block => slots.get(block.id)?.group === group);
		return {
			slots,
			isRevealed: id => showingHidden || revealed.has(id),
			toggle: group => {
				const ids = groupBlocks(group).map(block => block.id);
				setRevealed(current => {
					const next = new Set(current);
					const open = ids.every(id => next.has(id));
					for (const id of ids) {
						if (open) next.delete(id);
						else next.add(id);
					}
					return next;
				});
			},
			unhideGroup: group => hideRef.current?.unhide(groupBlocks(group).flatMap(memberIds)),
		};
	}, [canHide, slots, showingHidden, revealed, allBlocks]);
	const blocks = useMemo(
		() =>
			hideView === null
				? allBlocks
				: allBlocks.filter(block => !slots.has(block.id) || hideView.isRevealed(block.id)),
		[allBlocks, hideView, slots],
	);
	/** Blocks with a call still running (or one the agent is yet to answer while it works): they cannot be hidden. */
	const liveBlocks = useMemo(() => {
		const live = new Set<string>();
		for (const block of allBlocks) {
			if (block.kind !== "tool" && block.kind !== "run") continue;
			const tools = block.kind === "tool" ? [block] : block.tools;
			if (tools.some(tool => tool.result === undefined && (working || activeTools.has(tool.id)))) live.add(block.id);
		}
		return live;
	}, [allBlocks, activeTools, working]);
	const hideArgs = useMemo<HideArgs | undefined>(
		() =>
			hideView === null
				? undefined
				: {
						all: allBlocks,
						view: hideView,
						live: liveBlocks,
						hide: (ids, count) => {
							setRevealed(NO_IDS);
							hideRef.current?.hide(ids, count);
						},
						unhide: ids => hideRef.current?.unhide(ids),
					},
		[allBlocks, hideView, liveBlocks],
	);
	const blockUi = useBlocks({
		blocks,
		rootRef,
		active: activeTools,
		compact: compact === true,
		onSendToAgent,
		onEdit,
		onChanges,
		openFile: host?.openFile,
		hide: hideArgs,
	});

	// Where each turn's agent work ends, for the copy/share row. Computed over all
	// entries, so a turn whose start is above the mounted window still copies whole.
	const turnPlan = useMemo(() => {
		const turns: PlannedTurn[] =
			compact === true
				? []
				: turnRanges(entries).map(range => ({ ...range, agent: false, reply: false, endId: null }));
		const byEntry: Record<string, number> = {};
		const endOf: Record<string, number> = {};
		turns.forEach((turn, t) => {
			for (let i = turn.from; i < turn.to; i++) {
				const entry = entries[i]!;
				byEntry[entry.id] = t;
				if (entry.type !== "message" || entry.message.role !== "assistant") continue;
				turn.agent = true;
				turn.endId = entry.id;
				if (entry.message.content.some(block => block.type === "text" && block.text.trim())) turn.reply = true;
			}
			if (turn.endId !== null) endOf[turn.endId] = t;
		});
		return { turns, byEntry, endOf };
	}, [entries, compact]);
	/** In the chat view, the last agent item of each turn (item index → turn). */
	const chatTurnEnds = useMemo(() => {
		const lastItem: Record<number, number> = {};
		chatItems?.forEach((item, i) => {
			if (item.kind === "entry") return;
			const id = item.kind === "tools" ? (item.entryIds.at(-1) ?? item.entryId) : item.entryId;
			if (id !== null && Object.hasOwn(turnPlan.byEntry, id)) lastItem[turnPlan.byEntry[id]!] = i;
		});
		const ends: Record<number, number> = {};
		for (const [turn, i] of Object.entries(lastItem)) ends[i] = Number(turn);
		return ends;
	}, [chatItems, turnPlan]);
	const finished = !working && stream === null;
	/** Turns whose agent blocks are all hidden: no copy or share row for what is not on screen. */
	const turnsOut = useMemo(() => {
		const withAgent = new Set<number>();
		const shownAgent = new Set<number>();
		const onScreen = new Set(blocks.map(block => block.id));
		for (const block of allBlocks) {
			if (block.kind === "prompt" || block.entryId === null || !Object.hasOwn(turnPlan.byEntry, block.entryId))
				continue;
			const t = turnPlan.byEntry[block.entryId]!;
			withAgent.add(t);
			if (onScreen.has(block.id)) shownAgent.add(t);
		}
		return new Set([...withAgent].filter(t => !shownAgent.has(t)));
	}, [allBlocks, blocks, turnPlan]);
	/** The action row for turn `t`, once its agent work is done. */
	const turnActions = (t: number | undefined): ReactNode => {
		const turn = t === undefined ? undefined : turnPlan.turns[t];
		if (turn === undefined || !turn.agent || turnsOut.has(t!)) return null;
		if (t === turnPlan.turns.length - 1 && !finished) return null;
		const promptId = entries[turn.from]?.id;
		return (
			<TurnActions
				entries={entries}
				turn={turn}
				hidden={showingHidden ? NO_IDS : hiddenIds}
				onChanges={onChanges !== undefined && promptId !== undefined ? () => onChanges(promptId) : undefined}
			/>
		);
	};

	// Find-in-session: mount the target's window if it is above it, then center it
	// once per target (new entries repaint the highlights but never re-scroll).
	const searchable = search !== undefined;
	const searchQuery = search?.query ?? "";
	const searchTarget = search?.target ?? null;
	const scrolledToRef = useRef<string | null>(null);
	useLayoutEffect(() => {
		const el = rootRef.current;
		if (el === null || !searchable) return;
		const row =
			searchTarget === null
				? null
				: el.querySelector(
						`[data-entry="${CSS.escape(searchTarget)}"], [data-entries~="${CSS.escape(searchTarget)}"]`,
					);
		if (searchTarget !== null && row === null) {
			const index = entries.findIndex(entry => entry.id === searchTarget);
			if (index >= 0 && index < start) {
				lockRef.current = false;
				reveal(index);
				setPinnedStart(index);
			}
		} else if (row !== null && scrolledToRef.current !== `${searchTarget}:${chat}`) {
			scrolledToRef.current = `${searchTarget}:${chat}`;
			row.scrollIntoView({ block: "center" });
			// A match near the tail stays tail-following; one above it holds the reader there.
			updateTranscriptTailLock(el, lockRef);
			setAway(!lockRef.current);
		}
		if (searchTarget === null) scrolledToRef.current = null;
		paintSearch(el, searchQuery, row);
	}, [searchable, searchQuery, searchTarget, start, chat, entries]);
	useEffect(() => {
		if (searchable) return () => paintSearch(document.body, "", null);
	}, [searchable]);

	const jumpToLatest = (): void => {
		const el = rootRef.current;
		if (el === null) return;
		setPinnedStart(null);
		setAway(false);
		follow(true);
	};

	// Keys for this transcript: jump to the latest message, copy the last reply, edit the last prompt.
	// They act on the pane the reader last touched, and the agent drawer's compact transcript leaves them out.
	const keysRef = useRef({ blocks, jumpToLatest, copyBlock: blockUi.copyBlock, onEdit });
	keysRef.current = { blocks, jumpToLatest, copyBlock: blockUi.copyBlock, onEdit };
	useEffect(() => {
		if (compact === true) return;
		const onKey = (e: KeyboardEvent): void => {
			const root = rootRef.current;
			if (e.isComposing || e.defaultPrevented || root === null || document.querySelector('[role="dialog"]') !== null)
				return;
			if ((root.closest("[data-pane]")?.getAttribute("data-pane") ?? "main") !== focusedPane()) return;
			const current = keysRef.current;
			if (shortcutFires("jumpLatest", e, e.target, IS_MAC)) {
				e.preventDefault();
				current.jumpToLatest();
			} else if (shortcutFires("copyReply", e, e.target, IS_MAC)) {
				const reply = current.blocks.findLast(block => block.kind === "reply");
				if (reply === undefined) return;
				e.preventDefault();
				current.copyBlock(reply.id);
			} else if (shortcutFires("editPrompt", e, e.target, IS_MAC)) {
				const prompt = current.blocks.findLast(block => block.kind === "prompt" && block.editable);
				if (prompt === undefined || current.onEdit === undefined) return;
				e.preventDefault();
				current.onEdit(prompt.entryId ?? prompt.id);
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [compact]);

	// "New since you left": the divider sits before the first new row that renders.
	// When that entry is above the mounted window, the divider waits for the window to reach it.
	const dividerAt = useMemo(() => {
		if (newSince === undefined) return -1;
		const at =
			chatItems !== null
				? chatItems.findIndex(item =>
						newSince.ids.has(item.kind === "entry" ? item.entry.id : (item.entryId ?? "")),
					)
				: visible.findIndex(entry => newSince.ids.has(entry.id));
		if (at === 0 && start > 0 && newSince.ids.has(entries[start - 1]?.id ?? "")) return -1;
		return at;
	}, [newSince, chatItems, visible, start, entries]);

	const dividerInView = (): boolean => {
		const el = rootRef.current;
		const divider = el?.querySelector("[data-new-divider]");
		if (!el || !divider) return false;
		const root = el.getBoundingClientRect();
		const rect = divider.getBoundingClientRect();
		return rect.bottom > root.top && rect.top < root.bottom;
	};
	const pillActive = newSince !== undefined && newSeen !== true;
	/** Set while waiting for the mounted window to reach an off-window divider. */
	const scrollToNewRef = useRef(false);
	const scrollToDivider = (el: HTMLElement): void => {
		el.querySelector("[data-new-divider]")?.scrollIntoView({ block: "start" });
		updateTranscriptTailLock(el, lockRef);
		setAway(!lockRef.current);
		onNewSeen?.();
	};
	useLayoutEffect(() => {
		const el = rootRef.current;
		if (el === null || dividerAt < 0) return;
		if (scrollToNewRef.current) {
			scrollToNewRef.current = false;
			scrollToDivider(el);
		} else if (pillActive && dividerInView()) {
			onNewSeen?.();
		}
	}, [dividerAt, pillActive, onNewSeen, away, entries, chat]);

	const jumpToNew = (): void => {
		const el = rootRef.current;
		if (el === null || newSince === undefined) return;
		if (dividerAt >= 0) {
			scrollToDivider(el);
			return;
		}
		const index = entries.findIndex(entry => newSince.ids.has(entry.id));
		if (index < 0) return;
		lockRef.current = false;
		scrollToNewRef.current = true;
		reveal(index);
		setPinnedStart(index);
	};

	// The newest entry the reader has seen: only while they sit at the tail of a visible page.
	useEffect(() => {
		if (onTail === undefined || phase !== "live") return;
		const report = (): void => {
			const last = entries.at(-1);
			if (last !== undefined && lockRef.current && document.visibilityState === "visible") onTail(last.id);
		};
		report();
		document.addEventListener("visibilitychange", report);
		return () => document.removeEventListener("visibilitychange", report);
	}, [entries, phase, onTail, away]);

	// While the snapshot downloads the banner reports progress; an empty transcript isn't "no activity".
	const settled = phase === undefined || phase === "live";
	// Chat view hides thinking: say something until reply text or a tool shows up.
	const quietTurn =
		working &&
		activeTools.size === 0 &&
		(stream === null || (chat === true && !stream.content.some(b => b.type === "text" || b.type === "toolCall")));
	return (
		<div
			ref={rootRef}
			className={`tr-root${compact === true ? " tr-root--compact" : ""}`}
			{...blockUi.rootProps}
			onScroll={() => {
				blockUi.cancelPress();
				const el = rootRef.current;
				if (el === null) return;
				const top = el.scrollTop;
				const up = top < lastTopRef.current;
				lastTopRef.current = top;
				const own = ownTopRef.current !== null && Math.abs(top - ownTopRef.current) < 1;
				ownTopRef.current = null;
				if (own) return;
				updateTranscriptTailLock(el, lockRef);
				if (away === lockRef.current) setAway(!lockRef.current);
				// Back at the bottom: drop the pin so the window trims to the tail again.
				if (lockRef.current) {
					if (pinnedStart !== null) setPinnedStart(null);
				} else if (pinnedStart === null) {
					setPinnedStart(start);
				}
				// Only the reader heading up mounts earlier rows. Following the tail of a
				// short window also sits near the top, and a taller viewport (the keyboard
				// closing, the composer shrinking) clamps the view upward to the bottom.
				const atBottom = el.scrollHeight - el.clientHeight - top < 1;
				if (top <= EARLIER_TRIGGER_PX && (!lockRef.current || (up && !atBottom))) showEarlier();
				if (pillActive && dividerInView()) onNewSeen?.();
			}}
		>
			<BlocksContext.Provider value={blockUi.context}>
				<MarkdownFiles.Provider value={markdownFiles}>
					{settled && entries.length === 0 && stream === null && !working && (
						<div className="tr-empty">No activity yet</div>
					)}
					{start > floor && (
						<button type="button" className="tr-earlier" onClick={showEarlier}>
							Show {(start - floor).toLocaleString("en-US")} earlier {start - floor === 1 ? "entry" : "entries"}
						</button>
					)}
					{start === floor && floor === 0 && earlier !== undefined && (
						<div className="tr-trimmed">
							<span>
								{earlier.omitted.toLocaleString("en-US")} earlier {earlier.omitted === 1 ? "entry" : "entries"}{" "}
								not loaded
							</span>
							<button
								type="button"
								className="tr-trimmed-show"
								disabled={earlier.loading}
								onClick={() => void loadRemote()}
							>
								{earlier.loading ? "Loading…" : "Load earlier"}
							</button>
						</div>
					)}
					{start === floor && cleared !== undefined && cleared.from > (trimmed?.from ?? 0) && (
						<div className="tr-trimmed">
							<span>
								{cleared.hiddenMessages.toLocaleString("en-US")} earlier message
								{cleared.hiddenMessages === 1 ? "" : "s"}, before /clear
							</span>
							<button type="button" className="tr-trimmed-show" onClick={showCleared}>
								Show
							</button>
						</div>
					)}
					{start === floor &&
						trimmed !== undefined &&
						trimmed.hiddenTurns > 0 &&
						trimmed.from >= (cleared?.from ?? 0) && (
							<div className="tr-trimmed">
								<span>
									{trimmed.hiddenTurns.toLocaleString("en-US")} earlier turn
									{trimmed.hiddenTurns === 1 ? "" : "s"} hidden on this device
								</span>
								<button type="button" className="tr-trimmed-show" onClick={showAll}>
									Show all
								</button>
							</div>
						)}
					{pillActive && (
						<div className="tr-new-dock">
							<button type="button" className="tr-new-pill" onClick={jumpToNew}>
								<ArrowUp size={13} /> {newSince.count} new
							</button>
						</div>
					)}
					{chatItems !== null
						? chatItems.map((item, i) => (
								<Fragment key={item.key}>
									{i === dividerAt && <NewDivider />}
									<ChatRow
										item={item}
										results={results}
										active={activeTools}
										host={host}
										onEdit={onEdit}
										onChanges={onChanges}
										otherModels={otherModels}
									/>
									{Object.hasOwn(chatTurnEnds, i) && turnActions(chatTurnEnds[i])}
								</Fragment>
							))
						: visible.map((entry, i) => (
								<Fragment key={entry.id}>
									{i === dividerAt && <NewDivider />}
									<BlockTimeContext.Provider value={entry.timestamp}>
										<EntryRow
											entry={entry}
											results={results}
											active={activeTools}
											host={host}
											onEdit={onEdit}
											onChanges={onChanges}
											answeredBy={otherModels.get(entry.id)}
										/>
									</BlockTimeContext.Provider>
									{Object.hasOwn(turnPlan.endOf, entry.id) && turnActions(turnPlan.endOf[entry.id])}
								</Fragment>
							))}
					{chatItems === null && stream !== null && (
						<Row kind="assistant" gutter="agent">
							<AssistantBody
								message={stream}
								entryId={null}
								results={results}
								active={activeTools}
								pending={!streamDone}
								host={host}
							/>
						</Row>
					)}
					{chatItems === null && tailTools.length > 0 && (
						<Row kind="assistant" gutter={stream === null ? "agent" : ""}>
							{tailTools.map(tool => (
								<BlockShell key={tool.toolCallId} id={null} kind="tool">
									<ToolCard
										toolCallId={tool.toolCallId}
										name={tool.toolName}
										intent={tool.intent}
										args={tool.args}
										running
										partialResult={tool.partialResult}
										host={host}
										framed
									/>
								</BlockShell>
							))}
						</Row>
					)}
					{quietTurn && (
						<Row kind="assistant" gutter="agent">
							<div className="tr-shimmer">Thinking…</div>
						</Row>
					)}
					{queued?.map(prompt => (
						<Row key={prompt.id} kind="user" gutter="queued">
							<div className="tr-queued">
								<div className="tr-queued-text">{prompt.text}</div>
								{prompt.images !== undefined && prompt.images.length > 0 && (
									<span className="tr-queued-meta">
										{prompt.images.length} image{prompt.images.length === 1 ? "" : "s"}
									</span>
								)}
								{prompt.model !== undefined && (
									<span className="tr-queued-meta">
										{prompt.model}
										{prompt.thinking !== undefined && ` · ${prompt.thinking}`}
									</span>
								)}
								<button
									type="button"
									className="tr-queued-cancel"
									onClick={() => onCancelQueued?.(prompt.id)}
									aria-label="Cancel queued prompt"
									title="Cancel — not sent yet"
								>
									<X size={13} />
								</button>
							</div>
						</Row>
					))}
					{away && (
						<div className="tr-jump-dock">
							<button
								type="button"
								className="tr-jump"
								onClick={jumpToLatest}
								aria-label="Jump to latest"
								title="Jump to latest"
							>
								<ArrowDown size={14} aria-hidden /> <span className="tr-jump-label">Latest</span>
							</button>
						</div>
					)}
				</MarkdownFiles.Provider>
			</BlocksContext.Provider>
			{blockUi.overlay}
		</div>
	);
}
