import type { ReactNode } from "react";
import type { ConnectionPhase, GuestSnapshot } from "../../lib/client";

export interface BannersProps {
	phase: ConnectionPhase;
	endedReason: string | null;
	loading: GuestSnapshot["loading"];
	/** A transcript is already on screen (a replica saved on this device, or the connection before this one). */
	hasEntries: boolean;
	onRejoin(): void;
	onNewLink(): void;
}

/** What the connection banner says while the link is not live; null for the phases that have none. */
export type BannerNotice = { text: string; kind: "plain" | "progress" | "compact" };

/**
 * The words of the pill shown while connecting, joining or reconnecting. With nothing on screen it is the full banner,
 * with the load percentage. With a transcript already there the load is no news: the pill shrinks to a word that
 * phones keep (their header has no status chip) and wide screens drop, since the header's chip says the same.
 */
export function bannerNotice(
	phase: ConnectionPhase,
	hasEntries: boolean,
	loading: GuestSnapshot["loading"],
): BannerNotice | null {
	if (phase !== "connecting" && phase !== "waiting" && phase !== "reconnecting") return null;
	if (hasEntries) return { text: phase === "reconnecting" ? "Reconnecting…" : "Syncing…", kind: "compact" };
	const progress = loading && loading.total > 0 ? ` ${Math.floor((loading.received / loading.total) * 100)}%` : "";
	if (phase === "connecting") return { text: "Connecting to relay…", kind: "plain" };
	return {
		text: `${phase === "waiting" ? "Joining session" : "Reconnecting"}…${progress}`,
		kind: progress ? "progress" : "plain",
	};
}

export function Banners({ phase, endedReason, loading, hasEntries, onRejoin, onNewLink }: BannersProps): ReactNode {
	const notice = bannerNotice(phase, hasEntries, loading);
	if (notice !== null) {
		// The header's status chip already says this wherever it fits; the banner carries it on phones, and the load
		// percentage (only with nothing on screen yet) everywhere.
		const bannerClass = notice.kind === "plain" ? "sh-banner" : `sh-banner sh-banner-${notice.kind}`;
		return (
			<div className={bannerClass} role="status">
				<span className="sh-banner-dot" />
				{notice.text}
			</div>
		);
	}
	if (phase === "ended") {
		return (
			<div className="sh-ended" role="alertdialog" aria-label="Session ended">
				<div className="sh-ended-card">
					<div className="sh-ended-title">Session ended</div>
					{endedReason && <div className="sh-ended-reason">{endedReason}</div>}
					<div className="sh-ended-actions">
						<button type="button" className="sh-btn sh-btn-primary" onClick={onRejoin}>
							Rejoin
						</button>
						<button type="button" className="sh-btn" onClick={onNewLink}>
							Other sessions
						</button>
					</div>
				</div>
			</div>
		);
	}
	return null;
}
