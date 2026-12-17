import { describe, expect, it } from "bun:test";
import {
	blocksFollowUp,
	blocksMentionedFiles,
	FOLLOW_UP_MAX_CHARS,
	MAX_MENTIONED_FILES,
} from "../src/lib/block-actions";
import { type Block, blocksMarkdown } from "../src/lib/blocks";

const reply = (id: string, text: string): Block => ({ kind: "reply", id, entryId: id, text });
const prompt = (id: string, text: string): Block => ({
	kind: "prompt",
	id,
	entryId: id,
	author: "ana",
	text,
	editable: true,
});
const tool = (id: string, name: string, args: unknown, output = ""): Block => ({
	kind: "tool",
	id,
	entryId: id,
	name,
	args,
	result: { content: [{ type: "text", text: output }], isError: false },
	running: false,
});

describe("blocksMarkdown for a selection (what Copy as Markdown puts on the clipboard)", () => {
	it("labels prompts only when several blocks are selected", () => {
		expect(blocksMarkdown([prompt("p", "why?")])).toBe("why?");
		expect(blocksMarkdown([prompt("p", "why?"), reply("r", "because")])).toBe("**ana:**\n\nwhy?\n\nbecause");
	});
});

describe("blocksMentionedFiles", () => {
	it("reads Markdown file links, with the line from a fragment or a suffix", () => {
		const files = blocksMentionedFiles([
			reply("r", "See [the plan](docs/PLAN.md#L12), [code](src/a.ts:40) and [site](https://example.com/x.ts)."),
		]);
		expect(files).toEqual([
			{ path: "docs/PLAN.md", line: 12 },
			{ path: "src/a.ts", line: 40 },
		]);
	});

	it("reads path:line references in prose, code spans and tool output", () => {
		const files = blocksMentionedFiles([
			reply("r", "The bug is in `src/x.ts:7` and (lib/y.rs:3:9)."),
			tool("t", "bash", { command: "grep -n foo ." }, "src/z.ts:12:const foo = 1;\n12:30:45 done"),
		]);
		expect(files).toEqual([
			{ path: "src/x.ts", line: 7 },
			{ path: "lib/y.rs", line: 3 },
			{ path: "src/z.ts", line: 12 },
		]);
	});

	it("takes the files tool calls act on, but not folders or globs", () => {
		const files = blocksMentionedFiles([
			tool("a", "read", { path: "src/a.ts" }),
			tool("b", "find", { path: "src/" }),
			tool("c", "grep", { path: "src/**/*.ts" }),
			tool("d", "read", { path: "src/b.ts:10-20" }),
		]);
		expect(files).toEqual([{ path: "src/a.ts" }, { path: "src/b.ts", line: 10 }]);
	});

	it("lists a file once, keeping a line when a later mention has one", () => {
		const files = blocksMentionedFiles([reply("r", "[a](./src/a.ts) then src/a.ts:9 and src/a.ts:20")]);
		expect(files).toEqual([{ path: "./src/a.ts", line: 9 }]);
	});

	it("caps the list", () => {
		const text = Array.from({ length: 30 }, (_, i) => `src/f${i}.ts:1`).join(" ");
		const files = blocksMentionedFiles([reply("r", text)]);
		expect(files).toHaveLength(MAX_MENTIONED_FILES);
		expect(files[0]?.path).toBe("src/f0.ts");
	});

	it("finds nothing in text without files", () => {
		expect(blocksMentionedFiles([reply("r", "Done at 10:30, see localhost:3000 and https://a.com/b.ts")])).toEqual(
			[],
		);
	});
});

describe("blocksFollowUp", () => {
	it("quotes every line, keeps blank lines quoted, and ends on an empty line to type on", () => {
		expect(blocksFollowUp([reply("r", "\nfirst\n\nsecond\n")])).toBe("> first\n>\n> second\n\n");
	});

	it("is empty when the blocks hold no text", () => {
		expect(blocksFollowUp([reply("r", "  \n")])).toBe("");
	});

	it("cuts a long selection at a line and says so", () => {
		const lines = Array.from({ length: 400 }, (_, i) => `line ${i} of the log`);
		const quote = blocksFollowUp([reply("r", lines.join("\n"))]);
		expect(quote.length).toBeLessThan(FOLLOW_UP_MAX_CHARS * 1.2);
		expect(quote.endsWith("> […]\n\n")).toBe(true);
		expect(quote).toContain("> line 0 of the log\n");
		expect(quote).not.toContain("line 399");
		for (const line of quote.trimEnd().split("\n")) expect(line.startsWith(">")).toBe(true);
	});
});
