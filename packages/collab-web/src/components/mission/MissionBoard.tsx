import {
	Activity,
	BellRing,
	Bot,
	Check,
	ChevronRight,
	CircleHelp,
	Cpu,
	Eye,
	Laptop,
	ListChecks,
	LoaderCircle,
	Moon,
	Radar,
	Sparkles,
	SquareTerminal,
	TriangleAlert,
	Users,
	X,
	Zap,
} from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ansiClass, parseAnsi } from "../../lib/ansi";
import type { CompanionClient, PaneCapture } from "../../lib/companion";
import type { ComputerHandle } from "../../lib/computers";
import { shortenPath } from "../../lib/format";
import { type SessionSpeed, speedParts } from "../../lib/speed";
import { readJson, writeJson } from "../../lib/storage";
import {
	type ActivityLine,
	activityLine,
	agoLabel,
	bySpeed,
	collectMission,
	elapsedLabel,
	LOUD_STATES,
	QUIET_STATES,
	type MissionOrder,
	type MissionSession,
	type MissionState,
	missionCounts,
	parseMissionOrder,
	peekPosition,
	STATE_LABEL,
	summaryParts,
	summaryText,
	tailLines,
	todoSegments,
	turnStartedAt,
} from "../../lib/mission";
import { openMission, useNow } from "../../lib/mission-ui";
import type { TodoProgress } from "../../lib/session-card";
import { shortcutKeys, useOverrides } from "../../lib/shortcuts";
import { layoutRect, layoutViewport } from "../../lib/zoom";
import { PHONE_QUERY, useMedia } from "../codemap/shared";
import { AgentChip } from "../shell/AgentChip";
import { hostTitle } from "../shell/CompanionCard";
import { PaneSheet } from "../shell/PaneSheet";
import "./mission.css";

const ORDER_KEY = "omp.collab.mission-order";
const ORDERS: readonly { id: MissionOrder; label: string }[] = [
	{ id: "state", label: "By state" },
	{ id: "speed", label: "Fastest" },
];
/** How often the peek's terminal is captured, only while the peek is open and the page is visible. */
const PEEK_POLL_MS = 1_500;
/** Lines of the terminal the peek shows. */
const PEEK_LINES = 24;
/** Pointer rests this long on a tile before its peek opens (a quick pass over the grid opens nothing), and less when one is open already. */
const HOVER_OPEN_MS = 320;
const HOVER_SWITCH_MS = 90;
/** The peek stays this long after the pointer leaves, so crossing the gap to it does not close it. */
const HOVER_CLOSE_MS = 220;
/** A touch held this long on a tile opens its peek. */
const LONG_PRESS_MS = 420;
/** A finger that moves further than this is scrolling, not pressing. */
const LONG_PRESS_SLOP_PX = 10;
const PEEK_WIDTH = 480;
/** The preview's terminal never shrinks below this share of its size: past it a very wide screen is cut at the right instead. */
const MIN_TERM_SCALE = 0.35;
/** Room kept around the terminal's text in the preview. */
const TERM_PADDING_PX = 10;

/** The status light of a tile: a pulsing ring while it works, a breathing amber one when it needs you. */
export function Orb({ state }: { state: MissionState }): ReactNode {
	return (
		<span className={`ms-orb ms-orb-${state}`} aria-hidden>
			{state === "offline" ? <TriangleAlert size={13} /> : <i />}
		</span>
	);
}

/** Time since `since`, ticking once a second on the app's shared clock. */
function Elapsed({ since, className }: { since: number; className?: string }): ReactNode {
	const now = useNow();
	return <span className={className ? `ms-elapsed ${className}` : "ms-elapsed"}>{elapsedLabel(now - since)}</span>;
}

/** Ago label of a finished step, on the shared clock. */
function Ago({ at }: { at: number }): ReactNode {
	const now = useNow();
	return <span className="ms-ago">{agoLabel(now - at)}</span>;
}

