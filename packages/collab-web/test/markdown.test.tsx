import { expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { type FrozenMarkdownPrefix, Markdown, renderStreamingMarkdown } from "../src/components/transcript/Markdown";

function render(text: string): string {
	return renderToStaticMarkup(<Markdown text={text} />);
}

it("preserves tree-shaped soft breaks in paragraphs and tight list items", () => {
	expect(render("Tree\n├── First\n└── Last")).toContain("Tree<br>├── First<br>└── Last");
	expect(render("- Decision:\n  │   └── detail")).toContain("<li>Decision:<br>│   └── detail</li>");
});

it("leaves a relative image without an address for the viewer to fill in, and keeps an absolute one as it is", () => {
	const html = render('![Logo "v2"](docs/logo.png)\n\n![Remote](https://example.com/a.png)');
	expect(html).toContain('<img data-md-src="docs/logo.png" alt="Logo &quot;v2&quot;">');
	expect(html).not.toContain(' src="docs/logo.png"');
	expect(html).toContain('src="https://example.com/a.png"');
});

it("turns links to files on the host into file links instead of addresses on the app's origin", () => {
	const html = render("[`ROADMAP.md`](ROADMAP.md) [plan](docs/DA_PLAN.md#costs) [abs](/Users/me/a.ts)");
	// A relative href would resolve against the page and 404.
	expect(html).not.toContain('href="ROADMAP.md"');
	for (const file of ["ROADMAP.md", "docs/DA_PLAN.md#costs", "/Users/me/a.ts"]) {
		expect(html).toContain(`data-md-file="${file}"`);
	}
});

it("strips allowed text and advisory wrappers, but escapes unsafe markup and entities", () => {
	const html = render(
		'<advisory severity="info">Keep this advice.</advisory>\n<span>&lt;▃&gt;</span> <text>inline</text> <img src=x>',
	);
	for (const text of ["Keep this advice.", "&lt;▃&gt; inline", "&lt;img src=x&gt;"]) expect(html).toContain(text);
	expect(html).not.toMatch(/(?:<|&lt;)\/?(?:span|text|advisory)|<img src=x/);
});

it("rejects unsafe links even after browser normalization, but retains safe hrefs", () => {
	const html = render(
		"[ctl](\u0001javascript:alert(1)) [plain](javascript:alert(1)) [ok](https://example.com) [mail](mailto:a@b.test) [rel](#anchor)",
	);
	expect(html).not.toContain("javascript:alert(1)");
	for (const href of ["https://example.com", "mailto:a@b.test", "#anchor"]) expect(html).toContain(`href="${href}"`);
});

it("typesets all delimiter forms as MathML and marks display mode", () => {
	const inline = render(`${"ordinary prose ".repeat(400)}then $E=mc^2$ and \\(x^2\\)`);
	for (const tex of ["E=mc^2", "x^2"]) expect(inline).toContain(`encoding="application/x-tex">${tex}</annotation>`);
	expect(inline).toContain("<math");
	expect(inline).not.toMatch(/display="block"|katex-html|katex-strut/);
	expect(render("$$E=mc^2$$ and \\[y^2\\]").match(/display="block"/g)).toHaveLength(2);
});

it("preserves rows in display blocks with or without preceding prose", () => {
	const matrix = "$$\n\\begin{pmatrix}a & b \\\\ c & d\\end{pmatrix}\n$$";
	for (const input of [matrix, `prose\n${matrix}\ntail`]) {
		const html = render(input);
		expect(html).toContain('display="block"');
		expect(html).toContain("\\begin{pmatrix}a &amp; b \\\\ c &amp; d\\end{pmatrix}");
	}
	expect(render("prose\n\n$$\na\n\nb\n$$")).toContain('display="block"');
	expect(render("prose\n$$\na\n\nb\n$$")).not.toContain("<math");
});

it.each([
	["it costs $5 and $10, or \\$20", "it costs $5 and $10, or $20"],
	["run `$PATH` and `$5$`", "run <code>$PATH</code> and <code>$5$</code>"],
	["$x `code` y$", "$x <code>code</code> y$"],
	["the price is $5 and growth is $x^2$", "the price is $5 and growth is $x^2$"],
	["streaming $x^2", "streaming $x^2"],
	["streaming \\(x and \\[y", "streaming (x and [y"],
	["before\n   $$\nunclosed", "before<br>   $$<br>unclosed"],
	["$$x$", "$$x$"],
	["total $$x$ pending", "total $$x$ pending"],
])("leaves non-math or incomplete math literal: %s", (input, text) => {
	const html = render(input);
	expect(html).not.toContain("<math");
	expect(html).toContain(`<p>${text}</p>`);
});

it("can typeset after escaped currency, treats a TeX row break as body text, and survives invalid math", () => {
	expect(render("the price is \\$5 and growth is $x^2$")).toContain('encoding="application/x-tex">x^2</annotation>');
	const row = render(String.raw`\(a \\) b\) tail`);
	expect(row).toContain(String.raw`a \\) b`);
	expect(row).toContain("tail");
	const invalid = render("$\\frac$ and **bold**");
	expect(invalid).toContain("\\frac");
	expect(invalid).toContain("<strong>bold</strong>");
});

const EMPTY: FrozenMarkdownPrefix = { source: "", html: "" };
const PARAGRAPHS = "one *emphasis*\n\ntwo `code`\n\nthree";
const STREAM_DOCS = {
	paragraphs: `${PARAGRAPHS}\n`,
	lists: "- a\n- b\n\nprose\n\n1. a\n\n2. b\n\n3) c",
	"loose lists": "- a\n\n- b\n\n* c\n\n+ d",
	"nested list": "- item\n\n  continued\n\n  ```\n  code\n\n  more\n  ```\n\nafter",
	fenced: "Intro.\n\n```ts\na\n\nb\n```\n\n~~~\nx\n\ny\n~~~\n\nend",
	indented: "Intro.\n\n    a\n\n    b\n\nprose\n\n\tc\n\n\td\n\nend",
	blockquotes: "> a\n>\n> b\n\n> c\n\nlazy\n> d\ncontinued\n\nend",
	"HTML blocks": "<div>\n\ninside\n\n</div>\n\ntext\n\n<!-- c\n\nc -->\n\nend",
	tables: "| a | b |\n|---|---|\n| 1 | 2 |\n\nend",
	headings: "# H1\n\ntext\n\nSetext\n===\n\n---\n\n## H2\n\nend",
	"display math": "Intro\n\n$$\na\n\nb\n$$\n\ntext\n\n\\[\nx\n\ny\n\\]\n\nend",
	"unclosed math": `Intro\n\n$$\nx = 1\n\n${PARAGRAPHS}`,
	references: "See [the docs][d].\n\nMiddle.\n\n[d]: https://example.com\n\nAfter [d].",
	whitespace: "a\n\n\u00a0\n\nb\n\n \n\nc\n\n\u00a0x\n\nd",
	CRLF: "a\r\n\r\nb\r\n\r\nc",
	"rich blocks":
		":::note Heads up\nBody\n:::\n\n:::card One\na\n:::\n\n:::card Two\nb\n:::\n\nbetween\n\n::::tabs\n:::tab A\nx\n\ny\n:::\n::::\n\n:::steps\n- ✓ done\n- ○ next\n:::\n\nend",
	embeds: 'Intro\n\n<img src="docs/a.png" alt="A">\n\ntext\n\n<iframe src="https://example.com"></iframe>\n\nend',
};

it.each(Object.entries(STREAM_DOCS))("matches one-shot rendering at each streamed prefix: %s", (_name, doc) => {
	let prefix = EMPTY;
	for (let len = 1; len <= doc.length; len++) {
		const text = doc.slice(0, len);
		const streamed = renderStreamingMarkdown(text, prefix);
		expect(`<div class="tr-md">${streamed.html}</div>`).toBe(render(text));
		prefix = streamed.prefix;
	}
});

it("draws the blocks the system prompt asks for instead of their ::: source", () => {
	// As a reply wrote it: the cards group and its cards share a fence length, and the cards are opened `::: card`.
	const cards = render(
		":::cards\n::: card lunar-sesh (C++, sessionrouter/lunar-sesh/)\nA **router**.\n:::\n::: card two\nB\n:::\n:::",
	);
	expect(cards).not.toContain(":::");
	expect(cards).toContain('<div class="tr-cards">');
	expect(cards.match(/<section class="tr-card">/g)).toHaveLength(2);
	expect(cards).toContain('<div class="tr-card-title">lunar-sesh (C++, sessionrouter/lunar-sesh/)</div>');
	expect(cards).toContain("<strong>router</strong>");

	const callouts = render(
		":::warning Mind it\nBody\n:::\n\n> [!TIP]\n> tip text\n\n<details><summary>Logs</summary>\n\nline\n</details>",
	);
	expect(callouts).toContain(
		'<div class="tr-callout" data-tone="warning" data-kind="warning"><div class="tr-callout-head">Mind it</div>',
	);
	expect(callouts).toContain('data-tone="success" data-kind="tip"><div class="tr-callout-head">Tip</div>');
	expect(callouts).toContain('<details class="tr-fold"><summary>Logs</summary>');

	const tabs = render("::::tabs\n:::tab TS\nts\n:::\n:::tab Rust\nrs\n:::\n::::");
	expect(tabs).toContain('aria-selected="true">TS</button>');
	expect(tabs).toContain('aria-selected="false">Rust</button>');
	expect(tabs).toContain('<div class="tr-tab-panel" role="tabpanel" data-tab="1" hidden><p>rs</p>');
});

it("draws steps by status, stats with their change, and trees with folders", () => {
	const html = render(
		":::steps\n- ✓ built\n- ✗ tests\n- ○ release\n:::\n\n:::stats\n- 8293 ms → 2176 ms · cold join\n- 11 · assets\n:::\n\n:::tree\n- src/\n  - a.ts\n- README.md\n:::",
	);
	expect(html).toContain(
		'<li class="tr-step" data-status="done"><span class="tr-step-mark" aria-label="done">✓ 1.</span><div class="tr-step-body">built</div>',
	);
	expect(html).toContain('data-status="failed"');
	expect(html).toContain('<span class="tr-stat-delta" data-sign="down">−74%</span>');
	expect(html).toContain('<div class="tr-stat-label">cold join</div>');
	expect(html).toContain('<span class="tr-tree-node" data-dir>src/</span>');
	expect(html).toContain('<span class="tr-tree-node">README.md</span>');
});

it("shows an image alone on its line, reads a session file's later, links a page, and keeps other sources as text", () => {
	const html = render(
		'<img src="docs/arch.png" alt="Arch" width="50%">\n\n<img src="https://x.test/a.png" alt="r">\n\n<img src="javascript:alert(1)">\n\n<iframe src="https://example.com" title="Site"></iframe>',
	);
	expect(html).toContain('<img data-md-src="docs/arch.png" alt="Arch" style="width:50%">');
	expect(html).toContain('<img src="https://x.test/a.png" alt="r" loading="lazy">');
	expect(html).toContain("&lt;img src=&quot;javascript:alert(1)&quot;&gt;");
	expect(html).not.toContain('src="javascript');
	expect(html).toContain(
		'<a class="tr-embed-page" href="https://example.com" target="_blank" rel="noopener">Site</a>',
	);
	expect(html).not.toContain("<iframe");
});

it("makes file:line references chips that open the file at the line, except inside a link's label", () => {
	const html = render("See `src/foo.ts:42`, src/bar.rs:3 [INFERENCE] and [label src/x.ts:4](src/x.ts).");
	expect(html).toContain('data-md-file="src/foo.ts" data-md-line="42"><code>src/foo.ts:42</code></a>');
	expect(html).toContain('data-md-file="src/bar.rs" data-md-line="3">src/bar.rs:3</a>');
	expect(html).toContain('<span class="tr-tag" data-tone="warning">inference</span>');
	expect(html).toContain('data-md-file="src/x.ts">label src/x.ts:4</a>');
});

it("marks a closed svg fence for drawing and leaves an open one as code", () => {
	expect(render("```svg\n<svg/>\n```")).toContain('class="tr-code tr-svg" data-svg=""');
	expect(render("```svg\n<svg/>")).not.toContain("tr-svg");
});

it("freezes settled blocks, but invalidates them when text is rewritten", () => {
	const { prefix } = renderStreamingMarkdown(`${PARAGRAPHS}\n\nTail`, EMPTY);
	expect(prefix.source).toBe(`${PARAGRAPHS}\n\n`);
	const rewritten = renderStreamingMarkdown("uno\n\ntwo", prefix);
	expect(`<div class="tr-md">${rewritten.html}</div>`).toBe(render("uno\n\ntwo"));
});
