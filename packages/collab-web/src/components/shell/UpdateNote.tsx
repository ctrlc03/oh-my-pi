import { CircleArrowUp, LoaderCircle } from "lucide-react";
import type { ReactNode } from "react";
import { useState } from "react";
import type { CompanionClient, CompanionRelease } from "../../lib/companion";
import "./health.css";

/** `collab-v19.7.0-2` as it reads in the app: `v19.7.0-2`. */
export function tagLabel(tag: string): string {
	return tag.replace(/^collab-/, "");
}

export interface UpdateNoteProps {
	client: CompanionClient;
	release: CompanionRelease | null;
	/** The computer's name, given when several are paired; undefined: "your computer". */
	computerName?: string;
}

/**
 * "Update to <latest>" for the omp on a computer: shown while the companion knows a newer release and can install it,
 * while an update runs (started from any device), and after one failed. The companion installs the release, then
 * restarts itself, so the app loses it for a few seconds; sessions that are running keep the build they started with.
 */
export function UpdateNote({ client, release, computerName }: UpdateNoteProps): ReactNode {
	const yours = computerName ?? "your computer";
	const [running, setRunning] = useState(false);
	const [outcome, setOutcome] = useState<{ ok: boolean; text: string; from: string | null } | null>(null);
	if (release === null) return null;

	const busy = running || release.updating === true;
	const offer = release.canUpdate && release.updateAvailable && release.latest !== null;
	// A finished update is told about until the companion comes back on the new build.
	const done = outcome?.ok === true && outcome.from === release.current ? outcome : null;
	const failed = outcome?.ok === false ? outcome.text : (release.error ?? null);
	if (!offer && !busy && done === null && failed === null) return null;

	const update = async (): Promise<void> => {
		if (busy || release.latest === null) return;
		const ok = window.confirm(
			`Update omp on ${yours} to ${tagLabel(release.latest)}? This installs the new release and restarts the companion, so the app loses ${yours} for a few seconds. Sessions that are running keep running on the old version until you restart them.`,
		);
		if (!ok) return;
		setRunning(true);
		setOutcome(null);
		try {
			const { output, restarting } = await client.selfUpdate();
			setOutcome({
				ok: true,
				text: restarting
					? "Updated. The companion is restarting on the new version; running sessions keep the old one until they are restarted."
					: output,
				from: release.current,
			});
		} catch (err) {
			setOutcome({ ok: false, text: err instanceof Error ? err.message : String(err), from: release.current });
		} finally {
			setRunning(false);
		}
	};

	return (
		<div className="sh-power sh-update-note" role="status">
			{busy ? <LoaderCircle size={14} className="sh-spin" /> : <CircleArrowUp size={14} />}
			<div className="sh-update-note-text">
				{busy ? (
					<span>
						Updating {yours}
						{release.latest !== null && ` to ${tagLabel(release.latest)}`}… The companion restarts when it is
						done.
					</span>
				) : done !== null ? (
					<span>{done.text}</span>
				) : (
					<>
						{offer && (
							<span>
								{tagLabel(release.latest ?? "")} is out
								{release.current !== null ? ` (${yours} runs ${tagLabel(release.current)})` : ""}.
							</span>
						)}
						{failed !== null && <span className="sh-update-note-bad">The update failed: {failed}</span>}
						{offer && (
							<span className="sh-update-note-sub">
								Sessions that are running keep the old version until you restart them.
							</span>
						)}
					</>
				)}
			</div>
			{offer && !busy && done === null && (
				<button type="button" className="sh-btn" onClick={update}>
					Update to {tagLabel(release.latest ?? "")}
				</button>
			)}
		</div>
	);
}
