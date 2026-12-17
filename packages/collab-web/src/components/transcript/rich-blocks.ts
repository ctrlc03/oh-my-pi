/**
 * omp's rich Markdown for the transcript: the blocks the system prompt asks replies to use (`:::note`, `:::details`,
 * `:::tabs`/`tab`, `:::columns`/`column`, `:::cards`/`card`, `:::steps`, `:::stats`, `:::tree`, `> [!KIND]` alerts and
 * HTML `<details>` folds), inline `[INFERENCE]` tags, `path:line` file chips, live `agent://<id>` / `proc://<id>`
 * chips, and `<img>` / `<iframe>` embeds alone on a line. Blocks are lexed by the terminal's own extensions (`@oh-my-pi/pi-tui/text/markdown/directives`), so both
 * surfaces read a reply the same way; this file only draws their tokens as HTML for `Markdown.tsx`.
 */

import {
	alertExtension,
	DIRECTIVES,
	type DirectiveName,
	type DirectiveToken,
	detailsExtension,
	directiveExtension,
	GROUP_MEMBER,
	INLINE_TAGS,
	type InlineTagToken,
	inlineTagExtension,
	isDirective,
} from "@oh-my-pi/pi-tui/text/markdown/directives";
import { type LocationToken, locationExtension } from "@oh-my-pi/pi-tui/text/markdown/location";
import type { RendererThis, Token, TokenizerAndRendererExtension, Tokens } from "@oh-my-pi/pi-utils/marked";
import { escapeHtml } from "../../lib/format";

/** Lexes inline Markdown with the renderer's own options (math, tags, chips): what a stat's value and label are read as. */
export type LexInline = (source: string) => Token[];

type Parser = RendererThis["parser"];

/** A member block's title, or `fallback` when it has none. */
function titleHtml(parser: Parser, token: DirectiveToken, fallback: string): string {
	return token.titleTokens.length > 0 ? parser.parseInline(token.titleTokens) : escapeHtml(fallback);
}

/** A group's members (a lone member is a group of one) and the blocks of its body that are not members. */
function members(token: DirectiveToken): { members: DirectiveToken[]; rest: Token[] } {
	const member: DirectiveName | undefined = GROUP_MEMBER[token.name];
	if (member === undefined) return { members: [token], rest: [] };
	const found: DirectiveToken[] = [];
	const rest: Token[] = [];
	for (const child of token.tokens) {
		if (isDirective(child) && child.name === member) found.push(child);
		else if (child.type !== "space") rest.push(child);
	}
	return { members: found, rest };
}

function renderCallout(parser: Parser, token: DirectiveToken): string {
	const spec = DIRECTIVES[token.name];
	const head = token.titleTokens.length > 0 ? parser.parseInline(token.titleTokens) : escapeHtml(spec.label);
	return `<div class="tr-callout" data-tone="${spec.tone}" data-kind="${token.name}"><div class="tr-callout-head">${head}</div><div class="tr-callout-body">${parser.parse(token.tokens)}</div></div>\n`;
}

function renderFold(parser: Parser, token: DirectiveToken): string {
	return `<details class="tr-fold"><summary>${titleHtml(parser, token, "Details")}</summary><div class="tr-fold-body">${parser.parse(token.tokens)}</div></details>\n`;
}

function renderTabs(parser: Parser, token: DirectiveToken): string {
	const { members: tabs, rest } = members(token);
	const lead = rest.length > 0 ? parser.parse(rest) : "";
	const buttons = tabs
		.map(
			(tab, i) =>
				`<button type="button" role="tab" class="tr-tab" data-tab="${i}" aria-selected="${i === 0}">${titleHtml(parser, tab, `Tab ${i + 1}`)}</button>`,
		)
		.join("");
	const panels = tabs
		.map(
			(tab, i) =>
				`<div class="tr-tab-panel" role="tabpanel" data-tab="${i}"${i === 0 ? "" : " hidden"}>${parser.parse(tab.tokens)}</div>`,
		)
		.join("");
	return `${lead}<div class="tr-tabs"><div class="tr-tab-bar" role="tablist">${buttons}</div>${panels}</div>\n`;
}