const ACTIVITY_ICON: Record<ActivityLine["kind"], ReactNode> = {
	input: <BellRing size={13} />,
	tool: <Zap size={13} />,
	reply: <Sparkles size={13} />,
	todo: <ListChecks size={13} />,
	busy: <Activity size={13} />,
	background: <Activity size={13} />,
	idle: <Moon size={13} />,
	unknown: <CircleHelp size={13} />,
	offline: <TriangleAlert size={13} />,
};

/** The segmented todo bar: a segment per task (or an equal share of a long list), the current one alive while the session works. */
function TodoBar({ todo, state }: { todo: TodoProgress; state: MissionState }): ReactNode {
	const segments = todoSegments(todo);
	return (
		<div className="ms-todo" role="img" aria-label={`${todo.done} of ${todo.total} tasks done`}>
			<span className="ms-segments" data-live={state === "working" || state === "background" ? "" : undefined}>
				{segments.map((segment, i) => (
					<i key={i} className={`ms-seg ms-seg-${segment}`} />
				))}
			</span>
			<span className="ms-todo-count">
				{todo.done}/{todo.total}
			</span>
		</div>
	);
}

/** How fast the session's model has been answering, on one line that keeps its place while nothing was timed yet. */
function SpeedLine({ speed }: { speed: SessionSpeed | undefined }): ReactNode {
	return (
		<div className="ms-speed">
			{speed !== undefined &&
				speedParts(speed).map(part => (
					<span key={part.unit}>
						<b>{part.value}</b> {part.unit}
					</span>
				))}
		</div>
	);
}

interface PeekControls {
	hoverIn(key: string, tile: HTMLElement): void;
	hoverOut(): void;
	/** A tap on the peek button, or a long press: the peek opens and stays until dismissed. */
	pin(key: string, tile: HTMLElement): void;
}

interface TileProps {
	session: MissionSession;
	several: boolean;
	opening: boolean;
	peeking: boolean;
	controls: PeekControls;
	onOpen(session: MissionSession): void;
}

