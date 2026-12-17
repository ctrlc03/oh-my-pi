import { LoaderCircle, RefreshCw } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useState } from "react";
import type { CompanionClient, HomeNetworkState } from "../../lib/companion";
import { useRequest } from "../../lib/use-request";

/**
 * The computer's "Home network connections" switch: whether its companion also serves its sessions to other computers on
 * the same network, so they skip the public relay. Off by default, because listening on the network can raise the
 * operating system's "accept incoming network connections" prompt.
 */
export function HomeNetworkSettings({
	client,
	computerName,
}: {
	client: CompanionClient;
	/** The computer's name, given when several are paired so the text can say which one; undefined: "this computer". */
	computerName?: string;
}): ReactNode {
	const load = useCallback(() => client.homeNetwork(), [client]);
	const { state, reload } = useRequest(load);
	return (
		<>
			{state.status === "loading" && (
				<div className="sh-companion-empty sh-file-status">
					<LoaderCircle size={14} className="sh-spin" /> Loading…
				</div>
			)}
			{state.status === "error" && (
				<div className="sh-tree-error">
					<div className="sh-connect-error">{state.message}</div>
					<button type="button" className="sh-btn" onClick={reload}>
						<RefreshCw size={14} /> Retry
					</button>
				</div>
			)}
			{state.status === "ready" && (
				<HomeNetworkForm client={client} saved={state.value} computerName={computerName} />
			)}
		</>
	);
}

function HomeNetworkForm({
	client,
	saved,
	computerName,
}: {
	client: CompanionClient;
	saved: HomeNetworkState;
	computerName: string | undefined;
}): ReactNode {
	const [current, setCurrent] = useState(saved);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const subject = computerName ?? "this computer";

	const toggle = async (enabled: boolean): Promise<void> => {
		setBusy(true);
		setError(null);
		try {
			setCurrent(await client.homeNetwork(enabled));
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="sh-spend">
			<label className="sh-start-sandbox">
				<input
					type="checkbox"
					checked={current.enabled}
					disabled={busy}
					onChange={e => void toggle(e.currentTarget.checked)}
				/>
				<span className="sh-start-sandbox-text">
					<span className="sh-start-sandbox-title">Home network connections</span>
					<span className="sh-field-hint">
						Let other computers on {subject}&apos;s network open its sessions directly instead of through the
						public relay. Only the desktop app can use this; the web app on https pages cannot. Turning it on may
						make your operating system ask to allow incoming network connections.
					</span>
				</span>
			</label>
			{current.enabled && (
				<div className="sh-field-hint" role="status">
					{current.endpoints.length === 0
						? `${subject} is not on a home network right now; it listens as soon as it is.`
						: `Listening on ${current.endpoints.map(endpoint => endpoint.replace(/^ws:\/\//, "")).join(", ")}.`}
				</div>
			)}
			{error && <div className="sh-connect-error">{error}</div>}
		</div>
	);
}
