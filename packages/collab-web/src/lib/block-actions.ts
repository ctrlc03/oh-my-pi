/**
 * What the command palette does with a block selection beyond copying it as it stands: the files the
 * selected blocks mention, and a quote of them to ask a follow-up about. Pure, so the palette entries
 * and the tests share one reading of "mentioned".
 */

import { parseLocation } from "@oh-my-pi/pi-tui/text/markdown/location";
import { isRecord } from "../tool-render/util";
import { EXCERPT_OUTPUT_LINES, type Block, blocksMarkdown, type ToolBlock } from "./blocks";
import { linkedFilePath } from "./file-viewer";

/** A file a block names, and the line it points at when it says one. */
export interface MentionedFile {
	path: string;
	line?: number;
}

/** The palette lists at most this many files: a long tool output can name hundreds. */
export const MAX_MENTIONED_FILES = 10;

/** A follow-up quotes at most this many characters of the selection, so the message box does not fill with a log. */
export const FOLLOW_UP_MAX_CHARS = 3000;

/** `[label](href)` and `[label](href "title")`, but not an image. */
const MARKDOWN_LINK = /(?<!!)\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"\n]*")?\s*\)/g;
/** A word that starts like `src/a.ts:42`: a path, a colon and a digit; the rest of the word is dropped before parsing. */
const LOCATION_WORD = /^((?:\/|\.\.?\/|~\/)?[A-Za-z0-9_.@+-]+(?:\/[A-Za-z0-9_.@+-]+)*:\d[\d:,\-–]*)/;
/** Characters a word may be wrapped in before the path (a code span, a bracket, a quote). */
const WORD_OPENERS = /^[`([{<"']+/;
/** A tool argument that names one file (it ends in an extension, so a folder or a glob is not one). */
const FILE_ARGUMENT = /^[^*?[\]{}]*[^/.]\.[A-Za-z0-9]+$/;
/** Arguments of a tool call that name files, as `mainArgument` in `blocks.ts` reads them. */
const FILE_ARGUMENTS = ["path", "paths", "file"] as const;

/** Collects files in order of first mention, one per path; a later mention can only add the line the first one lacked. */
class FileList {
	readonly files: MentionedFile[] = [];
	readonly #byKey = new Map<string, MentionedFile>();

	add(path: string, line?: number): void {
		// `./a.ts` and `a.ts` are the same file.
		const key = path.replace(/^(?:\.\/)+/, "");
		const known = this.#byKey.get(key);
		if (known !== undefined) {
			if (known.line === undefined && line !== undefined) known.line = line;
			return;
		}
		const file: MentionedFile = line === undefined ? { path } : { path, line };
		this.#byKey.set(key, file);
		this.files.push(file);
	}
}

/** A Markdown link's href as a file: `a.ts:42` and `a.md#L12` carry the line; a link with a scheme is none. */
function addLink(list: FileList, href: string): void {
	let decoded: string;
	try {
		decoded = decodeURIComponent(href.trim().replace(/[?#].*$/, ""));
	} catch {
		return;
	}
	const located = parseLocation(decoded);
	if (located !== undefined && linkedFilePath(located.path) !== null) {
		list.add(located.path, located.line);
		return;
	}
	const path = linkedFilePath(href);
	if (path === null || path.endsWith("/")) return;
	const anchor = /#L(\d{1,7})\b/.exec(href);
	list.add(path, anchor === null ? undefined : Number(anchor[1]));
}

/** The `path:line` references in `text` (a link's label counts as text), the words of which are told apart by whitespace. */
function addLocations(list: FileList, text: string): void {
	for (const word of text.split(/\s+/)) {
		const match = LOCATION_WORD.exec(word.replace(WORD_OPENERS, ""));
		if (match === null) continue;
		const location = parseLocation(match[1]!.replace(/[:,\-–]+$/, ""));
		if (location !== undefined) list.add(location.path, location.line);
	}
}

/** A tool call's file arguments (`read src/a.ts`): these name files the text of the block may not. */
function addToolFiles(list: FileList, tool: ToolBlock): void {
	if (!isRecord(tool.args)) return;
	for (const key of FILE_ARGUMENTS) {
		const value = tool.args[key];
		const values = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
		for (const item of values) {
			if (typeof item !== "string") continue;
			const located = parseLocation(item.trim());
			if (located !== undefined) list.add(located.path, located.line);
			else if (FILE_ARGUMENT.test(item.trim()) && linkedFilePath(item) !== null) list.add(item.trim());
		}
	}
}

/**
 * The files the blocks mention, in the order they first appear: Markdown file links (`[a.ts](src/a.ts)`,
 * `docs/a.md#L12`), `path:line` references anywhere in the text (a reply's chips, a tool's output), and the file
 * arguments of tool calls. One entry per file, the first line mentioned for it, at most `max`.
 */
export function blocksMentionedFiles(blocks: readonly Block[], max = MAX_MENTIONED_FILES): MentionedFile[] {
	const list = new FileList();
	for (const block of blocks) {
		if (block.kind === "tool") addToolFiles(list, block);
		else if (block.kind === "run") for (const tool of block.tools) addToolFiles(list, tool);
		const text = blocksMarkdown([block]);
		for (const match of text.matchAll(MARKDOWN_LINK)) addLink(list, match[2]!);
		addLocations(list, text.replace(MARKDOWN_LINK, "$1"));
	}
	return list.files.slice(0, max);
}

/** A file as the palette names it: `src/a.ts:42`. */
export function mentionedFileLabel(file: MentionedFile): string {
	return file.line === undefined ? file.path : `${file.path}:${file.line}`;
}

/**
 * The selection quoted for the message box, ready for a question under it: Markdown with long tool outputs cut
 * to their last lines, trimmed, cut at a line near `max` characters (saying so), every line prefixed `> `, then an
 * empty line to type on. Empty when the blocks hold no text.
 */
export function blocksFollowUp(blocks: readonly Block[], max = FOLLOW_UP_MAX_CHARS): string {
	let text = blocksMarkdown(blocks, { maxOutputLines: EXCERPT_OUTPUT_LINES }).trim();
	if (text === "") return "";
	if (text.length > max) {
		const head = text.slice(0, max);
		const cut = head.lastIndexOf("\n");
		text = `${(cut > max / 2 ? head.slice(0, cut) : head).trimEnd()}\n[…]`;
	}
	const quoted = text.split("\n").map(line => (line === "" ? ">" : `> ${line}`));
	return `${quoted.join("\n")}\n\n`;
}
