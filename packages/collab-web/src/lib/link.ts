/**
 * collab-web's entry point for the collab link and wire-envelope helpers. They
 * are implemented in `@oh-my-pi/pi-wire` and shared with the coding-agent host.
 *
 * Link format: `wss://<host[:port]>/r/<roomId>.<base64url-32-byte-key>`
 * Wire envelope: `[4B uint32 BE peerId][sealed payload]` — the guest always
 * sends peerId 0; the relay rewrites it to the sender's id.
 */

import { formatCollabLink, parseCollabLink } from "@oh-my-pi/pi-wire";

export type { ParsedCollabLink } from "@oh-my-pi/pi-wire";
export {
	COLLAB_PROTO,
	DEFAULT_RELAY_URL,
	decodeBase64Url,
	ENVELOPE_HEADER_LENGTH,
	encodeBase64Url,
	formatCollabLink,
	generateRoomId,
	LAN_RELAY_LINK_PARAM,
	LOCAL_RELAY_LINK_PARAM,
	MAX_LAN_RELAYS,
	normalizeLanRelayUrl,
	normalizeLocalRelayUrl,
	packEnvelope,
	parseCollabLink,
	ROOM_ID_BYTES,
	rewriteEnvelopePeer,
	unpackEnvelope,
} from "@oh-my-pi/pi-wire";

/**
 * `link` (a session's control link, a room link, or a web deep link carrying one) with its home network relays replaced
 * by `lanRelays` (`ws://192.168.1.20:7468`; none removes them). The companion rewrites the links it hands out this way:
 * omp builds them knowing only the loopback relay, and the companion alone knows which private addresses it listens on.
 * Everything else in the link (web address, relay, key, write token, `local=`) is kept; a link that does not parse, or
 * an address that is not a private one, leaves it unchanged.
 */
export function withLanRelays(link: string, lanRelays: readonly string[]): string {
	const trimmed = link.trim();
	const parsed = parseCollabLink(trimmed);
	if ("error" in parsed) return link;
	const hash = trimmed.indexOf("#");
	const web = /^https?:\/\//i.test(trimmed);
	// A web address without the link in its fragment is a relay address itself: not one to rewrite.
	if (web && hash < 0) return link;
	const prefix = web ? trimmed.slice(0, hash + 1) : "";
	const wsBase = (ws: string): string => ws.slice(0, ws.indexOf("/r/"));
	let rebuilt: string;
	try {
		rebuilt = formatCollabLink(
			wsBase(parsed.wsUrl),
			parsed.roomId,
			parsed.key,
			parsed.writeToken,
			parsed.localWsUrl === undefined ? undefined : wsBase(parsed.localWsUrl),
			lanRelays,
		);
	} catch {
		return link;
	}
	return `${prefix}${rebuilt}`;
}