/** `columns` and `cards`: each member a titled panel, side by side (columns) or in a wrapping grid (cards). */
function renderPanels(parser: Parser, token: DirectiveToken, kind: "columns" | "cards"): string {
	const { members: panels, rest } = members(token);
	const lead = rest.length > 0 ? parser.parse(rest) : "";
	const item = kind === "columns" ? "tr-column" : "tr-card";
	const body = panels
		.map(panel => {
			const title =
				panel.titleTokens.length > 0
					? `<div class="${item}-title">${parser.parseInline(panel.titleTokens)}</div>`
					: "";
			return `<section class="${item}">${title}<div class="${item}-body">${parser.parse(panel.tokens)}</div></section>`;
		})
		.join("");
	const columns = kind === "columns" ? ` style="--tr-columns:${Math.max(1, panels.length)}"` : "";
	return `${lead}<div class="tr-${kind}"${columns}>${body}</div>\n`;
}

type StepStatus = "done" | "failed" | "pending";

const STEP_MARKER = /^(✓|✔|\[[xX]\]|✗|✘|\[!\]|○|\[ \])\s+/;
const STEP_STATUS: Readonly<Record<string, StepStatus>> = {
	"✓": "done",
	"✔": "done",
	"[x]": "done",
	"[X]": "done",
	"✗": "failed",
	"✘": "failed",
	"[!]": "failed",
	"○": "pending",
	"[ ]": "pending",
};
const STEP_GLYPH: Readonly<Record<StepStatus, string>> = { done: "✓", failed: "✗", pending: "○" };

/** A step's status from its leading marker, and its blocks with the marker taken off. */
function stepOf(item: Tokens.ListItem): { status: StepStatus; blocks: Token[] } {
	const first = item.tokens[0] as (Token & { tokens?: Token[] }) | undefined;
	const lead = first?.tokens?.[0];
	const marker = lead?.type === "text" ? STEP_MARKER.exec((lead as Tokens.Text).text) : null;
	if (!first || !lead || !marker) return { status: "pending", blocks: item.tokens };
	const text = lead as Tokens.Text;
	const stripped: Tokens.Text = {
		...text,
		text: text.text.slice(marker[0].length),
		raw: text.raw.startsWith(marker[0]) ? text.raw.slice(marker[0].length) : text.raw,
	};
	const blocks = item.tokens.slice();
	blocks[0] = { ...first, tokens: [stripped, ...first.tokens!.slice(1)] } as Token;
	return { status: STEP_STATUS[marker[1]!] ?? "pending", blocks };
}

function renderSteps(parser: Parser, list: Tokens.List): string {
	const start = typeof list.start === "number" ? list.start : 1;
	const items = list.items
		.map((item, index) => {
			const { status, blocks } = stepOf(item);
			return `<li class="tr-step" data-status="${status}"><span class="tr-step-mark" aria-label="${status}">${STEP_GLYPH[status]} ${start + index}.</span><div class="tr-step-body">${parser.parse(blocks)}</div></li>`;
		})
		.join("");
	return `<ol class="tr-steps">${items}</ol>\n`;
}

const STAT_NUMBER = /^([-+]?\d+(?:\.\d+)?)(.*)$/s;

/** The change from `before` to `after` in percent, rounded, when both are numbers in the same unit and it is not 0. */
export function statDelta(before: string, after: string): number | undefined {
	const from = STAT_NUMBER.exec(before.trim());
	const to = STAT_NUMBER.exec(after.trim());
	if (!from || !to || from[2]!.trim() !== to[2]!.trim()) return undefined;
	const base = Number(from[1]);
	if (base === 0) return undefined;
	const pct = Math.round(((Number(to[1]) - base) / base) * 100);
	return pct === 0 ? undefined : pct;
}

