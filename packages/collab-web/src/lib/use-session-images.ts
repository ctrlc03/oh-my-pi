import { useEffect, useMemo } from "react";
import { loadFileBlob } from "../components/viewer/file-blob";
import type { CompanionClient } from "./companion";
import { imageMime, viewerKind } from "./file-viewer";

/**
 * Largest image a reply's embed loads on its own: it is read whenever the reply is on screen, through the same
 * companion link as everything else, so a big screenshot must not hold that link for minutes. Larger ones stay as
 * their alt text; the file viewer still opens them.
 */
const MAX_EMBED_IMAGE_BYTES = 4 * 1024 * 1024;

/**
 * Reads the images replies embed by their path in the session's folder (`<img src="docs/arch.png">`) through the
 * companion, as the file viewer does, into object URLs: one read per path while the session stays open, all released
 * when it closes. Undefined without a companion session to read from.
 */
export function useSessionImages(
	client: CompanionClient | null,
	instanceId: string | null,
): ((path: string) => Promise<string | null>) | undefined {
	const cache = useMemo(() => new Map<string, Promise<string | null>>(), [client, instanceId]);
	useEffect(
		() => () => {
			for (const pending of cache.values())
				void pending.then(url => (url === null ? undefined : URL.revokeObjectURL(url)));
			cache.clear();
		},
		[cache],
	);
	return useMemo(() => {
		if (client === null || instanceId === null) return undefined;
		return (path: string) => {
			const known = cache.get(path);
			if (known !== undefined) return known;
			const loading = (async (): Promise<string | null> => {
				if (viewerKind(path) !== "image") return null;
				const meta = await client.requestFile(instanceId, path);
				if (meta.size > MAX_EMBED_IMAGE_BYTES) return null;
				const blob = await loadFileBlob({
					client,
					instanceId,
					path,
					version: meta.version,
					limit: MAX_EMBED_IMAGE_BYTES,
					mime: imageMime(path) ?? undefined,
				});
				return URL.createObjectURL(blob);
			})().catch(() => null);
			cache.set(path, loading);
			return loading;
		};
	}, [client, instanceId, cache]);
}
