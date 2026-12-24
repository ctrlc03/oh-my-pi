# Changelog

## [Unreleased]

### Added

- Added `context` to a `ui-request`: what the question is about, as plain text.
- Added `hello.prefetch` and the `quiet-prefetch` collab feature: a guest that only warms a device's copy of the transcript says `prefetch`, and a host that advertises `quiet-prefetch` keeps it out of its join and leave notices and its participant list for as long as it takes to send the snapshot (the guest is view-only, and is announced if it stays connected 3 s after the snapshot or 20 s after its hello).
- Added `lan=` to collab links: `formatCollabLink` takes `lanRelayUrls` (private-network relays the host also serves the room on, at most `MAX_LAN_RELAYS`), `parseCollabLink` returns them as `lanWsUrls`, and `normalizeLanRelayUrl` accepts only private IP addresses with a port. Links without it parse and format as before.

### Changed

- `SessionSpend` (`state.spend`) reports the host's `session.maxCost` cost gate: `costUsd`, `maxCostUsd?` and `capped`. `tokens` and `maxTokens` are removed (the host's token cap no longer exists); hosts that predate the change still send them and guests ignore them, and `maxCostUsd` is optional because such hosts could cap tokens only.
## [19.8.13] - 2026-12-24

### Added

- Added the `strike` span token to apply strikethrough without changing the text color. Use `del` to apply both strikethrough and the deletion color.

## [19.8.7] - 2026-12-21

### Added

