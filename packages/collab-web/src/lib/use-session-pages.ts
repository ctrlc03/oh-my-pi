import { useEffect, useMemo } from "react";
import type { CompanionClient } from "./companion";

/**
 * Largest HTML file a reply's `<iframe src="demo.html">` previews. It is read whole into the page as text whenever the
 * reply comes into view, so a big generated bundle stays a link; the file viewer still opens it.
 */
export const MAX_PAGE_BYTES = 512 * 1024;

/** Whether `path` names an HTML file, by its extension (never by sniffing). */
export function isHtmlFile(path: string): boolean {
	return /\.html?$/i.test(path);
}

/**
 * Reads the HTML files replies embed by their path in the session's folder through the companion, as text for a
 * sandboxed `srcdoc` preview: one read per path while the session stays open. A file that is not HTML, is binary, over
 * {@link MAX_PAGE_BYTES} or cannot be read gives null. Undefined without a companion session to read from.
 */
export function useSessionPages(
	client: CompanionClient | null,
	instanceId: string | null,
): ((path: string) => Promise<string | null>) | undefined {
	const cache = useMemo(() => new Map<string, Promise<string | null>>(), [client, instanceId]);
	useEffect(() => () => cache.clear(), [cache]);
	return useMemo(() => {
		if (client === null || instanceId === null) return undefined;
		return (path: string) => {
			const known = cache.get(path);
			if (known !== undefined) return known;
			const loading = (async (): Promise<string | null> => {
				if (!isHtmlFile(path)) return null;
				const file = await client.requestFile(instanceId, path);
				return file.text === null || file.truncated || file.size > MAX_PAGE_BYTES ? null : file.text;
			})().catch(() => null);
			cache.set(path, loading);
			return loading;
		};
	}, [client, instanceId, cache]);
}
