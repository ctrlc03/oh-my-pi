import { Radar } from "lucide-react";
import type { ReactNode } from "react";
import { useMemo } from "react";
import type { ComputerHandle } from "../../lib/computers";
import { collectMission, LOUD_STATES, missionCounts, summaryParts, summaryText } from "../../lib/mission";
import { openMission } from "../../lib/mission-ui";
import { shortcutKeys, useOverrides } from "../../lib/shortcuts";
import { Orb } from "./MissionBoard";

/** Mission control's summary as one button for the sessions sidebar: what works and what waits, live; it opens the pane. */
export function MissionPulse({ computers }: { computers: readonly ComputerHandle[] }): ReactNode {
	useOverrides();
	const counts = useMemo(() => missionCounts(collectMission(computers).sessions), [computers]);
	const loud = summaryParts(counts).filter(part => LOUD_STATES.includes(part.state));
	return (
		<button
			type="button"
			className="ms-pulse"
			onClick={openMission}
			aria-label={`Open Mission control: ${summaryText(counts)}`}
			title="Open Mission control"
			data-shortcut={shortcutKeys("mission")}
		>
			<Radar size={14} className="ms-heading-icon" />
			{loud.length === 0 && <span>All quiet</span>}
			{loud.map(part => (
				<span key={part.state} className={`ms-pulse-part ms-${part.state}`}>
					<Orb state={part.state} /> <b>{part.count}</b> {loud.length === 1 && part.word}
				</span>
			))}
		</button>
	);
}
