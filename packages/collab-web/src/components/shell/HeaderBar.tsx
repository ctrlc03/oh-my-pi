import type { AgentRef, SessionCommand, SessionHeader, SessionState, WireModel } from "@oh-my-pi/pi-wire";
import { Ellipsis, Minimize2, PanelLeft, ShieldAlert, ShieldCheck } from "lucide-react";
import type { ReactNode } from "react";
import { memo, useCallback } from "react";
import type { ConnectionPhase, ContextItemsInfo } from "../../lib/client";
import { fmtPercent, shortenPath } from "../../lib/format";
import { openSettings } from "../../lib/settings-ui";
import { shortcutKeys, useOverrides } from "../../lib/shortcuts";
import { phoneTopBar, type TopBarId, useTopBar, visibleTopBar } from "../../lib/top-bar";
import type { SessionUsage } from "../../lib/usage";
import { AgentChip } from "./AgentChip";
import { OmpMark } from "./OmpMark";
import { SessionSheet } from "./SessionSheet";
import { TOP_BAR_ICONS } from "./top-bar-icons";
import { PHONE_QUERY, useMedia } from "../codemap/shared";
import type { HiddenMessagesControl } from "./HiddenMessages";
import type { CardEdit } from "./SessionCardSheet";
import { PrivateMark } from "./PrivateMark";
import { HighStakesMark, type StakesControl } from "./StakesControl";
import type { TurnUndoControl } from "./TurnUndo";

const PHASE_LABEL: Record<ConnectionPhase, string> = {
	connecting: "Connecting",
	waiting: "Joining",
	live: "Live",
	reconnecting: "Reconnecting",
	ended: "Ended",
};

