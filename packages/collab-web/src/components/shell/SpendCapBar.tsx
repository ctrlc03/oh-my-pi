import type { SessionSpend } from "@oh-my-pi/pi-wire";
import { Gauge } from "lucide-react";
import type { ReactNode } from "react";
import "./spend-cap.css";

export interface SpendCapBarProps {
	/** The host's spend against its cap; absent while no cap is set or when the host predates feature `spend-cap`. */
	spend: SessionSpend | undefined;
}

const usd = (value: number): string => `$${value.toFixed(value >= 0.01 ? 2 : 4)}`;

/** What was spent against the host's cap, e.g. "$0.0123 of $0.01"; the cap is absent from hosts that predate the cost gate. */
function describe(spend: SessionSpend): string {
	return spend.maxCostUsd === undefined ? usd(spend.costUsd) : `${usd(spend.costUsd)} of ${usd(spend.maxCostUsd)}`;
}

/** Shown while the host's session sits at its cost cap: the host refuses its next model request until the cap is raised. */
export function SpendCapBar({ spend }: SpendCapBarProps): ReactNode {
	if (spend === undefined || !spend.capped) return null;
	return (
		<div className="sh-spendcap-bar" role="status">
			<Gauge size={14} />
			<span className="sh-spendcap-msg">{`Cost cap reached: ${describe(spend)}`}</span>
			<span className="sh-spendcap-hint">Raise it on the host with /budget</span>
		</div>
	);
}
