/**
 * Live chips for `agent://<id>` and `proc://<id>` in a reply (the terminal draws them as status chips). The Markdown
 * string only says which id a chip names; what the session knows about that agent arrives through
 * {@link MarkdownFleetAccess} (`MarkdownFileAccess.fleet`) and is written into the chips' `data-state` / `title` in
 * the page, so a status change never re-renders (or re-parses) the Markdown.
 *
 * The guest knows its session's agents (`AgentSnapshot`: running, idle, parked, aborted). It has no list of
 * background jobs, so a `proc://<id>` chip shows state only when that id is one of those agents (the terminal looks
 * either scheme up by id too); any other job id stays a neutral chip.
 */
import { useEffect, useMemo, useRef } from "react";
import type { AgentState, ToolRenderHost } from "../../tool-render/types";

/** What chips can read of the session and do with a click. */
export interface MarkdownFleetAccess {
	/** The agent `id` as the session knows it now; undefined for an id that is not one of its agents. */
	agent(id: string): AgentState | undefined;
	/** Opens agent `id`'s transcript, as the app's other agent chips do. */
	open(id: string): void;
	/** Calls `listener` whenever what {@link agent} answers may have changed; returns its unsubscribe. */
	subscribe(listener: () => void): () => void;
}

/**
 * A {@link MarkdownFleetAccess} that reads `host` as it is now and tells subscribers when it changes. Its identity
 * never changes, so a change in the agents reaches only the chips (through the subscription), not every block.
 */
export function useMarkdownFleet(host: ToolRenderHost | undefined): MarkdownFleetAccess {
	const hostRef = useRef(host);
	const listeners = useRef(new Set<() => void>());
	useEffect(() => {
		if (hostRef.current === host) return;
		hostRef.current = host;
		for (const listener of listeners.current) listener();
	}, [host]);
	return useMemo<MarkdownFleetAccess>(
		() => ({
			agent: id => hostRef.current?.agentState?.(id),
			open: id => hostRef.current?.openAgent?.(id),
			subscribe: listener => {
				listeners.current.add(listener);
				return () => listeners.current.delete(listener);
			},
		}),
		[],
	);
}

/** Selector of the chips the `fleet-ref` renderer emits. */
export const CHIP_SELECTOR = "button.tr-chip[data-fleet-id]";

/** Writes each chip under `root`'s state from `fleet`: `data-state` for the stylesheet, `title` for the details. */
export function applyChipStates(root: ParentNode, fleet: MarkdownFleetAccess | undefined): void {
	for (const chip of root.querySelectorAll<HTMLButtonElement>(CHIP_SELECTOR)) {
		const id = chip.dataset.fleetId ?? "";
		const agent = fleet?.agent(id);
		chip.dataset.state = agent?.status ?? "unknown";
		const kind = chip.dataset.fleet === "proc" ? "Background job" : "Agent";
		chip.title = agent
			? `${agent.name}: ${agent.status}`
			: chip.dataset.fleet === "proc"
				? `${kind} ${id}`
				: `${kind} ${id} (not in this session)`;
		chip.disabled = agent === undefined;
	}
}