export interface HeaderBarProps {
	header: SessionHeader | null;
	state: SessionState | null;
	phase: ConnectionPhase;
	readOnly: boolean;
	/** The paired computer reports this session as sandboxed (file tools only, edits confined to its folder). */
	sandboxed: boolean;
	/** A private session: the host advertises `private` (or the computer lists it as one); every model call stays on local providers. */
	isPrivate: boolean;
	/** This session's high-stakes mode; null unless the paired computer can gate pushes behind a quiz and this is an omp session. */
	highStakes: StakesControl | null;
	/** This session's status and note, editable where the paired computer keeps them; null otherwise. */
	sessionCard: CardEdit | null;
	subCount: number;
	railOpen: boolean;
	onToggleRail(): void;
	onLeave(): void;
	/** Delete the open session (after a confirmation); null unless its computer can and it is an omp session. */
	onDeleteSession: (() => void) | null;
	searchOpen: boolean;
	onToggleSearch(): void;
	/** Toggles the sessions sidebar; null when there is nothing to list. */
	onToggleSidebar: (() => void) | null;
	sidebarOpen: boolean;
	/** Another session on the paired computer is waiting for input. */
	sidebarAlert: boolean;
	/** The vendor agent behind this session (Claude Code, Codex, …); null for an omp session. */
	agent: AgentRef | null;
	/** The host advertises `permission-mode`: the session sheet offers Supervised / Full access. */
	canPermission: boolean;
	chat: boolean;
	/** The session sheet; the app owns it so a shortcut can open it. */
	sheetOpen: boolean;
	setSheetOpen(open: boolean): void;
	onChatChange(chat: boolean): void;
	/** Focus mode: the bar keeps only the title, a connection problem and the way out; the session sheet offers the switch. */
	focusMode: boolean;
	onFocusModeChange(on: boolean): void;
	/** Latest turns this device keeps showing (null: all); undefined until the session is known. */
	keepTurns: number | null | undefined;
	onKeepTurnsChange(keep: number | null): void;
	changeCount: number;
	onOpenChanges(): void;
	/** Usage and all-sessions screens; null when no computer is paired. */
	onOpenUsage: (() => void) | null;
	onOpenSessions: (() => void) | null;
	/** Mission control: every session of every computer; null when no computer is paired. */
	onOpenMission: (() => void) | null;
	/** Code map of the session's repository; null unless the paired computer can build one. */
	onOpenCodemap: (() => void) | null;
	/** Architecture maps of the session's repository; null unless the paired computer can make them. */
	onOpenArchitecture: (() => void) | null;
	/** A quiz on this session's topic, design and implementation; null unless the paired computer writes those and a session is open. */
	onQuizTopic: (() => void) | null;
	/** A changes map of this session's edits; null unless maps can be made and files changed. */
	onMapChanges: (() => void) | null;
	/** This repository's quizzes, with *New quiz* on this session's changes; null unless this computer writes quizzes. */
	onOpenQuizzes: (() => void) | null;
	/** The sparring list, with *Spar with this change* on this session's changes; null unless this computer can spar. */
	onOpenSparring: (() => void) | null;
	/** The bake-off list, with *Bake off these changes* on this session's changes; null unless this computer can run bake-offs. */
	onOpenBakeoff: (() => void) | null;
	/** The session's terminal (tmux pane); null unless the paired computer hosts this session. */
	onOpenPane: (() => void) | null;
	/** An interactive terminal in the session's folder on the paired computer; null unless allowed for this session (never for view-only or sandboxed sessions). */
	onOpenShell: (() => void) | null;
	/** Live screenshot of a dev server the session runs; null unless the paired computer can capture pages. */
	onOpenPreview: (() => void) | null;
	/** Issues and pull requests of the session's repository; null unless the paired computer's `gh` is signed in. */
	onOpenGithub: (() => void) | null;
	/** File tree and editor of the session's folder; null unless the paired computer can edit its files. */
	onOpenEditor: (() => void) | null;
	/** Per-request timeline (timing, cache, injected context); null unless the host advertises `inspect` and this guest may write. */
	onOpenTimeline: (() => void) | null;
	/** Scripts and build targets of the session's repository, run on the computer; null unless allowed for this session. */
	onOpenRun: (() => void) | null;
	/** Images the agent's tools produced this session. */
	screenCount: number;
	onOpenScreens(): void;
	/** The paired computer can show this session's git working tree. */
	workingTree: boolean;
	/** Cost and token totals for the session sheet; null when no message reported usage. */
	sessionUsage: SessionUsage | null;
	/** Models this writer may switch to; null when the host predates session controls. */
	models: readonly WireModel[] | null;
	onSessionCommand(cmd: SessionCommand, arg?: string): void;
	/** Undo and redo of the last turn; undefined unless the host advertises `undo` and this guest may write. */
	turnUndo: TurnUndoControl | undefined;
	/** Messages hidden from this session's chat; undefined where none can be. */
	hiddenMessages: HiddenMessagesControl | undefined;
	/** Host ranking of what fills the context; undefined unless the host advertises `context-items`, null until it replies. */
	contextItems: ContextItemsInfo | null | undefined;
	/** The host can watch pull requests (feature `pr-watch`). */
	canWatchPr: boolean;
	/** The session as Markdown, built on demand from every entry (not the trimmed view). Stable across renders. */
	exportMarkdown(title: string): string;
}

