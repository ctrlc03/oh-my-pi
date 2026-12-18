import type { Token } from "@oh-my-pi/pi-utils/marked";
import { Marked } from "@oh-my-pi/pi-utils/marked";
import { listMayContinueAt } from "@oh-my-pi/pi-utils/marked-list";
import type { MouseEvent, ReactNode } from "react";
import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { type DiagramKind, diagramKindOf, isClosedFence } from "../../lib/diagrams";
import { isRelativeLink, linkedFilePath } from "../../lib/file-viewer";
import { escapeHtml } from "../../lib/format";
import { sanitizeSvg } from "../../lib/svg-sanitize";
import { DiagramFigure } from "../diagram/DiagramFigure";
import { applyChipStates, CHIP_SELECTOR, type MarkdownFleetAccess } from "./live-chips";
import { whenNear } from "./lazy-near";
import { mathExtension } from "./math";
import { richMarkdownExtensions } from "./rich-blocks";
import { chartCandidate, tableCells } from "./table-cells";

function unescapeHtml(raw: string): string {
	const parseCodePoint = (value: number): string => {
		if (Number.isFinite(value) && value >= 0 && value <= 0x10ffff) {
			try {
				return String.fromCodePoint(value);
			} catch {}
		}
		return "";
	};

	return raw.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[0-9a-fA-F]+);/gi, (match, entity) => {
		const lower = entity.toLowerCase();
		switch (lower) {
			case "nbsp":
				return " ";
			case "lt":
				return "<";
			case "gt":
				return ">";
			case "quot":
				return '"';
			case "apos":
				return "'";
			case "amp":
				return "&";
			default: {
				if (lower.startsWith("#x")) {
					return parseCodePoint(Number.parseInt(lower.slice(2), 16));
				}
				if (lower.startsWith("#")) {
					return parseCodePoint(Number(lower.slice(1)));
				}
				return match;
			}
		}
	});
}
/**
 * A link to a file on the host: a path with no scheme (`ROADMAP.md`, `docs/a.md#usage`, `/abs/b.ts`). Not an in-page
 * anchor (`#x`), and not anything carrying control characters, which a browser strips before reading the scheme.
 */
function isFileLink(href: string): boolean {
	const trimmed = href.trim();
	// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is rejected
	if (trimmed.startsWith("#") || /[\u0000-\u001f\u007f]/.test(trimmed)) return false;
	return linkedFilePath(trimmed) !== null;
}

function safeHref(href: string): string | null {
	const trimmed = href.trim();
	let protocol: string;
	try {
		// Resolve the scheme exactly as the browser will: the URL parser strips leading
		// C0 controls and embedded tab/newline that a text check would carry through.
		({ protocol } = new URL(trimmed, "https://relative.invalid/"));
	} catch {
		return null;
	}
	if (protocol === "https:" || protocol === "http:" || protocol === "mailto:") return trimmed;
	return null; // unknown scheme (javascript:, data:, …)
}