- Added `TspMarkdownProps.links` so applications using Tern’s `links` feature can specify which URL schemes they handle themselves ([#23683](https://github.com/can1357/oh-my-pi/pull/23683) by [@materemias](https://github.com/materemias)).

## [19.8.0] - 2026-12-17

### Breaking Changes

- Removed `DEFAULT_SPOTLIGHT_URL`. The Spotlight endpoint is now derived from `STENCIL_CLOUD_URL`.

## [19.7.1] - 2026-12-17

### Added

- TSP overlays now accept `meta` for muted text after the title and `end` for a child at the end of the title row.
- TSP `editor` and `input` components can now use the `hold` prop to specify which keys to track. The terminal emits a `hold` event when a tracked key hold begins and again when it ends.

## [19.7.0] - 2026-12-15

### Added

- Paced snapshots: `hello.ackSnapshot` (the guest acknowledges what it receives) and the guest frame `snapshot-ack` (`{ frames }`, the cumulative count of `welcome` and `snapshot-chunk` frames received on the current relay connection), so a host keeps only a few chunks in the relay's buffer toward that guest. An older host ignores both; toward an older guest the host sends unpaced (protocol version unchanged).
- The `history-paging` feature for long sessions: `hello.pagedHistory` (the guest accepts a truncated snapshot), `welcome.truncated` (`{ omitted, firstOmittedId }`: the host sent only the newest turns), the guest frame `fetch-history` (`{ reqId, beforeEntryId }`) and its reply `history` (`{ reqId, entries, remaining, error? }`, `remaining: 0` ends the session's start). An older host or guest ignores every new field (protocol version unchanged).
- `PersonalSettings.private` (default `PERSONAL_DEFAULTS.private`, false) and `PersonalSettingsPatch.private`: the Personal agent's _Private (local models only)_ setting, and `PersonalReviewStatus.skipped` gains `"private-unavailable"`. An older companion sends no `private`; the app then hides the choice.
- `CollabFeature` gains `"private"`, advertised in `welcome.features` by a private session's host.
- `@oh-my-pi/pi-wire/accounts`: the provider accounts contract: the companion request `accounts` (`AccountsRequest`: list, or `use` an `AccountChoice` first, `identityKey: null` for automatic), its reply (`AccountRow`: `provider`, `identityKey`, `orgName?`, `email?`, `accountId?`, `preferred`), the `canAccounts` field of the `hosts` frame, and `parseAccountChoice` for the companion to check a choice before it runs `omp`. An older companion or app ignores every new field (protocol version unchanged).
- `@oh-my-pi/pi-wire/terminal`: the interactive terminal contract (docs/collab.md, _Interactive terminal_): the companion requests `terminal-open` (`TerminalInfo`: id, instance, cwd, shell, size, start time, exit), `terminal-list`, `terminal-attach` (answered with the info, a base64 replay of the newest output and its end offset), `terminal-close`, and the unanswered `terminal-input` (base64 bytes), `terminal-resize` and `terminal-detach`; the pushes `terminal-output` (`from` offset plus base64 bytes, so a client can drop overlap and notice skipped output) and `terminal-exit` (`TerminalExit`: code or signal); and the limits both sides enforce (`TERMINAL_MAX`, `TERMINAL_ORPHAN_MS`, `TERMINAL_MAX_INPUT_BYTES`, `TERMINAL_MAX_COLS`, `TERMINAL_MAX_ROWS`). A companion advertises the feature with `canTerminal` on its hosts frame.
- `@oh-my-pi/pi-wire/hibernate`: the session hibernation contract (docs/collab.md → _Hibernating idle sessions_): the `hibernate-settings` and `hibernate` requests (`HibernateRequest`) and their replies (`HibernateReply`), `HibernateSettings` with `HIBERNATE_AFTER_CHOICES` (minutes; `0` is off) and its parser, `HibernatedSession` (kept `instanceId`, folder, model, `sandboxed`, the launch's `maxCostUsd`), and `HibernateRefusal` (including `unknown-launch`, for a session whose launch the companion did not record) with `hibernateRefusalText`, the sentence that says why a session is not hibernated. The companion's `hosts` frame gains optional `canHibernate` and `hibernated`; both are absent from companions that predate hibernation.
- `@oh-my-pi/pi-wire/vm`: the virtual machine contract (docs/vm-sessions.md): the companion requests `vm-list`, `vm-create` (`VmCreateOptions`: name, repos, `cpus`, `memoryGiB`, `diskGiB`, `network`, `dailyCostUsd`), `vm-action` (`VmAction`: start, stop, reset, delete) and `vm-pair`, their replies, `VmEntry` (the `omp vm list --json` VM plus the optional `busy` job and `pairUrl`), `VmReadiness`, the `canVms` field of the `hosts` frame, and the checks the companion applies before it runs a command (`VM_NAME_PATTERN`, `VM_REPO_PATTERN`, size ranges, `vmCreateProblem`). An older companion or app ignores every new field (protocol version unchanged).
- `@oh-my-pi/pi-wire/personal`: the Personal agent's second memory mode, "chat-tree" (one chat that never ends; docs/personal-chat-tree.md). New optional `PersonalSettings.memoryMode` and `PersonalSettingsPatch.memoryMode` (`PersonalMemoryMode`: `"recall"`, the default, or `"chat-tree"`; absent = `recall`), `PersonalStatus.chatTree` (`PersonalChatTreeStatus`: `messages`, `nodesPending`, `viewBytes`, `compactionsFailed`; only in chat-tree mode), `PERSONAL_DEFAULTS.memoryMode`, and the `canPersonalChatTree` field of the `hosts` frame. In chat-tree mode `nextRolloverAt` is `null` and `personal-control` `restart` restarts the session without a handoff. An older companion or app ignores every new field (protocol version unchanged).
- `@oh-my-pi/pi-wire/bakeoff`: taking a bake-off out of the app, and bake-offs of a folder that is not a git repository. New companion requests `bakeoff-patch` (`{ id, entry }`, answered with the entry's code as `git diff --binary` text against the base; refused when the code is gone or there is none, or over the new `BAKEOFF_MAX_PATCH_BYTES`, 5 MB) and `bakeoff-folder` (`{ cwd }`, answered with the new `BakeoffFolder`: `git`, `files`, `name`), new optional `BakeoffEntry.patch` (`{ ok: true }` or `{ ok: false, reason }`, set by `bakeoff-get`) and `Bakeoff.folder`, and the capabilities `canBakeoffPatch` and `canBakeoffFolder`. A companion without them lists and starts bake-offs of a repository as before; the report is built in the app from existing data. Protocol version unchanged.
- `@oh-my-pi/pi-wire/quiz`: a quiz can be about a session's topic, design and implementation instead of a diff. New optional `QuizCreate.subject` (`"changes"` by default, or `"session"`, which needs `sessionId` and `cwd` and takes no `ref`, `base`, `pr` or `stack`) and `QuizCreate.focus` (`QuizFocus`: `"mixed"` by default, `"understanding"`, `"design"`, `"implementation"`), `Quiz.about` / `Quiz.focus` and the same on `QuizSummary`, `QuizQuestion.session` (`QuizSessionRef`: a message's entry id, its role and a quoted passage) and `QuizQuestion.background` (a question of general background knowledge, with no citation), `QuizQuestion.refs` that may now be empty, the `quiz-folder` request (`QuizFolder`: git, code, file count, name) and the `canQuizTopic` capability, plus `QUIZ_FOCUSES`, `QUIZ_DEFAULT_FOCUS` and `QUIZ_STAKES_TOPIC_SHARE` (the share of design and understanding questions in a high-stakes quiz). A quiz of a folder that is not a git repository has a part head of `{ commit: "folder" }`. `QUIZ_VERSION` is unchanged and an older stored quiz reads as before.
- `@oh-my-pi/pi-wire/stakes`: the "High-stakes session" format (`StakesStatus`, `StakesSettings`, `QuizStakes`, `StakesState` with `formatStakesState` / `parseStakesState` for the per-checkout state file the companion publishes, `quizPassed` and `isPassMark` for the exact pass-mark comparison, `stakesStateKey`, the file and refusal-message constants), the companion requests `stakes-get`, `-set`, `-quiz` and `-settings`, the `stakes-changed` push, the `canHighStakes` capability, `highStakes` on host rows, `stakes` on a `git-review` answer and on `QuizGetAnswer`, and `stakes` on `QuizSummary`. Every new field is optional, so an older companion or app ignores them.
- `@oh-my-pi/pi-wire/spar`: the "Sparring partner" format (`Spar`, `SparPoint`, `SparTurn` with a `push`/`partly`/`concede` move, `SparRecord` and its outcome and reveal, `SparRun`, `SparSummary`, `SparCreate`, `scoreSpar`, limits such as `SPAR_MAX_POINTS`, `SPAR_MAX_ROUNDS`, `SPAR_DEFAULT_MAX_COST_USD`, and `SPAR_DESIGN_PATH` for `@design` citations), the companion requests `spar-list`, `-create`, `-get`, `-reply`, `-close`, `-again`, `-excerpt` and `-delete`, the `spar-changed` push and the `canSpar` capability. A spar's case files are never part of any reply.
- `@oh-my-pi/pi-wire/quiz`: the "Quiz me" format (`Quiz`, `QuizQuestion` with verified `path@line@token` citations, `QuizVerdict`, `QuizAttempt`, `QuizScore`, `scoreAttempt`), the companion requests `quiz-list`, `-create`, `-get`, `-answer`, `-retry`, `-excerpt`, `-delete` and `-stack`, the `quiz-changed` push and the `canQuiz` capability.
- `@oh-my-pi/pi-wire/bakeoff`: the "Design bake-off" format (`Bakeoff`, `BakeoffEntry`, `BakeoffResult`, `BakeoffMetric`, `splitBakeoffBudget`, `isMeasuredMetric`), the companion requests `bakeoff-list`, `-judge`, `-create`, `-get`, `-excerpt`, `-stop`, `-take`, `-review` and `-delete`, the `bakeoff-changed` push and the `canBakeoff` capability.
- `@oh-my-pi/pi-wire/personal` and `/personal-ipc`: the opt-in Personal agent contracts (docs/personal-agent.md). `personal-*` companion requests and the `personal-changed` push (status, setup/enable/disable/control, settings, memory search/get/retract/pin/export, About you, proposals, digests, inbox, answers, events), the `canPersonal` and `personalRev` fields of the `hosts` frame and `personal` on a host row, and the session channel (`PersonalEvent` with owner-trust HMAC form, `PersonalOrigin`/`personalEntryOrigin`, `NotifyOwnerInput`, `POST /personal` and `POST /event` bodies, limits). `CollabPromptDetails.origin` and `Schedule.deliverTo: "personal"` are new optional fields (protocol version unchanged).
- Added `personal-backup-now` to `@oh-my-pi/pi-wire/personal` (optional; makes a backup now, answers `{ ok, error?, status }`, refused while one runs) and an optional `replacesCount` on `PersonalMemory` (how many memories this one replaced).
- `@oh-my-pi/pi-wire/blueprint`: the architecture map format (`Blueprint`: layered diagrams of nodes and edges, each citing code as `path@line@token`, with added/modified/removed marks for diff maps), the companion requests `blueprint-list`, `-create`, `-get`, `-excerpt`, `-delete` and `-refs`, the `blueprint-changed` push and the `canBlueprint` capability.
- The `permission-mode` feature (`session-cmd` `permission` with `supervised` or `full`, reported as `SessionState.permission`) and `welcome.agent` (`AgentRef`, `{ id, name }`), set by hosts that run another vendor's coding agent (protocol version unchanged).
- The `queue-edit` and `mentions` features: `SessionCommand` `queue-edit`, `queue-move` and `queue-steer` (with `session-cmd` `id`, `index`, `mentions`), `SessionState.followUpIds`, and `PromptMention` (`{ kind: "pr", number, title, url }` | `{ kind: "session", id, title }`) on `prompt.mentions`.
- The `pr-watch` feature: `session-cmd` `pr-watch` (arg: a pull request reference, empty = the host's current branch) and `pr-unwatch` (arg: a `key`), `SessionState.prWatch` (`WirePrWatch`: key, repo, number, url, title, state, checks, conflict, review, wakes, queued, error), and `@oh-my-pi/pi-wire/pr-watch`: the pull request event logic shared by omp and the companion (`diffPr`, `PrWakeQueue`, `fetchPrSnapshot` with ETag-conditional requests, `parsePrRef`) and the file channel types (`PrWatchFile`, `PrInboxEntry`, `PrCompanionBeat`) (protocol version unchanged).
- The `turn-diff` and `receipts` features: `session-cmd` `turn-diff` (arg: a prompt entry id), `session-diff` and `receipts`, answered by the targeted `turn-diff` frame (`scope`, `entryId`, `files` as `TurnDiffFile`, `spansTurns`, `omitted`, `reason`) and `receipts` frame (`SessionReceipts`: `ReceiptFile`, `ReceiptCommand`, `ReceiptApproval`, `ReceiptSubagent`) (protocol version unchanged).
- The `approval-grants` feature: a `select` `CollabUiRequestDraft` may carry `approval` (`CollabUiApproval`: `tool`, `rule?`, `guestProject`, `choices` as `{ label, kind: CollabApprovalChoiceKind }[]`) so a client can show Allow once / Always allow (session, project) / Deny / Deny always (protocol version unchanged).
- The `inspect` feature: `session-cmd` `inspect` and `preview-request`, answered by the targeted `inspect` frame (`InspectRow`: seq, entryId, at, model, ttftMs, durationMs, input, output, cacheRead, cacheWrite, cost, stopReason, error, `injected` as `InspectInjected` with `InspectInjectedKind`; `total`) and `request-preview` frame (`RequestPreview`: source `request` | `context`, model, tokens, messages, tools, text, truncated, note) (protocol version unchanged).
- The `usage-limits` feature: `usage-limits`, `resume-at-reset` and `resume-cancel` session commands, the `usage-limits` host frame (`WireLimitWindow[]`, `fetchedAt`), and `SessionState.limited` (`SessionLimited`: `kind`, `provider`, `until`, `resumeAt`) (protocol version unchanged).
- The `cache-stats` feature and `SessionState.cache` (`SessionCacheStats`: the last request's `CacheRequestStat`, session hit %, miss count, and the recent `CacheMiss` list with `CacheMissReason` causes) (protocol version unchanged).
- The `undo` feature: `undo` and `redo` session commands, `SessionState.redoTurns`, and the targeted `turn-undone` host frame (`kind`, the undone prompt's `text`/`images`, `staleText`, `files`, `skipped`, `filesUnavailable`) (protocol version unchanged).
- The `profiles` feature: `session-cmd` `profile` (arg: a profile name), `welcome.profiles` (`WireProfile`: name, description; writers only) and `SessionState.profile` (the active profile) (protocol version unchanged).
- The `context-items` feature: `session-cmd` `context-items` and `context-prune` (arg: a row id), answered by the targeted `context-items` frame (`ContextItemRow`: id, kind, label, tokens, share, prunable; `usedTokens`, `contextWindow`, and `pruned` after a prune) (protocol version unchanged).
- The `spend-cap` feature and `SessionState.spend` (`SessionSpend`: spent, cap, `capped`), present while the host's session has a spend cap (protocol version unchanged).
- `hello.resume` and `hello.zip` guest fields, `welcome.resumed`, and the `ZIP_MARKER` / `ZIP_MIN_BYTES` constants for resuming from a known entry and compressed frames (protocol version unchanged).
- `rename` session command: `session-cmd` with the new session name as `arg`.
- `CollabFeature` and `welcome.features`; `prompt.deliver: "follow-up"`; `rewind` and `unqueue` session commands; `SessionState.followUps`; the `branch` host frame for active-path changes (protocol version unchanged).
- The `commands` feature and `welcome.commands` (`CollabCommand`: name, description, argument hint): slash commands a writer may run by sending `/<name> …` as a prompt (protocol version unchanged).
- `CollabCommand.choices` (`CollabCommandChoice`: value, label, description) and `CollabCommand.switchesSession`: suggested arguments for a slash command, and a marker for the commands that replace the host's session (`/new`, `/resume`, `/fork`), which end the room (protocol version unchanged).
- `LOCAL_RELAY_LINK_PARAM`, `normalizeLocalRelayUrl`, and `ParsedCollabLink.localWsUrl`: a collab link may append `?local=<host>:<port>` naming a loopback relay that serves the same room on the host's computer; only `localhost`, `127.0.0.1`, and `[::1]` with an explicit port are accepted (protocol version unchanged).
- The `rewind-files` feature: `session-cmd` `rewind` takes `restoreFiles` to also restore the files the dropped turns changed, `rewind-preview` asks what that would change, `redo-files` undoes the last restore; the host answers with the targeted `rewind-preview` and `files-restored` frames (`RewindFilesPlan`: files reverted, removed, recreated) (protocol version unchanged).
- `@oh-my-pi/pi-wire/schedule`: the schedule types shared by the companion, the web app and omp (`Schedule`, `ScheduleWhen` with `cron` and `interval` kinds, `CatchUpPolicy`, `createdBy`), the cron parser and next-run maths with daylight-saving rules (`parseCron`, `nextRunAfter`, `nextRuns`, `parseScheduleWhen`), their wording (`describeCron`, `describeWhen`, `formatRunTime`), and the companion's local schedule channel contract (`SCHEDULE_IPC_FILE`, `ScheduleIpcRequest`, `ScheduleIpcReply`).
- `BlueprintExcerptRef` (a `BlueprintRef` with optional `from`/`to`, 1-based inclusive) on the refs of `blueprint-excerpt`, `quiz-excerpt`, `spar-excerpt` and `bakeoff-excerpt`, the optional `BlueprintExcerpt.total` (lines in the file) in the answer, and `BLUEPRINT_EXCERPT_STEP` (20), `BLUEPRINT_EXCERPT_MAX_LINES` (2,000 an excerpt) and `BLUEPRINT_EXCERPT_MAX_RANGES` (20 ranged refs a request): a viewer can show more of the code around a citation. An older companion ignores the range and answers the default window without `total`, so a viewer offers no "show more" (protocol version unchanged).
- `@oh-my-pi/pi-wire/disk`: the disk guard format (`DiskGuardSettings` with its limits and defaults, `DiskState`, `DiskVolume`, `DiskCandidate`, `DiskArtifact`, `DiskClean`, `DiskHealth`, `diskMarginBytes`, the `DISK_ROUTE` a low-space notification opens), the companion requests `disk-guard`, `disk-scan` and `disk-clean`, the `canDiskGuard` capability and `disk` (`DiskHealth`) on the `hosts` frame. Every new field is optional, so an older companion or app ignores them.
- Added `waiting` on agent tray cards: the agent runs, but its current call only waits on its own agents or jobs.
- TSP `toggle` also accepts the `open` state Tern sends for menus and selectable controls, including the item id when supplied.
- Added TSP `live-audio` support so terminal viewers can host a program’s live voice audio. The feature adds `audio-endpoints`, `live-levels`, and `live-ended` events and `live-offer`, `live-answer`, `live-mute`, and `live-close` queries.
- TSP `change` events now accept a string `value` when a pasted-text chip (`omp.composer.chip` with `kind: "paste"`) is edited.
- TSP `diff` props now accept `stream` to indicate that a diff is still arriving. In automatic layout mode, Tern keeps the diff in a unified view until it is complete.
- TSP `tool` props now accept `expired` for calls that time out without producing output. Tern displays a strikethrough on the tool icon for these calls.

## [19.4.10] - 2026-12-09

### Added

- The collaboration `SessionState` API now exposes `isCompacting` and `isRetrying` so clients can tell when a session is compacting or retrying ([#22275](https://github.com/can1357/oh-my-pi/pull/22275) by [@asuffield](https://github.com/asuffield)).

## [19.4.9] - 2026-12-08

### Added

- Track which programs shell calls and jobs run, in execution order. Command details are available as `omp.tape.cmd` rows within `omp.tape.span` and by program name in `AgentProgress.currentToolCommands` and `AgentProgress.recentTools[].commands`.

## [19.4.8] - 2026-12-07

### Added

- Added `continueShortcuts` to the collaboration `SessionState` API ([#22034](https://github.com/can1357/oh-my-pi/issues/22034)).
- Added `icon` and `meta` to `TspCardProps` so cards can show a named icon in the header and muted text after it.

### Fixed

- Collaboration clients can now restart an incremental transcript read if a transcript rewrite invalidates their cursor ([#21460](https://github.com/can1357/oh-my-pi/pull/21460) by [@sjawhar](https://github.com/sjawhar)).

## [19.4.5] - 2026-12-05

### Added

- `el` node kind (`TspElProps`: plain HTML elements styled by program stylesheets) and the `s` stylesheet verb (`TspStylesheet`)

## [19.4.4] - 2026-12-04

### Added

- Added `chatPart` to every node's common props: the part a block of `main` plays in a transcript (`note`, `notice`, `reply` and the rest of Tern's chat parts) ([#21508](https://github.com/can1357/oh-my-pi/pull/21508) by [@Xytronix](https://github.com/Xytronix))

## [19.4.1] - 2026-12-01

### Added

- Added an `interrupted` flag on `omp.assistant` blocks. It's set when a reply stops early, for example when it's aborted. Hosts can use it to treat the reply as unanswered and keep the earlier work open. An Esc interrupt doesn't show a label.
- Added a `tool` field on `omp.tape.span` rows. It holds the raw name of the tool the span records, such as `read` or `bash`. Spans for tool results and job lifetimes don't include it.

## [19.4.0] - 2026-11-30

### Added

- Added the TSP `actions.swipe` prop. Dragging a node past the threshold toward a side that has an action throws the node off in that direction and sends that action.
- Added `TspPickerMark.blob`, a square picture that a picker mark shows in place of its icon and initials.
- Added the TSP picker option `flow: "up"` for `bar` searches, which lists entries upward from the bar with the first item in the bottom row. Also added the `completion` option: the text appended to the query when the selected item is accepted, shown dimmed after the query in the bar.
- Added `open` and `reveal` on agent rows to unfold a row inline as a thread, and `status` on `md` marks for fleet mention chips.
- Added the Tape timeline. An `omp.tape` column (`start`, `now`, `follow`) holds `omp.tape.lane` columns (`ref`, `name`, `kind`, `status`, `meta`), and each lane holds `omp.tape.span` rows (`t0`, `t1`, `state` of `run`/`ok`/`err`, `label`, `target`).
- Added `hub` on `omp.tray`. For hosts that don't show a tray, an `agents.open` action on the tray opens the agent hub.

## [19.3.0] - 2026-11-28

### Added

- Added the TSP `meter` style `wave`, which uses animated bars to show live voice or audio levels.
- Added the TSP picker’s `bar` search mode, which shows a search field beside the list and renders `scopes` as buttons that emit a `scope` action with the selected value. The picker’s caret `anchor` now accepts a `query` range (`[from, to]`) so users can see and edit the anchored query in the search bar instead of the editor.

## [19.2.1] - 2026-11-25

### Added

- Added the TSP `annotate` image action, including its `change` event for delivering the annotated picture.
- Added shared collab link support for generating, formatting, parsing, and normalizing relay-based collaboration links.

## [19.2.0] - 2026-11-25

### Added

- Added a TSP checkout event to indicate when a pane displays its checkout view.
- Added a waiting state for agent tray cards when an agent is running but waiting on its own agents or jobs.
- Extended the TSP toggle event to support the open state used by menus and selectable controls, including the selected item ID when available.

## [19.1.0] - 2026-11-21

### Added

- Added `toolIntentLabel` for displaying the brief prefix of a structured tool-call intent.
- Added clickable shell-command steps with output selection and visual highlighting of the currently displayed step.
- Added a terminal `features` event for notifying clients when terminal settings change.
- Added collaboration guest support for resuming sessions and delivering queued messages, plus `followUp` prompts.

## [19.0.0] - 2026-11-18

### Added

- Added tray state and interaction properties, including focus, peek, quiet, main status, item references, card status and actions, and event state.
- Added layout transition properties to nodes for coordinating layout animations.
- Added support for folding a dock composer into its compact row.

## [18.22.0] - 2026-11-16

### Added

- Added optional picker icons for tooltips and accessible names, plus an option to control the placement of the search interface.
- Added buttons, menu, and document component kinds, including menu-row action state changes and document text editing, commenting, and uncommenting events.

## [18.18.6] - 2026-11-09

### Added

- `actions.hold` (`TspMenuEntry[]`): what a long press on a touch screen offers, beside `actions.menu`; and `toast`'s `action` / `label` props for a button on the toast

## [18.18.0] - 2026-11-07

### Changed

- `ShellTrace` fields that carry values from the run (argv, assignments, redirect targets, unlocated unit sources, diagnostics) are `ShellTraceBytes`: a string when the bytes are UTF-8, otherwise the raw byte values. `isShellTrace` accepts both forms

## [18.17.0] - 2026-11-06

### Added

- Added shell trace visualization: `ShellTrace` model and TSP `shell` kind for shell runs, node state, and layout.
- Code views gain score-based line shading, labeled collapsible folds with notes, tones, and hover cards, and an overview strip.

## [18.16.0] - 2026-11-02

### Added

- Added the collab envelope helpers `packEnvelope`, `unpackEnvelope` and `rewriteEnvelopePeer`

## [18.14.2] - 2026-10-31

### Added

- Added `nums` to `code` props (`TspCodeProps`): each line's number, so one block can show non-contiguous lines with `…` gap rows where the numbers jump.
- Added the TSP `button` kind (`TspButtonProps`: label, icon, keycaps, `default`/`primary`/`quiet`/`danger` variants, `sm`/`md` sizes, pressed, disabled with a reason, busy) and `tabs` `variant: "segmented"`.

## [18.14.0] - 2026-10-29

### Added

- Added the TSP `json` kind for displaying raw JSON values as interactive, expandable trees in the terminal.
- Added `TspEditorProps.typeahead` support so programs that cannot yet read input can preserve typed text, display it at the caret, and submit it when input becomes available.

## [18.13.3] - 2026-10-28

### Changed

- Updated Bun engine requirement to ≥1.4.4

### Removed

- Removed `TspPalette` definition and `t` verb from the protocol specification

## [18.12.3] - 2026-10-19

### Added

- Added `min`, `max` and dashed reference `marks` to bars/spark `chart` nodes, a `tone` per series column, and the common `hovercard` prop: a node tree Tern floats over the node while the pointer rests on it

## [18.10.2] - 2026-10-12

### Added

- Added `TspPickerMark.icon`: an icon a picker mark draws instead of its initials when the terminal has it (`provider:<id>` names a model provider's logo)

## [18.8.8] - 2026-10-10
- The `prompt-model` feature: `prompt.model` (`provider/id`) and `prompt.thinking` run one prompt on another model and thinking level, and `WireModel.thinkingLevels` lists the levels each offered model accepts (protocol version unchanged).

### Added

- Added `TspToolProps.command` (the command line Copy command copies), `TspToolProps.preview: "children"` (the collapsed body stays whole while its children clamp) and `TspCodeProps.preview`

## [18.8.0] - 2026-10-07

### Changed

- Updated `TspEditorProps.placeholder` and `TspInputProps.placeholder` to accept `TspText`, enabling styled placeholder text.

## [18.5.1] - 2026-10-03

### Added

- Added support for submitting explicit prompts to live editable composers without simulating keyboard input.

## [18.4.11] - 2026-10-02

### Added

- Added support for agent completion estimates in the wire protocol.

## [18.4.9] - 2026-10-01

### Added

- Added terminal scrolling support through the TSP scroll operation, allowing keyboard scrolling of the terminal scroller when supported.
- Added a terminal focus event for requesting keyboard focus on editors and inputs, or returning focus to the preferences sheet.

## [18.4.6] - 2026-10-01

### Added

- Added the `TspMeterMark` component for marking a position on a meter track with a custom icon and a total value that defines the full span of the track.

## [18.4.4] - 2026-09-29

### Added

- Added the Tern Surface Protocol wire contract (`@oh-my-pi/pi-wire`): message framing constants, the component vocabulary, document ops, frames, the handshake and terminal events that let omp render natively in terminals that speak it

## [18.2.11] - 2026-09-23

### Added

- Added public API contract and authentication schemas for the Skillshare registry.

## [18.2.5] - 2026-09-17

### Added

- Added the `omp stream` wire contract (`@oh-my-pi/pi-wire/stream`) for pane screen updates, viewer snapshots and chat, channel metadata, and `live.omp.sh` stream routes.
- Added authentication support for stencil.so streams, including user identity in welcome messages, channel ownership metadata, and explicit unauthorized and forbidden close codes.

### Changed

- Restricted channel names to the Stencil-compatible alphanumeric-and-underscore format and derived host channels from authentication tokens rather than URL path segments.

## [16.3.0] - 2026-07-02

### Breaking Changes

- Upgraded the collaboration protocol to version 3. Guests using version 2 will now be rejected during the handshake with a protocol-mismatch error.

### Added

- Added support for interactive UI request and response frames, enabling browser guests to respond to prompts initiated by the host.

## [16.1.8] - 2026-06-20

### Breaking Changes

- Bumped `COLLAB_PROTO` to `2`. The `welcome` host frame now carries metadata only (`header`, `state`, `agents`, `entryCount`, optional `readOnly`) — the transcript moves to a new `snapshot-chunk` host frame (`{ entries: SessionEntry[]; final: boolean }`) sent immediately after the welcome. Hosts split large snapshots into multiple chunks; the last chunk carries `final: true`. Old guests speaking proto v1 are rejected with the existing protocol-mismatch error. ([#3144](https://github.com/can1357/oh-my-pi/issues/3144))

## [15.12.4] - 2026-06-13

### Changed

- Changed `WireModel.contextWindow` and `ContextUsage.contextWindow` to `number | null` to allow representing unavailable context-window values

## [15.12.0] - 2026-06-12

### Added

- Added `readOnly` flags to participant and session payload types to indicate when a guest is connected via a read-only (view) link
- Added `writeToken` to `GuestFrame` hello payloads and parsed collaboration links so full-access links can carry and expose a write-capability token
- Added `ROOM_KEY_BYTES` and `WRITE_TOKEN_BYTES` constants for room key and write-token sizing in the wire protocol
- Added `DEFAULT_SHARE_URL` (`https://my.omp.sh/s`), the default share viewer/upload base for `/share` links

## [15.11.8] - 2026-06-12

### Added

- Added shared collab live-session wire contracts for the host CLI and browser guest client.