/** Plain text of inline tokens. */
function plain(tokens: readonly Token[]): string {
	let text = "";
	for (const token of tokens) {
		const nested = (token as Tokens.Generic).tokens;
		if (Array.isArray(nested) && token.type !== "text") text += plain(nested);
		else text += typeof (token as Tokens.Generic).text === "string" ? (token as Tokens.Generic).text : token.raw;
	}
	return text;
}

function renderStats(parser: Parser, list: Tokens.List, lexInline: LexInline): string {
	const tiles = list.items
		.map(item => {
			const source = item.text.replace(/\s*\n\s*/g, " ").trim();
			const cut = source.lastIndexOf(" · ");
			const value = cut < 0 ? source : source.slice(0, cut);
			const label = cut < 0 ? "" : source.slice(cut + 3);
			const arrow = /\s(?:→|->)\s/.exec(value);
			let shown: string;
			if (arrow) {
				const before = lexInline(value.slice(0, arrow.index));
				const after = lexInline(value.slice(arrow.index + arrow[0].length));
				const delta = statDelta(plain(before), plain(after));
				const change =
					delta === undefined
						? ""
						: ` <span class="tr-stat-delta" data-sign="${delta < 0 ? "down" : "up"}">${delta < 0 ? "−" : "+"}${Math.abs(delta)}%</span>`;
				shown = `<span class="tr-stat-before">${parser.parseInline(before)}</span> <span class="tr-stat-arrow">→</span> ${parser.parseInline(after)}${change}`;
			} else shown = parser.parseInline(lexInline(value));
			const caption = label ? `<div class="tr-stat-label">${parser.parseInline(lexInline(label))}</div>` : "";
			return `<div class="tr-stat"><div class="tr-stat-value">${shown}</div>${caption}</div>`;
		})
		.join("");
	return `<div class="tr-stats">${tiles}</div>\n`;
}

function renderTree(parser: Parser, list: Tokens.List): string {
	const nodes = list.items
		.map(item => {
			const children: Tokens.List[] = [];
			const others: Token[] = [];
			let label: Token[] | undefined;
			for (const child of item.tokens) {
				if (child.type === "space") continue;
				if (child.type === "list") children.push(child as Tokens.List);
				else if (label === undefined && (child.type === "text" || child.type === "paragraph"))
					label = (child as Tokens.Text).tokens ?? [];
				else others.push(child);
			}
			const directory = children.length > 0 || (label !== undefined && plain(label).trimEnd().endsWith("/"));
			const node = `<span class="tr-tree-node"${directory ? " data-dir" : ""}>${label ? parser.parseInline(label) : ""}</span>`;
			const extra = others.length > 0 ? `<div class="tr-tree-extra">${parser.parse(others)}</div>` : "";
			return `<li>${node}${extra}${children.map(child => renderTree(parser, child)).join("")}</li>`;
		})
		.join("");
	return `<ul class="tr-tree">${nodes}</ul>`;
}

/** `steps`, `stats` and `tree`: their lists drawn their way, other blocks of the body as usual. */
function renderListBlock(parser: Parser, token: DirectiveToken, lexInline: LexInline): string {
	const kind = DIRECTIVES[token.name].kind;
	let out = "";
	for (const child of token.tokens) {
		if (child.type !== "list") {
			out += parser.parse([child]);
			continue;
		}
		const list = child as Tokens.List;
		if (kind === "steps") out += renderSteps(parser, list);
		else if (kind === "stats") out += renderStats(parser, list, lexInline);
		else out += `${renderTree(parser, list)}\n`;
	}
	return `<div class="tr-${kind}-block">${out}</div>\n`;
}

function renderDirective(parser: Parser, token: DirectiveToken, lexInline: LexInline): string {
	switch (DIRECTIVES[token.name].kind) {
		case "callout":
			return renderCallout(parser, token);
		case "fold":
			return renderFold(parser, token);
		case "tabs":
		case "tab":
			return renderTabs(parser, token);
		case "columns":
		case "column":
			return renderPanels(parser, token, "columns");
		case "cards":
		case "card":
			return renderPanels(parser, token, "cards");
		case "steps":
		case "stats":
		case "tree":
			return renderListBlock(parser, token, lexInline);
	}
}