const md = new Marked({
	gfm: true,
	renderer: {
		// Raw HTML tokens (block + inline both arrive here) are escaped, never emitted. An `<img>` or `<iframe>` alone on
		// its line never gets here: it is an embed (`rich-blocks.ts`), drawn as an image or a link.
		html({ text }) {
			const cleaned = text.replace(/<\/?(?:advisory|span|text)\b(?:\s[^>]*)?\s*\/?>/gi, "");
			if (cleaned === "") return "";
			return escapeHtml(unescapeHtml(cleaned));
		},
		// Fenced and indented code, wrapped with a copy button handled by `onCopyClick`. `data-lang` is the header's label.
		code({ text, lang, escaped, raw }) {
			const language = /^\S*/.exec(lang ?? "")?.[0] ?? "";
			const code = `${text.replace(/\n$/, "")}\n`;
			const cls = language ? ` class="language-${escapeHtml(language)}"` : "";
			// A closed diagram fence gets a placeholder that `MarkdownBody` replaces with the rendered diagram.
			const closed = isClosedFence(raw);
			const kind = closed ? diagramKindOf(language, text) : null;
			// A closed `svg` fence is drawn by `MarkdownBody` once it is in the page, its code kept as the fallback.
			const diagram =
				kind !== null
					? ` tr-diagram" data-diagram="${kind}`
					: closed && language.toLowerCase() === "svg"
						? ` tr-svg" data-svg="`
						: "";
			return `<div class="tr-code${diagram}" data-lang="${escapeHtml(language || "text")}"><pre><code${cls}>${escaped ? code : escapeHtml(code)}</code></pre><button type="button" class="tr-copy" aria-label="Copy code"></button></div>\n`;
		},
		link({ href, title, tokens }) {
			// A file:line or agent chip is a link of its own: inside a label it stays text.
			const inner = this.parser.parseInline(
				tokens.map(token =>
					token.type === "location" || token.type === "fleet-ref"
						? ({ type: "text", raw: token.raw, text: token.raw } as Token)
						: token,
				),
			);
			const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
			// A file on the host (`[ROADMAP.md](ROADMAP.md)`): the page has no such address, so a click opens it through
			// the session instead (`MarkdownFiles`) of loading the app's own origin.
			if (isFileLink(href)) {
				return `<a href="#" class="tr-file-link" data-md-file="${escapeHtml(href)}"${titleAttr}>${inner}</a>`;
			}
			const url = safeHref(href);
			if (url === null) return inner;
			return `<a href="${escapeHtml(url)}"${titleAttr} target="_blank" rel="noopener">${inner}</a>`;
		},
		// An image the document names relatively has no address the page can load; it is filled in by `MarkdownBody`
		// when the document's owner can resolve it. Anything with a scheme (`https:`, `data:`) renders as marked does.
		image({ href, title, text }) {
			if (!isRelativeLink(href)) return false;
			const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
			return `<img data-md-src="${escapeHtml(href)}" alt="${escapeHtml(text)}"${titleAttr}>`;
		},
	},
	breaks: true,
});
md.use(mathExtension);
// The HTML export viewer resolves `./rich-blocks` to a stand-in without them (scripts/build-export-viewer.ts).
md.use({ extensions: richMarkdownExtensions(lexInline, isFileLink) });

/** One line of inline Markdown as tokens, lexed by `md` with its extensions (a stat's value and label). */
function lexInline(source: string): Token[] {
	const first = md.lexer(source)[0];
	return first?.type === "paragraph" ? (first.tokens ?? []) : [{ type: "text", raw: source, text: source } as Token];
}

function renderMarkdown(text: string): string {
	try {
		return md.parse(text, { async: false });
	} catch {
		return escapeHtml(text);
	}
}

/** What a document's links and images can reach of the host's files. */
export interface MarkdownFileAccess {
	/** Opens the file a Markdown link names (its `href`, as the reply wrote it), at `line` for a `path:line` chip. */
	open?(href: string, line?: number): void;
	/**
	 * Reads an image a reply names by its path in the session's folder (`<img src="docs/arch.png">`), for documents
	 * that do not pass their own {@link ResolveImage}.
	 */
	readImage?: ResolveImage;
	/**
	 * Reads an HTML file of the session's folder a reply embeds (`<iframe src="demo.html">`) as text, for a sandboxed
	 * preview; null when it cannot be shown, which leaves the link to it. Absent where files cannot be read.
	 */
	readPage?(href: string): Promise<string | null>;
	/** What `agent://<id>` / `proc://<id>` chips show and do; without it they stay neutral and inert. */
	fleet?: MarkdownFleetAccess;
}

/**
 * The host's files as the session transcript reaches them; elsewhere a file link does nothing rather than load the
 * app's own origin, and an image a document names by its path stays as its alt text.
 */
export const MarkdownFiles = createContext<MarkdownFileAccess | undefined>(undefined);

/** Puts `img`'s alt text where a web image that failed to load was; an image of the session's folder is left alone. */
function replaceBrokenImage(img: HTMLImageElement): void {
	if (img.hasAttribute("data-md-src") || !img.isConnected) return;
	const note = document.createElement("span");
	note.className = "tr-img-broken";
	note.textContent = img.alt.trim() || "Image";
	note.title = `Could not load ${img.src}`;
	img.replaceWith(note);
}