function Tile({ session, several, opening, peeking, controls, onOpen }: TileProps): ReactNode {
	const { host, state, key } = session;
	const tile = useRef<HTMLLIElement>(null);
	const press = useRef<{ timer: Timer; x: number; y: number } | null>(null);
	/** A long press that opened the peek ends in a click on the tile, which must not open the session too. */
	const swallow = useRef(false);
	const title = hostTitle(host);
	const line = activityLine(host, state);
	const subagents = host.activity?.subagents ?? 0;
	const turnAt = turnStartedAt(host.activity, state);

	const endPress = (): void => {
		if (press.current !== null) clearTimeout(press.current.timer);
		press.current = null;
	};
	useEffect(() => endPress, []);

	return (
		<li
			ref={tile}
			className={peeking ? `ms-tile ms-${state} ms-tile-peeking` : `ms-tile ms-${state}`}
			data-state={state}
			onPointerEnter={event => {
				if (event.pointerType !== "touch" && tile.current !== null) controls.hoverIn(key, tile.current);
			}}
			onPointerLeave={event => {
				if (event.pointerType !== "touch") controls.hoverOut();
			}}
			onPointerDown={event => {
				if (event.pointerType !== "touch") return;
				// A hold does not always end in a click: a new press starts afresh.
				swallow.current = false;
				endPress();
				const { clientX: x, clientY: y } = event;
				press.current = {
					x,
					y,
					timer: setTimeout(() => {
						press.current = null;
						swallow.current = true;
						if (tile.current !== null) controls.pin(key, tile.current);
					}, LONG_PRESS_MS),
				};
			}}
			onPointerMove={event => {
				const at = press.current;
				if (at !== null && Math.hypot(event.clientX - at.x, event.clientY - at.y) > LONG_PRESS_SLOP_PX) endPress();
			}}
			onPointerUp={endPress}
			onPointerCancel={endPress}
			onContextMenu={event => {
				// A touch hold raises the browser's own menu: the hold is ours.
				if (press.current !== null || swallow.current) event.preventDefault();
			}}
		>
			<button
				type="button"
				className="ms-hit"
				disabled={opening}
				aria-label={`Open ${title}`}
				// The tile says it all: no tooltip repeating the name over it.
				data-tip=""
				onClick={() => {
					if (swallow.current) {
						swallow.current = false;
						return;
					}
					onOpen(session);
				}}
			/>
			<div className="ms-body">
				<div className="ms-row ms-head">
					<Orb state={state} />
					<span className="ms-title">{title}</span>
					{opening ? (
						<LoaderCircle size={13} className="sh-spin" />
					) : (
						turnAt !== null && <Elapsed since={turnAt} className="ms-turn" />
					)}
				</div>
				<div className="ms-row ms-meta">
					<span className="ms-cwd">{shortenPath(host.cwd)}</span>
					{several && (
						<span className="ms-computer">
							<Laptop size={11} /> {session.computerName}
						</span>
					)}
				</div>
				<div className="ms-act" data-kind={line.kind}>
					<span className="ms-act-icon">{ACTIVITY_ICON[line.kind]}</span>
					<span className="ms-act-text">
						{line.label !== undefined && <span className="ms-act-label">{line.label}</span>} {line.text}
					</span>
					{line.since !== undefined && <Elapsed since={line.since} />}
				</div>
				{host.todo ? <TodoBar todo={host.todo} state={state} /> : <div className="ms-todo ms-todo-none" />}
				<SpeedLine speed={host.speed} />
				<div className="ms-row ms-foot">
					{host.model !== null && (
						<span className="ms-chip ms-chip-model">
							<Cpu size={11} /> <span className="ms-chip-text">{host.model.split("/").pop()}</span>
						</span>
					)}
					<AgentChip agent={host.agent} />
					{subagents > 0 && (
						<span className="ms-chip ms-chip-sub">
							<Bot size={11} /> {subagents} {subagents === 1 ? "agent" : "agents"}
						</span>
					)}
					{host.participants > 1 && (
						<span className="ms-chip">
							<Users size={11} aria-label="People in the session" /> {host.participants}
						</span>
					)}
				</div>
			</div>
			<button
				type="button"
				className="ms-peek-btn"
				aria-label={`Peek at ${title}`}
				aria-expanded={peeking}
				data-tip=""
				onClick={event => {
					event.stopPropagation();
					if (tile.current !== null) controls.pin(key, tile.current);
				}}
			>
				<Eye size={14} />
			</button>
		</li>
	);
}

/** The session's terminal, captured every {@link PEEK_POLL_MS} for as long as this is mounted, scaled to fit its width. */
function PeekTerminal({ client, instanceId }: { client: CompanionClient; instanceId: string }): ReactNode {
	const [pane, setPane] = useState<PaneCapture | null>(null);
	const [error, setError] = useState<string | null>(null);
	useEffect(() => {
		let closed = false;
		let timer: Timer | undefined;
		const tick = async (): Promise<void> => {
			if (document.visibilityState === "visible") {
				try {
					const next = await client.requestPane(instanceId);
					if (!closed) {
						setPane(next);
						setError(null);
					}
				} catch (err) {
					if (!closed) setError(err instanceof Error ? err.message : String(err));
				}
			}
			// The next capture is scheduled when this one ends: a slow answer never piles requests up.
			if (!closed) timer = setTimeout(tick, PEEK_POLL_MS);
		};
		void tick();
		return () => {
			closed = true;
			clearTimeout(timer);
		};
	}, [client, instanceId]);

	const lines = useMemo(() => (pane?.target ? tailLines(parseAnsi(pane.text), PEEK_LINES) : []), [pane]);
	const box = useRef<HTMLDivElement>(null);
	const pre = useRef<HTMLPreElement>(null);
	const [scale, setScale] = useState(1);
	// The terminal's lines keep their width, so a wide or tall screen is shrunk to the box rather than scrolled.
	useLayoutEffect(() => {
		const outer = box.current;
		const inner = pre.current;
		if (outer === null || inner === null) return;
		const measure = (): void => {
			const wide = (outer.clientWidth - 2 * TERM_PADDING_PX) / Math.max(1, inner.offsetWidth);
			const tall = (outer.clientHeight - 2 * TERM_PADDING_PX) / Math.max(1, inner.offsetHeight);
			setScale(Math.min(1, Math.max(MIN_TERM_SCALE, Math.min(wide, tall))));
		};
		measure();
		const watcher = new ResizeObserver(measure);
		watcher.observe(outer);
		return () => watcher.disconnect();
	}, [lines]);

	if (pane === null) {
		return (
			<div className="ms-term ms-term-note ms-term-wait">
				{error === null ? (
					<>
						<LoaderCircle size={13} className="sh-spin" /> Reading the terminal…
					</>
				) : (
					error
				)}
			</div>
		);
	}
	if (pane.target === null) return <div className="ms-term ms-term-note">{pane.text}</div>;
	return (
		<div ref={box} className="ms-term" role="img" aria-label="Live terminal preview">
			<pre ref={pre} className="ms-term-pre" style={{ transform: `scale(${scale})` }}>
				{lines.map((spans, row) => (
					<span key={row}>
						{spans.map((span, i) => {
							const className = ansiClass(span);
							return className === "" ? (
								span.text
							) : (
								<span key={i} className={className}>
									{span.text}
								</span>
							);
						})}
						{"\n"}
					</span>
				))}
			</pre>
			{error !== null && <span className="ms-term-stale">stale</span>}
		</div>
	);
}

