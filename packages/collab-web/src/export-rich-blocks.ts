/**
 * The HTML export viewer's stand-in for `components/transcript/rich-blocks.ts` (scripts/build-export-viewer.ts
 * resolves that module here): exports load a pinned Markdown library that predates the rich blocks' lexer, so they
 * render replies as plain Markdown.
 */
import type { TokenizerAndRendererExtension } from "@oh-my-pi/pi-utils/marked";

export function richMarkdownExtensions(): TokenizerAndRendererExtension[] {
	return [];
}