/**
 * The marked extensions for omp's rich Markdown: the terminal's tokenizers, and renderers (keyed by the token types
 * they draw, as marked looks them up) that draw those tokens as the transcript's HTML.
 */
export function richMarkdownExtensions(
	lexInline: LexInline,
	isFile: (href: string) => boolean,
): TokenizerAndRendererExtension[] {
	return [
		directiveExtension,
		alertExtension,
		detailsExtension,
		inlineTagExtension,
		locationExtension,
		fleetRefExtension,
		embedExtension,
		{
			name: "embed",
			// A source the app does not load (`javascript:`, another scheme) stays as the text that was written.
			renderer(token: Tokens.Generic): string {
				return (
					embedHtml((token as unknown as EmbedToken).embed, isFile) ?? `<p>${escapeHtml(token.raw.trim())}</p>\n`
				);
			},
		},
		{
			name: "directive",
			renderer(this: RendererThis, token: Tokens.Generic): string {
				return renderDirective(this.parser, token as unknown as DirectiveToken, lexInline);
			},
		},
		{
			name: "tag",
			renderer(token: Tokens.Generic): string {
				const tag = INLINE_TAGS[(token as unknown as InlineTagToken).name];
				return tag
					? `<span class="tr-tag" data-tone="${tag.tone}">${escapeHtml(tag.label)}</span>`
					: escapeHtml(token.raw);
			},
		},
		{
			name: "fleet-ref",
			renderer(token: Tokens.Generic): string {
				const { scheme, id } = token as unknown as FleetRefToken;
				const name = escapeHtml(id);
				// What the session knows of the agent is written in by `MarkdownBody` (`live-chips.ts`): the markup is only
				// the reference, so a status change never touches the Markdown.
				return `<button type="button" class="tr-chip" data-fleet="${scheme}" data-fleet-id="${name}" data-state="unknown" disabled><span class="tr-chip-dot"></span>${name}</button>`;
			},
		},
		{
			name: "location",
			renderer(token: Tokens.Generic): string {
				const location = token as unknown as LocationToken;
				const text = escapeHtml(location.text);
				return `<a href="#" class="tr-file-link tr-loc" data-md-file="${escapeHtml(location.path)}" data-md-line="${location.line}">${location.code ? `<code>${text}</code>` : text}</a>`;
			},
		},
	];
}

/** `agent://<id>` or `proc://<id>` in prose, as an inline token. */
export interface FleetRefToken {
	readonly type: "fleet-ref";
	readonly raw: string;
	readonly scheme: "agent" | "proc";
	readonly id: string;
}

/** `agent://<id>` or `proc://<id>`, the scheme and id captured. */
const FLEET_REFERENCE = String.raw`(agent|proc):\/\/([\w-]+(?:\.[\w-]+)*)`;
/**
 * A standalone reference in prose, as the terminal reads it: not inside a word, path or longer URL, and not a resource
 * under the item (`agent://<id>/output`). A trailing `.` ends the sentence, not the id.
 */
const FLEET_SCAN = new RegExp(String.raw`(?<![\w./:-])${FLEET_REFERENCE}(?![\w/-]|\.[\w-])`, "g");
const FLEET_BARE = new RegExp(String.raw`^${FLEET_REFERENCE}(?![\w/-]|\.[\w-])`);
/** An inline code span holding just a reference is a chip too, backticks and all. */
const FLEET_CODE = new RegExp(`^(\`+) ?${FLEET_REFERENCE} ?\\1(?!\`)`);
/** Characters that make a reference part of a longer word or path when they come right before it. */
const FLEET_LEFT = /[\w./:-]/;

/**
 * `agent://<id>` / `proc://<id>` references, which omp's system prompt asks replies to write for subagents and
 * background jobs: a chip the page fills with the agent's live status. Links and other code stay as written.
 */