/** The finished steps and the running one as a vertical timeline, oldest first. */
function Steps({ session }: { session: MissionSession }): ReactNode {
	const { activity } = session.host;
	if (activity === undefined) return <div className="ms-peek-note">No steps reported by this session.</div>;
	const recent = activity.recent ?? [];
	if (recent.length === 0 && activity.tool === undefined)
		return <div className="ms-peek-note">No finished steps yet.</div>;
	return (
		<ol className="ms-steps">
			{recent.map((step, i) => (
				<li key={`${step.at}-${i}`} className={step.ok ? "ms-step" : "ms-step ms-step-err"}>
					<span className="ms-step-mark">{step.ok ? <Check size={11} /> : <X size={11} />}</span>
					<span className="ms-step-name">{step.name}</span>
					<span className="ms-step-text">{step.intent ?? ""}</span>
					<Ago at={step.at} />
				</li>
			))}
			{activity.tool !== undefined && (
				<li className="ms-step ms-step-now">
					<span className="ms-step-mark">
						<i />
					</span>
					<span className="ms-step-name">{activity.tool.name}</span>
					<span className="ms-step-text">{activity.tool.intent ?? ""}</span>
					<Elapsed since={activity.tool.startedAt} />
				</li>
			)}
		</ol>
	);
}

interface PeekProps {
	session: MissionSession;
	client: CompanionClient | null;
	anchor: DOMRect;
	phone: boolean;
	pinned: boolean;
	opening: boolean;
	controls: Pick<PeekControls, "hoverOut">;
	onHold(): void;
	onClose(): void;
	onOpen(session: MissionSession): void;
	onTerminal(session: MissionSession): void;
}