/** Selects the tab `button` names in its `.tr-tabs` group: the one panel with its index shows. */
function selectTab(button: HTMLElement): void {
	const group = button.closest(".tr-tabs");
	if (group === null) return;
	const index = button.dataset.tab;
	for (const tab of group.querySelectorAll<HTMLElement>(":scope > .tr-tab-bar > .tr-tab"))
		tab.setAttribute("aria-selected", String(tab.dataset.tab === index));
	for (const panel of group.querySelectorAll<HTMLElement>(":scope > .tr-tab-panel"))
		panel.hidden = panel.dataset.tab !== index;
}

/**
 * Delegated handler for the copy buttons the `code` renderer emits. Marks the
 * button `data-copied` briefly so CSS can confirm the copy.
 */
function onCopyClick(e: MouseEvent<HTMLDivElement>): void {
	const button = (e.target as Element).closest(".tr-copy");
	const code = button?.parentElement?.querySelector("code");
	if (!button || !code) return;
	void navigator.clipboard?.writeText(code.textContent ?? "").then(() => {
		button.setAttribute("data-copied", "");
		setTimeout(() => button.removeAttribute("data-copied"), 1500);
	});
}

interface DiagramMount {
	kind: DiagramKind;
	source: string;
	/** The element the figure is portaled into, inside its fence's placeholder. */
	host: HTMLElement;
}

/**
 * Where an image the document names relatively can be read from: a URL the page may load (an object URL of the
 * file's bytes), or null when the file cannot be shown. Only the Markdown viewer of a file gives one, since only it
 * knows where the file is; everywhere else relative images stay as their alt text.
 */
export type ResolveImage = (href: string) => Promise<string | null>;

export interface MarkdownProps {
	text: string;
	resolveImage?: ResolveImage;
}

/**
 * The rendered markup of a block. The `code` renderer leaves a placeholder (the plain code block) for each
 * closed diagram fence; once the markup is in the page, each placeholder gets a {@link DiagramFigure} portaled
 * into it, which draws the diagram and falls back to that same code block when it cannot.
 */
