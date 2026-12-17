import { TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import type { CompanionHealthItem } from "../../lib/companion";
import "./health.css";

/**
 * What the companion found wrong with its computer: tmux missing, the public relay not holding the room, the omp that
 * starts sessions being another build than the companion, scratch sessions impossible. One line each, with what to do
 * about it. Nothing while the computer is fine and from a companion that predates the checks.
 */
export function HealthNote({ items }: { items: readonly CompanionHealthItem[] }): ReactNode {
	if (items.length === 0) return null;
	return (
		<>
			{items.map(item => (
				<div
					key={item.id}
					className={item.level === "error" ? "sh-power sh-power-low sh-health" : "sh-power sh-health"}
					role="status"
				>
					<TriangleAlert size={14} />
					<span>
						{item.message}
						{item.fix !== undefined && <span className="sh-health-fix"> {item.fix}</span>}
					</span>
				</div>
			))}
		</>
	);
}
