import { Radar, X } from "lucide-react";
import type { ReactNode } from "react";
import type { ComputerHandle } from "../../lib/computers";
import { Sheet } from "../shell/Sheet";
import { MissionBoard } from "./MissionBoard";

export interface MissionControlProps {
	computers: readonly ComputerHandle[];
	onOpenHost(computerId: string, instanceId: string): Promise<void>;
	onClose(): void;
}

/** {@link MissionBoard} in a pane over the whole window. */
export function MissionControl({ computers, onOpenHost, onClose }: MissionControlProps): ReactNode {
	return (
		<Sheet label="Mission control" size="full" onClose={onClose}>
			<div className="sh-sheet-head">
				<div className="sh-sheet-title ms-heading">
					<Radar size={17} className="ms-heading-icon" /> Mission control
				</div>
				<button type="button" className="sh-btn sh-btn-icon" onClick={onClose} aria-label="Close">
					<X size={16} />
				</button>
			</div>
			<MissionBoard computers={computers} onOpenHost={onOpenHost} onOpened={onClose} />
		</Sheet>
	);
}