function MarkdownBody({ html, resolveImage: given }: { html: string; resolveImage?: ResolveImage }): ReactNode {
	const root = useRef<HTMLDivElement>(null);
	const [mounts, setMounts] = useState<readonly DiagramMount[]>([]);
	const files = useContext(MarkdownFiles);
	const fleet = files?.fleet;
	const openLink = files?.open;
	const resolveImage = given ?? files?.readImage;
	const readPage = files?.readPage;
	const onClick = (e: MouseEvent<HTMLDivElement>): void => {
		const chip = (e.target as Element).closest<HTMLElement>(CHIP_SELECTOR);
		if (chip) {
			fleet?.open(chip.dataset.fleetId ?? "");
			return;
		}
		const link = (e.target as Element).closest<HTMLAnchorElement>("a[data-md-file]");
		if (link) {
			e.preventDefault();
			const line = Number(link.dataset.mdLine);
			openLink?.(link.dataset.mdFile ?? "", Number.isInteger(line) && line > 0 ? line : undefined);
			return;
		}
		const tab = (e.target as Element).closest<HTMLElement>(".tr-tab");
		if (tab) {
			selectTab(tab);
			return;
		}
		onCopyClick(e);
	};
	// A web image that fails to load (gone, blocked) is replaced by its alt text: browsers draw a broken image as an
	// icon, or squeeze the alt text into the size the reply gave the picture. Images of the session's folder keep
	// their own `data-broken` handling. A layout effect: it is attached in the same task the markup is put in, before
	// a load (a host that does not resolve fails at once) can report its error.
	useLayoutEffect(() => {
		const node = root.current;
		if (node === null) return;
		const onError = (event: Event): void => {
			if (event.target instanceof HTMLImageElement) replaceBrokenImage(event.target);
		};
		node.addEventListener("error", onError, true);
		return () => node.removeEventListener("error", onError, true);
	}, []);
	// React re-applies `innerHTML` whenever this object changes identity, which would wipe the portal hosts
	// appended below on the re-render `setMounts` triggers.
	const inner = useMemo(() => ({ __html: html }), [html]);
	useLayoutEffect(() => {
		const found: DiagramMount[] = [];
		for (const node of root.current?.querySelectorAll<HTMLElement>(".tr-diagram[data-diagram]") ?? []) {
			const kind = node.dataset.diagram === "excalidraw" ? "excalidraw" : "mermaid";
			const host = document.createElement("div");
			host.className = "tr-diagram-host";
			node.append(host);
			node.dataset.mounted = "";
			found.push({ kind, source: node.querySelector("code")?.textContent ?? "", host });
		}
		// An SVG drawing is rebuilt from an allowlist (`sanitizeSvg`); one that does not parse stays as its code.
		for (const node of root.current?.querySelectorAll<HTMLElement>(".tr-svg[data-svg]:not([data-mounted])") ?? []) {
			const svg = sanitizeSvg(node.querySelector("code")?.textContent ?? "");
			if (svg === null) continue;
			const figure = document.createElement("div");
			figure.className = "tr-svg-figure";
			figure.append(svg);
			node.append(figure);
			node.dataset.mounted = "";
		}
		setMounts(prev => (prev.length === 0 && found.length === 0 ? prev : found));
	}, [html]);
	// `agent://<id>` / `proc://<id>` chips carry only their id in the markup; their state is written in here and kept
	// current while the session's agents change, so a status change never re-renders the Markdown.
	useLayoutEffect(() => {
		const el = root.current;
		if (el === null || el.querySelector(CHIP_SELECTOR) === null) return;
		applyChipStates(el, fleet);
		return fleet?.subscribe(() => applyChipStates(el, fleet));
	}, [html, fleet]);
	// Relative images carry no `src` until the owner of the document says where to read them from, and are read only
	// as they come near the screen.
	useEffect(() => {
		if (resolveImage === undefined) return;
		let live = true;
		const cancel = whenNear(Array.from(root.current?.querySelectorAll("img[data-md-src]") ?? []), el => {
			const img = el as HTMLImageElement;
			void resolveImage(img.dataset.mdSrc ?? "").then(
				url => {
					if (!live) return;
					if (url === null) img.dataset.broken = "";
					else img.src = url;
				},
				() => {
					if (live) img.dataset.broken = "";
				},
			);
		});
		return () => {
			live = false;
			cancel();
		};
	}, [html, resolveImage]);
	// A local HTML page a reply embeds is read through the session as it comes near, then shown in a frame with no
	// origin of its own (never `allow-same-origin`, so it cannot reach this app's storage). It inherits this page's
	// Content-Security-Policy, which is why it is shown as a document, not loaded from an address on this origin.
	useEffect(() => {
		if (readPage === undefined) return;
		let live = true;
		const cancel = whenNear(Array.from(root.current?.querySelectorAll("a[data-md-page]") ?? []), el => {
			const link = el as HTMLAnchorElement;
			void readPage(link.dataset.mdFile ?? "").then(
				page => {
					if (!live || page === null || link.parentElement === null) return;
					const frame = document.createElement("iframe");
					frame.className = "tr-page-frame";
					frame.setAttribute("sandbox", "allow-scripts allow-forms");
					frame.referrerPolicy = "no-referrer";
					frame.title = link.textContent ?? "";
					if (link.dataset.mdWidth) frame.style.width = link.dataset.mdWidth;
					if (link.dataset.mdHeight) frame.style.height = link.dataset.mdHeight;
					frame.srcdoc = page;
					link.after(frame);
				},
				() => {},
			);
		});
		return () => {
			live = false;
			cancel();
		};
	}, [html, readPage]);
	// A table of numbers the terminal would chart gets the same chart under it (its planner is loaded on demand).
	useEffect(() => {
		const tables = Array.from(
			root.current?.querySelectorAll<HTMLTableElement>("table:not([data-charted])") ?? [],
		).filter(chartCandidate);
		if (tables.length === 0) return;
		let live = true;
		void import("./table-chart").then(
			({ tableChartSvg }) => {
				if (!live) return;
				for (const table of tables) {
					const [header, rows] = tableCells(table);
					const svg = tableChartSvg(header, rows);
					const drawing = svg === undefined ? null : sanitizeSvg(svg);
					table.dataset.charted = "";
					if (drawing === null) continue;
					const figure = document.createElement("div");
					figure.className = "tr-chart tr-svg-figure";
					figure.append(drawing);
					table.after(figure);
				}
			},
			() => {},
		);
		return () => {
			live = false;
		};
	}, [html]);
	return (
		<>
			<div ref={root} className="tr-md" onClick={onClick} dangerouslySetInnerHTML={inner} />
			{mounts.map((mount, i) =>
				createPortal(<DiagramFigure kind={mount.kind} source={mount.source} />, mount.host, String(i)),
			)}
		</>
	);
}