const fleetRefExtension: TokenizerAndRendererExtension = {
	name: "omp-fleet-ref",
	level: "inline",
	startFrom(src, from) {
		FLEET_SCAN.lastIndex = from;
		return FLEET_SCAN.exec(src)?.index;
	},
	tokenizer(src, tokens) {
		if (src[0] === "`") {
			const span = FLEET_CODE.exec(src);
			return span ? ({ type: "fleet-ref", raw: span[0], scheme: span[2], id: span[3] } as FleetRefToken) : undefined;
		}
		const previous = tokens.at(-1)?.raw?.at(-1);
		if (previous !== undefined && FLEET_LEFT.test(previous)) return undefined;
		const match = FLEET_BARE.exec(src);
		return match
			? ({ type: "fleet-ref", raw: match[0], scheme: match[1], id: match[2] } as FleetRefToken)
			: undefined;
	},
};

/** An HTML embed alone on its line: `<img src alt width height>` or `<iframe src title>`. */
export interface Embed {
	readonly kind: "img" | "iframe";
	readonly src: string;
	readonly label: string;
	readonly width?: string;
	readonly height?: string;
}

/** A tag's attributes, read left to right so text inside a quoted value is never taken for another attribute. */
function attributes(tag: string): Map<string, string> {
	const found = new Map<string, string>();
	const pattern = /\s([A-Za-z_:][-A-Za-z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
	const body = tag.replace(/^<[A-Za-z]+/, "").replace(/\/?>$/, "");
	for (const match of body.matchAll(pattern)) {
		const name = match[1]!.toLowerCase();
		if (!found.has(name)) found.set(name, unescapeAttribute(match[2] ?? match[3] ?? match[4] ?? ""));
	}
	return found;
}

function unescapeAttribute(value: string): string {
	return value.replace(/&(amp|lt|gt|quot|#39|apos);/g, (_, entity: string) =>
		entity === "amp" ? "&" : entity === "lt" ? "<" : entity === "gt" ? ">" : entity === "quot" ? '"' : "'",
	);
}

/** A CSS length an embed may be sized with (`320`, `320px`, `50%`, `40vw`, `60ch`, `20em`); undefined otherwise. */
function size(value: string | undefined): string | undefined {
	const match = value === undefined ? null : /^\s*(\d+(?:\.\d+)?)(px|%|vw|vh|ch|em)?\s*$/i.exec(value);
	return match ? `${match[1]}${(match[2] ?? "px").toLowerCase()}` : undefined;
}

/** The embed `html` is, when it is one tag (an `<iframe>` with its closing tag) with a `src`. */
export function parseEmbed(html: string): Embed | undefined {
	const source = html.trim();
	// Quoted attribute values may hold `>` (an inline SVG `data:` URL does).
	const img = /^<img\b(?:[^>"']|"[^"]*"|'[^']*')*\/?>$/i.exec(source);
	const frame = /^(<iframe\b(?:[^>"']|"[^"]*"|'[^']*')*>)\s*(?:<\/iframe>)?$/i.exec(source);
	const tag = img?.[0] ?? frame?.[1];
	if (tag === undefined) return undefined;
	const attrs = attributes(tag);
	const src = attrs.get("src")?.trim();
	if (!src) return undefined;
	const width = size(attrs.get("width"));
	const height = size(attrs.get("height"));
	return {
		kind: img ? "img" : "iframe",
		src,
		label: attrs.get(img ? "alt" : "title") ?? "",
		...(width === undefined ? {} : { width }),
		...(height === undefined ? {} : { height }),
	};
}

/** An embed line as a block token. */
interface EmbedToken {
	readonly type: "embed";
	readonly raw: string;
	readonly embed: Embed;
}

const EMBED_LINE = /^ {0,3}(<(?:img|iframe)\b[^\n]*)(?:\n|$)/i;
const EMBED_START = /^ {0,3}<(?:img|iframe)\b/im;

/** An `<img>` or `<iframe>` alone on its line: a block of its own, as the prompt asks embeds to be written. */
const embedExtension: TokenizerAndRendererExtension = {
	name: "omp-embed",
	level: "block",
	start(src) {
		return EMBED_START.exec(src)?.index;
	},
	tokenizer(src) {
		const line = EMBED_LINE.exec(src);
		const embed = line ? parseEmbed(line[1]!) : undefined;
		return line && embed ? ({ type: "embed", raw: line[0], embed } satisfies EmbedToken) : undefined;
	},
};

/** Raster or vector image data a page may show (`data:image/png;base64,…`); scripts in an SVG never run in an `<img>`. */
const DATA_IMAGE = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|svg\+xml)[;,]/i;

/** Height of a live page preview when the embed gives none. */
const DEFAULT_FRAME_HEIGHT = "360px";

/** Units a preview's height may be written in; a share of a container with no height of its own (`%`, `vw`) is none. */
const FRAME_HEIGHT = /^\d+(?:\.\d+)?(?:px|em|ch|vh)$/;

/**
 * What a page preview may do. Never `allow-same-origin`: without it the page gets an opaque origin of its own, so
 * whatever it runs cannot read the app's storage (the room keys), cookies or DOM. No `allow-top-navigation` and no
 * `allow-popups-to-escape-sandbox` either, so it can neither replace the app nor open a window that can.
 */
export const FRAME_SANDBOX = "allow-scripts allow-forms allow-popups";

/** Whether `path` names an HTML file (query and fragment aside), which a preview may show. */
function isHtmlPath(path: string): boolean {
	return /\.html?$/i.test(path.replace(/[?#].*$/, ""));
}

/**
 * The markup of an embed: an image from the web or a `data:` URL as it is; a file of the session (a path with no
 * scheme) as `data-md-src` for the transcript to read through the companion; a web page as a live, sandboxed preview
 * (`FRAME_SANDBOX`) under a link that opens it in its own tab; a local HTML file as a link card that the transcript
 * turns into a sandboxed `srcdoc` preview once it has read the file (`data-md-page`), staying the link when it cannot;
 * any other local file as a file link. Null when `src` is none of these.
 */
export function embedHtml(embed: Embed, isFile: (href: string) => boolean): string | null {
	const label = escapeHtml(embed.label);
	const style = [embed.width && `width:${embed.width}`, embed.height && `height:${embed.height}`]
		.filter(Boolean)
		.join(";");
	const styleAttr = style ? ` style="${style}"` : "";
	const http = /^https?:\/\//i.test(embed.src);
	if (embed.kind === "img") {
		if (http || DATA_IMAGE.test(embed.src))
			return `<p class="tr-embed"><img src="${escapeHtml(embed.src)}" alt="${label}" loading="lazy"${styleAttr}></p>\n`;
		if (isFile(embed.src))
			return `<p class="tr-embed"><img data-md-src="${escapeHtml(embed.src)}" alt="${label}"${styleAttr}></p>\n`;
		return null;
	}
	const name = label || escapeHtml(embed.src);
	if (http) {
		const frameStyle = [
			embed.width && `width:${embed.width}`,
			`height:${embed.height && FRAME_HEIGHT.test(embed.height) ? embed.height : DEFAULT_FRAME_HEIGHT}`,
		]
			.filter(Boolean)
			.join(";");
		return `<div class="tr-embed tr-frame"><a class="tr-embed-page" href="${escapeHtml(embed.src)}" target="_blank" rel="noopener noreferrer">${name}</a><iframe src="${escapeHtml(embed.src)}" title="${name}" sandbox="${FRAME_SANDBOX}" referrerpolicy="no-referrer" loading="lazy" style="${frameStyle}"></iframe></div>\n`;
	}
	if (isFile(embed.src)) {
		const page = isHtmlPath(embed.src)
			? ` data-md-page="${escapeHtml(embed.src)}" data-md-width="${embed.width ?? ""}" data-md-height="${embed.height && FRAME_HEIGHT.test(embed.height) ? embed.height : DEFAULT_FRAME_HEIGHT}"`
			: "";
		return `<p class="tr-embed"><a href="#" class="tr-file-link tr-embed-page" data-md-file="${escapeHtml(embed.src)}"${page}>${name}</a></p>\n`;
	}
	return null;
}
