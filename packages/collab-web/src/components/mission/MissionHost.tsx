import { Radar } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useMemo } from "react";
import type { ComputerHandle } from "../../lib/computers";
import { closeMission, openMission, useMissionOpen } from "../../lib/mission-ui";
import { type PaletteEntry, usePaletteEntries } from "../../lib/palette";
import { IS_MAC, shortcutFires } from "../../lib/shortcuts";
import { MissionControl } from "./MissionControl";

export interface MissionHostProps {
	computers: readonly ComputerHandle[];
	onOpenHost(computerId: string, instanceId: string): Promise<void>;
}

/** Mission control's shortcut and palette entry, on the start screen and in a session alike, and the pane while it is open. */
export function MissionHost({ computers, onOpenHost }: MissionHostProps): ReactNode {
	const open = useMissionOpen();
	const paired = computers.length > 0;
	usePaletteEntries(
		useMemo<PaletteEntry[]>(
			() =>
				paired
					? [
							{
								id: "app:mission",
								title: "Mission control",
								section: "Computer",
								keywords: ["sessions", "overview", "dashboard", "progress", "activity", "live", "all"],
								icon: Radar,
								shortcut: "mission",
								run: openMission,
							},
						]
					: [],
			[paired],
		),
	);
	useEffect(() => {
		if (!paired) return;
		const onKey = (event: KeyboardEvent): void => {
			if (event.isComposing || event.defaultPrevented || event.repeat) return;
			const target = event.target instanceof HTMLElement ? event.target : null;
			if (!shortcutFires("mission", event, target, IS_MAC)) return;
			// Another sheet on screen keeps its keys; over the pane itself the key closes it.
			if (document.querySelectorAll('[role="dialog"]').length > (open ? 1 : 0)) return;
			event.preventDefault();
			if (open) closeMission();
			else openMission();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [open, paired]);
	return open && paired ? (
		<MissionControl computers={computers} onOpenHost={onOpenHost} onClose={closeMission} />
	) : null;
}