/** The peek: a panel anchored to its tile (a bottom sheet on a phone) with the live terminal, recent steps and the todo list. */
function Peek({
	session,
	client,
	anchor,
	phone,
	pinned,
	opening,
	controls,
	onHold,
	onClose,
	onOpen,
	onTerminal,
}: PeekProps): ReactNode {
	const { host, state } = session;
	const title = hostTitle(host);
	const view = layoutViewport();
	// As tall as its content, so where it stands is only known once it is laid out (before the first paint).
	const [height, setHeight] = useState(0);
	const size = { width: Math.min(PEEK_WIDTH, view.width - 24), height };
	const at = peekPosition(layoutRect(anchor), view, size);
	const canTerminal = client !== null && host.agent === undefined;
	const line = activityLine(host, state);
	const panel = useRef<HTMLElement>(null);
	useLayoutEffect(() => setHeight(panel.current?.offsetHeight ?? 0));
	// A peek that was asked for (the eye button, a hold) takes the focus and gives it back; one the pointer opened leaves it alone.
	useEffect(() => {
		if (!pinned) return;
		const before = document.activeElement;
		panel.current?.focus({ preventScroll: true });
		return () => {
			if (before instanceof HTMLElement) before.focus({ preventScroll: true });
		};
	}, [pinned]);

	// Escape closes the peek before the sheet under it: claimed in the capture phase, where the sheet's own listener has not run.
	useEffect(() => {
		const onKey = (event: KeyboardEvent): void => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			event.stopPropagation();
			onClose();
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, [onClose]);

	// Lifting the finger that held the tile sends its click to whatever the peek put under it (the backdrop, a button): only
	// a press that began in the peek counts. A key press on a button is a click without a pointer (`detail` 0).
	const pressed = useRef(false);

	return createPortal(
		<div
			className="ms-peek-layer"
			onPointerDownCapture={() => {
				pressed.current = true;
			}}
			onClickCapture={event => {
				if (!pressed.current && event.detail !== 0) event.stopPropagation();
			}}
		>
			{(pinned || phone) && <div className="ms-peek-backdrop" onClick={onClose} />}
			<section
				ref={panel}
				tabIndex={-1}
				className={phone ? `ms-peek ms-peek-phone ms-${state}` : `ms-peek ms-${state}`}
				aria-label={`${title}, peek`}
				style={phone ? undefined : { left: at.left, top: at.top, width: size.width, maxHeight: view.height - 24 }}
				onPointerEnter={event => {
					if (event.pointerType !== "touch") onHold();
				}}
				onPointerLeave={event => {
					if (event.pointerType !== "touch") controls.hoverOut();
				}}
			>
				<header className="ms-peek-head">
					<Orb state={state} />
					<span className="ms-peek-title">{title}</span>
					<span className="ms-state">{STATE_LABEL[state]}</span>
					<button
						type="button"
						className="sh-btn sh-btn-icon ms-peek-close"
						onClick={onClose}
						aria-label="Close peek"
					>
						<X size={15} />
					</button>
				</header>
				<div className="ms-peek-sub">
					<span className="ms-cwd">{shortenPath(host.cwd)}</span>
					<span className="ms-peek-doing">
						<span className="ms-act-icon">{ACTIVITY_ICON[line.kind]}</span>
						<span>
							{line.label !== undefined && <span className="ms-act-label">{line.label}</span>} {line.text}
						</span>
					</span>
				</div>
				{canTerminal ? (
					<PeekTerminal client={client} instanceId={host.instanceId} />
				) : (
					<div className="ms-term ms-term-note">
						{host.agent === undefined
							? "Not connected to this computer."
							: `${host.agent.name} has no terminal to watch.`}
					</div>
				)}
				{host.speed !== undefined && (
					<>
						<h3 className="ms-peek-h">
							{host.speed.requests === 1
								? "Speed of the last request"
								: `Speed over the last ${host.speed.requests} requests`}
						</h3>
						<dl className="ms-peek-speed">
							{speedParts(host.speed).map(part => (
								<div key={part.unit}>
									<dt>{part.label}</dt>
									<dd>
										{part.value}
										{part.unit === "tok/s" && ` ${part.unit}`}
									</dd>
								</div>
							))}
						</dl>
					</>
				)}
				<h3 className="ms-peek-h">Recent steps</h3>
				<Steps session={session} />
				{host.todo && (
					<>
						<h3 className="ms-peek-h">Tasks</h3>
						<div className="ms-peek-todo">
							<TodoBar todo={host.todo} state={state} />
							{host.todo.current !== null && (
								<div className="ms-peek-task">
									<span>Now</span> {host.todo.current}
								</div>
							)}
							{host.todo.lastDone !== null && (
								<div className="ms-peek-task ms-peek-task-done">
									<span>Done</span> {host.todo.lastDone}
								</div>
							)}
						</div>
					</>
				)}
				<footer className="ms-peek-actions">
					<button
						type="button"
						className="sh-btn sh-btn-primary"
						disabled={opening}
						onClick={() => onOpen(session)}
					>
						{opening ? <LoaderCircle size={14} className="sh-spin" /> : null} Open session
					</button>
					{canTerminal && (
						<button type="button" className="sh-btn" onClick={() => onTerminal(session)}>
							<SquareTerminal size={14} /> Watch terminal
						</button>
					)}
				</footer>
			</section>
		</div>,
		document.body,
	);
}

interface TilesProps {
	/** In the order {@link collectMission} puts them. */
	sessions: readonly MissionSession[];
	/** Name each session's computer: there is more than one. */
	several: boolean;
	/** Keys of the session being opened and of the one the peek shows. */
	opening: string | null;
	peeking: string | null;
	controls: PeekControls;
	onOpen(session: MissionSession): void;
}

function Tiles({ sessions, several, opening, peeking, controls, onOpen }: TilesProps): ReactNode {
	return (
		<ul className="ms-grid">
			{sessions.map(session => (
				<Tile
					key={session.key}
					session={session}
					several={several}
					opening={opening === session.key}
					peeking={peeking === session.key}
					controls={controls}
					onOpen={onOpen}
				/>
			))}
		</ul>
	);
}

export interface MissionGridProps extends TilesProps {
	/** The states to draw, in this order. */
	states: readonly MissionState[];
}

/** The tiles, a headed group per state. */
export function MissionGrid({ states, sessions, ...tiles }: MissionGridProps): ReactNode {
	return states.map(state => {
		const items = sessions.filter(session => session.state === state);
		if (items.length === 0) return null;
		return (
			<section key={state} className={`ms-group ms-${state}`} aria-label={STATE_LABEL[state]}>
				<h3 className="ms-group-title">
					<Orb state={state} /> {STATE_LABEL[state]} <span>{items.length}</span>
				</h3>
				<Tiles {...tiles} sessions={items} />
			</section>
		);
	});
}

/** The sessions nothing is happening in, as one line that unfolds: they must not push the busy ones out of view. */
function QuietRow({
	sessions,
	open,
	onToggle,
}: {
	sessions: readonly MissionSession[];
	open: boolean;
	onToggle(): void;
}): ReactNode {
	return (
		<button type="button" className="ms-quiet" aria-expanded={open} onClick={onToggle}>
			<ChevronRight size={14} className="ms-quiet-chevron" />
			<span className="ms-quiet-count">{summaryText(missionCounts(sessions))}</span>
			{!open && (
				<span className="ms-quiet-names">{sessions.map(session => hostTitle(session.host)).join(", ")}</span>
			)}
		</button>
	);
}

export interface MissionBoardProps {
	computers: readonly ComputerHandle[];
	/** Part of the start screen: it is as tall as its tiles, links to the full pane, and is not there at all without a session. */
	embedded?: boolean;
	/** Fetch a link for a hosting session of `computerId` and join it; rejects with a readable message. */
	onOpenHost(computerId: string, instanceId: string): Promise<void>;
	/** A session was opened from here. */
	onOpened?(): void;
}

/**
 * Every session on every connected computer at a glance, grouped by what needs attention, with the quiet ones folded into
 * a row. A tile says what the session is doing now; pausing the pointer on one (or tapping its eye, or holding a finger on
 * it) opens a peek with its live terminal, recent steps and tasks. Clicking a tile opens the session.
 */
export function MissionBoard({ computers, embedded = false, onOpenHost, onOpened }: MissionBoardProps): ReactNode {
	const { sessions, away } = useMemo(() => collectMission(computers), [computers]);
	const counts = useMemo(() => missionCounts(sessions), [sessions]);
	const [unfolded, setUnfolded] = useState(false);
	useOverrides();
	const [filter, setFilter] = useState<MissionState | null>(null);
	const [picked, setPicked] = useState<MissionOrder>(() => parseMissionOrder(readJson(ORDER_KEY)));
	// The start screen has no switch, so it keeps the order that puts what needs the reader first.
	const order = embedded ? "state" : picked;
	const [opening, setOpening] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [terminal, setTerminal] = useState<{ computerId: string; instanceId: string } | null>(null);
	const [peek, setPeek] = useState<{ key: string; anchor: DOMRect; pinned: boolean } | null>(null);
	const phone = useMedia(PHONE_QUERY);
	const closed = useRef(false);
	const timer = useRef<Timer | undefined>(undefined);
	useEffect(() => {
		closed.current = false;
		return () => {
			closed.current = true;
			clearTimeout(timer.current);
		};
	}, []);

	const several = computers.length > 1;
	const active = filter !== null && counts[filter] > 0 ? filter : null;
	const peeked = peek === null ? null : (sessions.find(session => session.key === peek.key) ?? null);

	// Moving between tiles while a peek is open switches it sooner than the first one opened.
	const peekOpen = useRef(false);
	peekOpen.current = peek !== null;
	// On a phone the peek is a bottom sheet over the grid: hovering must not throw one up.
	const hovers = useRef(true);
	hovers.current = !phone;
	const controls = useMemo<PeekControls>(
		() => ({
			hoverIn: (key, tile) => {
				if (!hovers.current) return;
				clearTimeout(timer.current);
				timer.current = setTimeout(
					() =>
						setPeek(open => (open?.pinned ? open : { key, anchor: tile.getBoundingClientRect(), pinned: false })),
					peekOpen.current ? HOVER_SWITCH_MS : HOVER_OPEN_MS,
				);
			},
			hoverOut: () => {
				clearTimeout(timer.current);
				timer.current = setTimeout(() => setPeek(open => (open?.pinned ? open : null)), HOVER_CLOSE_MS);
			},
			pin: (key, tile) => {
				clearTimeout(timer.current);
				setPeek(open =>
					open?.pinned && open.key === key ? null : { key, anchor: tile.getBoundingClientRect(), pinned: true },
				);
			},
		}),
		[],
	);
	const closePeek = useCallback(() => {
		clearTimeout(timer.current);
		setPeek(null);
	}, []);

	const open = async (session: MissionSession): Promise<void> => {
		if (opening !== null) return;
		setOpening(session.key);
		setError(null);
		try {
			await onOpenHost(session.computerId, session.host.instanceId);
			if (!closed.current) onOpened?.();
		} catch (err) {
			if (!closed.current) setError(err instanceof Error ? err.message : String(err));
		} finally {
			if (!closed.current) setOpening(null);
		}
	};

	const terminalClient =
		terminal === null ? null : (computers.find(computer => computer.id === terminal.computerId)?.client ?? null);
	const working = counts.working > 0 || counts["needs-you"] > 0;
	const quiet = sessions.filter(session => QUIET_STATES.includes(session.state));
	const states = active !== null ? [active] : unfolded ? QUIET_STATES : [];
	const grid = { sessions, several, opening, peeking: peek?.key ?? null, controls, onOpen: open };

	// The peek is anchored to where its tile was: scrolling the grid (the pane's, or the start screen under it) drops one
	// the pointer opened. The peek's own scrolling does not count.
	const peeking = peek !== null;
	useEffect(() => {
		if (!peeking) return;
		const onScroll = (event: Event): void => {
			if (event.target instanceof Element && event.target.closest(".ms-peek") !== null) return;
			setPeek(open => (open?.pinned ? open : null));
		};
		document.addEventListener("scroll", onScroll, true);
		return () => document.removeEventListener("scroll", onScroll, true);
	}, [peeking]);

	if (embedded && sessions.length === 0) return null;
	return (
		<div className={embedded ? "ms-board ms-board-embedded" : "ms-board"}>
			<div className="ms-strip" data-busy={working ? "" : undefined}>
				<span className="ms-live" title="Updates every few seconds">
					<i /> Live
				</span>
				<div className="ms-counts" role="group" aria-label={`${summaryText(counts)}. Filter by state`}>
					{summaryParts(counts).map(part => (
						<button
							key={part.state}
							type="button"
							className={
								active === part.state ? `ms-count ms-${part.state} ms-count-on` : `ms-count ms-${part.state}`
							}
							aria-pressed={active === part.state}
							onClick={() => setFilter(active === part.state ? null : part.state)}
						>
							<Orb state={part.state} />
							<b>{part.count}</b> {part.word}
						</button>
					))}
					{sessions.length === 0 && <span className="ms-counts-none">No sessions</span>}
				</div>
				{!embedded && sessions.length > 1 && (
					<div className="sh-segmented ms-order" role="group" aria-label="Order of the sessions">
						{ORDERS.map(({ id, label }) => (
							<button
								key={id}
								type="button"
								className={order === id ? "sh-segment sh-segment-on" : "sh-segment"}
								aria-pressed={order === id}
								onClick={() => {
									setPicked(id);
									writeJson(ORDER_KEY, id === "state" ? null : id);
								}}
							>
								{label}
							</button>
						))}
					</div>
				)}
				{embedded && (
					<button
						type="button"
						className="ms-expand"
						onClick={openMission}
						aria-label="Open Mission control"
						data-shortcut={shortcutKeys("mission")}
					>
						<Radar size={14} /> <span>Open Mission control</span>
					</button>
				)}
				<span className="ms-scan" aria-hidden />
			</div>
			{error !== null && <div className="sh-connect-error">{error}</div>}
			{!embedded && away.length > 0 && (
				<div className="ms-away">
					<TriangleAlert size={13} /> {away.join(", ")} {away.length === 1 ? "is" : "are"} not reachable, so{" "}
					{away.length === 1 ? "its" : "their"} sessions are not listed.
				</div>
			)}
			<div className="ms-scroll">
				{sessions.length === 0 ? (
					<div className="sh-companion-empty ms-empty">
						{computers.some(computer => computer.snap.phase === "live")
							? "Nothing is running. Start a session and it shows up here."
							: "No computer is connected."}
					</div>
				) : order === "speed" ? (
					<Tiles
						{...grid}
						sessions={bySpeed(active === null ? sessions : sessions.filter(session => session.state === active))}
					/>
				) : (
					<>
						{active === null &&
							(embedded ? (
								// One run of tiles in the same order: a heading per state would push the last ones off the start screen.
								<Tiles {...grid} sessions={sessions.filter(session => LOUD_STATES.includes(session.state))} />
							) : (
								<MissionGrid {...grid} states={LOUD_STATES} />
							))}
						{active === null && quiet.length === sessions.length && (
							<div className="sh-companion-empty ms-calm">All quiet: nothing is working or waiting for you.</div>
						)}
						{active === null && quiet.length > 0 && (
							<QuietRow sessions={quiet} open={unfolded} onToggle={() => setUnfolded(was => !was)} />
						)}
						<MissionGrid {...grid} states={states} />
					</>
				)}
			</div>
			{peek !== null && peeked !== null && (
				<Peek
					// Another session's peek is another peek: nothing of the last one's terminal may show under its name.
					key={peeked.key}
					session={peeked}
					client={computers.find(computer => computer.id === peeked.computerId)?.client ?? null}
					anchor={peek.anchor}
					phone={phone}
					pinned={peek.pinned}
					opening={opening === peeked.key}
					controls={controls}
					onHold={() => clearTimeout(timer.current)}
					onClose={closePeek}
					onOpen={open}
					onTerminal={session => {
						closePeek();
						setTerminal({ computerId: session.computerId, instanceId: session.host.instanceId });
					}}
				/>
			)}
			{terminal !== null && terminalClient !== null && (
				<PaneSheet
					client={terminalClient}
					instanceId={terminal.instanceId}
					floating
					onClose={() => setTerminal(null)}
				/>
			)}
		</div>
	);
}