export const Markdown = memo(function Markdown({ text, resolveImage }: MarkdownProps): ReactNode {
	const html = useMemo(() => renderMarkdown(text), [text]);
	return <MarkdownBody html={html} resolveImage={resolveImage} />;
});

/**
 * Rendered leading blocks of a streaming text: `source` is the (tab-expanded)
 * text they cover, ending on a stable block boundary, and `html` their markup.
 */
export interface FrozenMarkdownPrefix {
	readonly source: string;
	readonly html: string;
}

const NO_PREFIX: FrozenMarkdownPrefix = { source: "", html: "" };

/**
 * An own-line display-math opener. A closer appended later turns the text from
 * it on into one block across blank lines, so nothing at or past it freezes.
 */
const MATH_OPENER_LINE = /^ {0,3}(?:\$\$|\\\[)[ \t]*$/m;
/** A whitespace-only line from the sticky offset, capturing its terminator ("\n", or "" at end of text). */
const WHITESPACE_LINE = /[^\S\n]*(\n|$)/y;

/** A group of `:::tab`/`column`/`card` blocks written without their group: a sibling appended after blank lines joins it. */
function mayGainMember(token: Token | undefined): boolean {
	return token?.type === "directive" && (token as { implicit?: boolean }).implicit === true;
}

/**
 * Number of leading `tokens` (lexed from `src`) that end on a stable block
 * boundary: a blank-line break that no append to `src` can move, so that
 * `lex(src) = lex(head) ++ lex(tail)` for the current text and every
 * append-only extension of it. 0 when there is none.
 */
function stableTokenCount(src: string, tokens: readonly Token[]): { count: number; end: number } {
	const opener = MATH_OPENER_LINE.exec(src);
	const mathLimit = opener === null ? src.length : opener.index;
	let pos = 0;
	let count = 0;
	let end = 0;
	for (let i = 0; i < tokens.length; i++) {
		const raw = tokens[i]!.raw;
		const tokenEnd = pos + raw.length;
		if (tokenEnd > mathLimit) break;
		// The break must be followed by real block content: at end of text the
		// next line is unknown; a leading space or newline, or a line of other
		// whitespace, joins the blank run in front of the cut.
		if (raw.endsWith("\n\n") && tokenEnd < src.length) {
			const next = src.charCodeAt(tokenEnd);
			WHITESPACE_LINE.lastIndex = tokenEnd;
			const prev = i > 0 ? tokens[i - 1] : undefined;
			if (
				next !== 0x20 &&
				next !== 0x0a &&
				WHITESPACE_LINE.exec(src) === null &&
				(prev?.type !== "list" || !listMayContinueAt(src, tokenEnd, prev.raw)) &&
				!mayGainMember(tokens[i]) &&
				!mayGainMember(prev)
			) {
				count = i + 1;
				end = tokenEnd;
			}
		}
		pos = tokenEnd;
	}
	return { count, end };
}

/**
 * Renders streaming Markdown `text`, reusing `prefix` (the result of the
 * previous call for an earlier version of the text) when `text` extends it.
 * Only the text after the prefix is lexed and parsed; blocks of it that end on
 * a stable boundary join the returned prefix. The markup equals
 * `md.parse(text)` byte for byte: anything the split cannot reproduce exactly
 * (reference definitions, carriage returns) renders the whole text instead.
 */
export function renderStreamingMarkdown(
	text: string,
	prefix: FrozenMarkdownPrefix,
): { html: string; prefix: FrozenMarkdownPrefix } {
	// `\r` rewrites line structure under marked's normalization; bail out.
	if (text.includes("\r")) return { html: renderMarkdown(text), prefix: NO_PREFIX };
	// Tabs expand to four spaces (as marked's own normalization does), so token
	// raws tile `src` exactly.
	const src = text.includes("\t") ? text.replaceAll("\t", "    ") : text;
	const base = src.length > prefix.source.length && src.startsWith(prefix.source) ? prefix : NO_PREFIX;
	const rest = base.source.length === 0 ? src : src.slice(base.source.length);
	try {
		const tokens = md.lexer(rest);
		// A reference definition resolves links anywhere, including the frozen
		// prefix, which was lexed without it; with no prefix, `tokens` already
		// lexed the whole text with its definitions.
		for (const _label in tokens.links) {
			return { html: base === NO_PREFIX ? md.parser(tokens) : renderMarkdown(text), prefix: NO_PREFIX };
		}
		const { count, end } = stableTokenCount(rest, tokens);
		if (count === 0) return { html: base.html + md.parser(tokens), prefix: base };
		const frozen: FrozenMarkdownPrefix = {
			source: src.slice(0, base.source.length + end),
			html: base.html + md.parser(tokens.slice(0, count)),
		};
		return { html: frozen.html + md.parser(tokens.slice(count)), prefix: frozen };
	} catch {
		return { html: renderMarkdown(text), prefix: NO_PREFIX };
	}
}

/** The frozen prefix a {@link StreamingMarkdown} element currently shows and the child nodes it built. */
interface AppliedFrozen {
	prefix: FrozenMarkdownPrefix;
	nodeCount: number;
}

/**
 * {@link Markdown} for a block that is still streaming: settled leading
 * blocks are rendered once and reused, so each token re-parses only the open
 * tail instead of the whole growing block. Output is identical to
 * {@link Markdown} for the same text.
 *
 * The DOM follows the same split: frozen blocks are parsed into nodes once
 * and kept; each update replaces only the tail's nodes. The container keeps
 * the blocks as direct children, exactly as {@link Markdown} does.
 */
export const StreamingMarkdown = memo(function StreamingMarkdown({ text }: { text: string }): ReactNode {
	const prefixRef = useRef(NO_PREFIX);
	const rootRef = useRef<HTMLDivElement>(null);
	// Unknown after the initial markup; the first update rebuilds.
	const appliedRef = useRef<AppliedFrozen | null>(null);
	// React owns only the initial markup. It re-applies `dangerouslySetInnerHTML` whenever the
	// prop object changes identity, so the object itself must stay constant across renders.
	const [initialHtml] = useState(() => {
		const rendered = renderStreamingMarkdown(text, NO_PREFIX);
		prefixRef.current = rendered.prefix;
		return { __html: rendered.html };
	});
	const shownTextRef = useRef(text);
	useLayoutEffect(() => {
		const root = rootRef.current;
		if (root === null || text === shownTextRef.current) return;
		shownTextRef.current = text;
		const rendered = renderStreamingMarkdown(text, prefixRef.current);
		const prefix = rendered.prefix;
		prefixRef.current = prefix;
		const applied = appliedRef.current;
		if (applied !== null && (prefix === applied.prefix || prefix.html.startsWith(applied.prefix.html))) {
			while (root.childNodes.length > applied.nodeCount) root.lastChild!.remove();
			if (prefix !== applied.prefix) {
				root.insertAdjacentHTML("beforeend", prefix.html.slice(applied.prefix.html.length));
				appliedRef.current = { prefix, nodeCount: root.childNodes.length };
			}
		} else {
			root.innerHTML = prefix.html;
			appliedRef.current = { prefix, nodeCount: root.childNodes.length };
		}
		// `rendered.html` always starts with the frozen prefix's markup.
		root.insertAdjacentHTML("beforeend", rendered.html.slice(prefix.html.length));
	}, [text]);
	return <div ref={rootRef} className="tr-md" dangerouslySetInnerHTML={initialHtml} />;
});
