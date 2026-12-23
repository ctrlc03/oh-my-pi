import type { ReactNode } from "react";
import { createContext, useContext } from "react";
import { blockTime, useDay } from "../../lib/block-time";

/** When the entry being rendered was saved (ISO); null for content that is still being written. */
export const BlockTimeContext = createContext<string | null>(null);

function Time({ at, className }: { at: string; className?: string }): ReactNode {
	const time = blockTime(at, useDay());
	if (time === null) return null;
	return (
		<time className={className ? `tr-time ${className}` : "tr-time"} dateTime={at} title={time.title}>
			{time.label}
		</time>
	);
}

/** When this block was made; nothing while it is still being written. */
export function BlockTime({ className }: { className?: string }): ReactNode {
	const at = useContext(BlockTimeContext);
	return at === null ? null : <Time at={at} className={className} />;
}