/** Memoized on its snapshot fields, so streaming frames that leave them untouched skip it. */
export const HeaderBar = memo(function HeaderBar({
	header,
	state,
	phase,
	readOnly,
	sandboxed,
	isPrivate,
	highStakes,
	sessionCard,
	agent,
	canPermission,
	subCount,
	railOpen,
	onToggleRail,
	onLeave,
	onDeleteSession,
	searchOpen,
	onToggleSearch,
	onToggleSidebar,
	sidebarOpen,
	sidebarAlert,
	chat,
	sheetOpen,
	setSheetOpen,
	onChatChange,
	focusMode,
	onFocusModeChange,
	keepTurns,
	onKeepTurnsChange,
	changeCount,
	onOpenChanges,
	onOpenUsage,
	onOpenSessions,
	onOpenMission,
	onOpenCodemap,
	onOpenArchitecture,
	onMapChanges,
	onOpenQuizzes,
	onQuizTopic,
	onOpenSparring,
	onOpenBakeoff,
	onOpenPane,
	onOpenShell,
	onOpenPreview,
	onOpenGithub,
	onOpenEditor,
	onOpenTimeline,
	onOpenRun,
	screenCount,
	onOpenScreens,
	workingTree,
	sessionUsage,
	models,
	onSessionCommand,
	turnUndo,
	hiddenMessages,
	contextItems,
	canWatchPr,
	exportMarkdown,
}: HeaderBarProps): ReactNode {
	useOverrides();
	const topBar = useTopBar();
	const phone = useMedia(PHONE_QUERY);
	// Each optional button: its name and its action, null where this session cannot do it (the button is then not drawn).
	const bar: Record<TopBarId, { aria: string; run: (() => void) | null }> = {
		settings: { aria: "Open settings", run: () => openSettings() },
		find: { aria: "Find in session", run: onToggleSearch },
		editor: { aria: "Explorer", run: onOpenEditor },
		codemap: { aria: "Code map", run: onOpenCodemap },
		quizzes: { aria: "Open quizzes", run: onOpenQuizzes },
		github: { aria: "Open issues and pull requests", run: onOpenGithub },
		agents: {
			aria: `${railOpen ? "Hide" : "Show"} agents${subCount > 0 ? `, ${subCount} active` : ""}`,
			run: onToggleRail,
		},
		leave: { aria: "Leave session", run: onLeave },
		changes: { aria: "Open changes", run: changeCount > 0 || workingTree ? onOpenChanges : null },
		focus: { aria: "Enter focus mode", run: () => onFocusModeChange(true) },
		architecture: { aria: "Open architecture maps", run: onOpenArchitecture },
		mapchanges: { aria: "Map what changed", run: onMapChanges },
		terminal: { aria: "Open terminal", run: onOpenPane },
		shell: { aria: "Open an interactive terminal", run: onOpenShell },
		preview: { aria: "Open preview", run: onOpenPreview },
		run: { aria: "Open scripts and build targets", run: onOpenRun },
		timeline: { aria: "Open request timeline", run: onOpenTimeline },
		usage: { aria: "Open usage", run: onOpenUsage },
		sessions: { aria: "Open all sessions", run: onOpenSessions },
		mission: { aria: "Open mission control", run: onOpenMission },
		sparring: { aria: "Open sparring", run: onOpenSparring },
		bakeoff: { aria: "Open bake-offs", run: onOpenBakeoff },
	};
	const visible = visibleTopBar(topBar, id => bar[id].run !== null);
	const drawn = phone ? phoneTopBar(visible) : visible;
	// The live name first: `header.title` is the session file's title as of joining.
	const title = state?.sessionName ?? header?.title ?? "session";
	const closeSheet = useCallback(() => setSheetOpen(false), [setSheetOpen]);
	const usage = state?.contextUsage;
	let pct: number | null = null;
	if (usage) {
		pct =
			usage.percent ??
			(usage.tokens != null && usage.contextWindow !== null && usage.contextWindow > 0
				? (usage.tokens / usage.contextWindow) * 100
				: null);
	}

	return (
		<header className={focusMode ? "sh-header sh-header-focus" : "sh-header"}>
			<div className="sh-header-left">
				{onToggleSidebar && !focusMode && (
					<button
						type="button"
						className={
							sidebarOpen
								? "sh-btn sh-btn-icon sh-btn-on sh-sidebar-toggle"
								: "sh-btn sh-btn-icon sh-sidebar-toggle"
						}
						onClick={onToggleSidebar}
						title={sidebarAlert ? "Sessions · one needs input" : sidebarOpen ? "Hide sessions" : "Show sessions"}
						data-shortcut={shortcutKeys("sidebar")}
						aria-label={
							sidebarAlert
								? "Sessions, another session needs input"
								: sidebarOpen
									? "Hide sessions"
									: "Show sessions"
						}
						aria-pressed={sidebarOpen}
					>
						<PanelLeft size={16} />
						{sidebarAlert && <span className="sh-badge sh-badge-dot" />}
					</button>
				)}
				{!focusMode && (
					<span className="sh-brand" aria-label="omp collab">
						<OmpMark />
					</span>
				)}
				<button
					type="button"
					className="sh-title-block"
					onClick={() => setSheetOpen(true)}
					title={state?.cwd ? `${title}\n${state.cwd}` : title}
				>
					<span className="sh-title">{title}</span>
					{!focusMode && (
						<span className="sh-title-sub">
							<span className={`sh-dot sh-dot-${phase} sh-mobile-only`} />
							{sandboxed && (
								<span
									className="sh-sandboxed-mark"
									role="img"
									aria-label="Sandboxed"
									data-tip="Sandboxed: file tools only, edits stay in its folder"
								>
									<ShieldCheck size={12} />
								</span>
							)}
							{highStakes?.on && <HighStakesMark />}
							{isPrivate && <PrivateMark />}
							<AgentChip agent={agent} variant="mark" />
							{state?.permission === "full" && (
								<span
									className="sh-agent-mark sh-agent-mark-warn"
									role="img"
									aria-label="Full access"
									data-tip="Full access: every tool call runs without asking"
								>
									<ShieldAlert size={12} />
								</span>
							)}
							{state?.cwd && <span className="sh-cwd">{shortenPath(state.cwd)}</span>}
						</span>
					)}
				</button>
			</div>
			<div className="sh-header-right">
				{/* A live link is a quiet dot; anything else grows into a labelled pill, so a problem is never missed. */}
				{(!focusMode || phase !== "live") && (
					<span
						className={`sh-status sh-status-${phase}`}
						data-tip={`Connection: ${PHASE_LABEL[phase].toLowerCase()}`}
					>
						<span className={`sh-dot sh-dot-${phase}`} />
						<span className="sh-status-label">{PHASE_LABEL[phase]}</span>
					</span>
				)}
				{!focusMode && (
					<>
						{readOnly && (
							<span className="sh-chip" data-tip="You joined with a read-only link: watching only">
								Read-only
							</span>
						)}
						{/* Glanceable detail that shows while the pointer or keyboard is in the bar (a context meter past 80% always shows); the session sheet lists all of it. */}
						<span className="sh-header-glance">
							{/* The composer shows model and thinking level, except where a read-only guest has none. */}
							{readOnly && state?.model && <span className="sh-chip sh-chip-meta">{state.model.name}</span>}
							{readOnly && state?.thinkingLevel && (
								<span className="sh-chip sh-chip-meta">{state.thinkingLevel}</span>
							)}
							{pct != null && (
								<span
									className={pct > 80 ? "sh-gauge sh-gauge-warn" : "sh-gauge"}
									role="img"
									aria-label={`Context ${fmtPercent(pct)} full`}
									data-tip={`Context ${fmtPercent(pct)} full`}
								>
									<span className="sh-gauge-track">
										<span
											className="sh-gauge-fill"
											style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
										/>
									</span>
									<span className="sh-gauge-pct">{fmtPercent(pct)}</span>
								</span>
							)}
							{state && state.participants.length > 0 && (
								<span className="sh-avatars" role="group" aria-label="People in this session">
									{state.participants.map((p, i) => (
										<span
											key={`${p.name}:${i}`}
											className={p.role === "host" ? "sh-avatar sh-avatar-host" : "sh-avatar"}
											role="img"
											aria-label={`${p.name}, ${p.role}${p.readOnly ? ", view-only" : ""}`}
											data-tip={`${p.name} · ${p.role}${p.readOnly ? " · view-only" : ""}`}
										>
											{(p.name[0] ?? "?").toUpperCase()}
										</span>
									))}
								</span>
							)}
						</span>
						{drawn.map(id => {
							const Icon = TOP_BAR_ICONS[id];
							const { aria, run } = bar[id];
							const lit = (id === "find" && searchOpen) || (id === "agents" && railOpen);
							let className = lit ? "sh-btn sh-btn-icon sh-btn-on" : "sh-btn sh-btn-icon";
							if (id === "settings") className = "sh-settings-toggle";
							return (
								<button
									key={id}
									type="button"
									className={className}
									onClick={run ?? undefined}
									data-shortcut={
										id === "settings" || id === "find"
											? shortcutKeys(id)
											: id === "focus"
												? shortcutKeys("focusMode")
												: undefined
									}
									aria-label={aria}
									aria-pressed={id === "find" ? searchOpen : undefined}
								>
									<Icon size={16} />
									{id === "agents" && subCount > 0 && <span className="sh-badge">{subCount}</span>}
								</button>
							);
						})}
						<button
							type="button"
							className="sh-btn sh-btn-icon"
							onClick={() => setSheetOpen(true)}
							aria-label="Open all options"
						>
							<Ellipsis size={18} />
						</button>
					</>
				)}
				{focusMode && (
					<button
						type="button"
						className="sh-btn sh-btn-icon sh-focus-exit"
						onClick={() => onFocusModeChange(false)}
						data-shortcut={shortcutKeys("focusMode")}
						aria-label="Leave focus mode"
					>
						<Minimize2 size={16} />
					</button>
				)}
			</div>
			{sheetOpen && (
				<SessionSheet
					title={title}
					state={state}
					phase={phase}
					phaseLabel={PHASE_LABEL[phase]}
					readOnly={readOnly}
					sandboxed={sandboxed}
					isPrivate={isPrivate}
					highStakes={highStakes}
					sessionCard={sessionCard}
					agent={agent}
					canPermission={canPermission}
					contextPct={pct}
					chat={chat}
					onChatChange={onChatChange}
					focusMode={focusMode}
					onFocusModeChange={on => {
						setSheetOpen(false);
						onFocusModeChange(on);
					}}
					keepTurns={keepTurns}
					onKeepTurnsChange={onKeepTurnsChange}
					searchOpen={searchOpen}
					onToggleSearch={() => {
						setSheetOpen(false);
						onToggleSearch();
					}}
					railOpen={railOpen}
					subCount={subCount}
					onToggleRail={() => {
						setSheetOpen(false);
						onToggleRail();
					}}
					changeCount={changeCount}
					onOpenChanges={() => {
						setSheetOpen(false);
						onOpenChanges();
					}}
					onOpenUsage={
						onOpenUsage &&
						(() => {
							setSheetOpen(false);
							onOpenUsage();
						})
					}
					onOpenSessions={
						onOpenSessions &&
						(() => {
							setSheetOpen(false);
							onOpenSessions();
						})
					}
					onOpenMission={
						onOpenMission &&
						(() => {
							setSheetOpen(false);
							onOpenMission();
						})
					}
					onOpenCodemap={
						onOpenCodemap &&
						(() => {
							setSheetOpen(false);
							onOpenCodemap();
						})
					}
					onOpenArchitecture={
						onOpenArchitecture &&
						(() => {
							setSheetOpen(false);
							onOpenArchitecture();
						})
					}
					onMapChanges={
						onMapChanges &&
						(() => {
							setSheetOpen(false);
							onMapChanges();
						})
					}
					onOpenQuizzes={
						onOpenQuizzes &&
						(() => {
							setSheetOpen(false);
							onOpenQuizzes();
						})
					}
					onQuizTopic={
						onQuizTopic &&
						(() => {
							setSheetOpen(false);
							onQuizTopic();
						})
					}
					onOpenSparring={
						onOpenSparring &&
						(() => {
							setSheetOpen(false);
							onOpenSparring();
						})
					}
					onOpenBakeoff={
						onOpenBakeoff &&
						(() => {
							setSheetOpen(false);
							onOpenBakeoff();
						})
					}
					onOpenPane={
						onOpenPane &&
						(() => {
							setSheetOpen(false);
							onOpenPane();
						})
					}
					onOpenShell={
						onOpenShell &&
						(() => {
							setSheetOpen(false);
							onOpenShell();
						})
					}
					onOpenPreview={
						onOpenPreview &&
						(() => {
							setSheetOpen(false);
							onOpenPreview();
						})
					}
					onOpenGithub={
						onOpenGithub &&
						(() => {
							setSheetOpen(false);
							onOpenGithub();
						})
					}
					onOpenEditor={
						onOpenEditor &&
						(() => {
							setSheetOpen(false);
							onOpenEditor();
						})
					}
					onOpenTimeline={
						onOpenTimeline &&
						(() => {
							setSheetOpen(false);
							onOpenTimeline();
						})
					}
					onOpenRun={
						onOpenRun &&
						(() => {
							setSheetOpen(false);
							onOpenRun();
						})
					}
					screenCount={screenCount}
					onOpenScreens={() => {
						setSheetOpen(false);
						onOpenScreens();
					}}
					workingTree={workingTree}
					usage={sessionUsage}
					models={models}
					onSessionCommand={onSessionCommand}
					turnUndo={turnUndo}
					hiddenMessages={hiddenMessages}
					contextItems={contextItems}
					canWatchPr={canWatchPr}
					exportMarkdown={exportMarkdown}
					onLeave={onLeave}
					onDelete={onDeleteSession}
					onClose={closeSheet}
				/>
			)}
		</header>
	);
});
