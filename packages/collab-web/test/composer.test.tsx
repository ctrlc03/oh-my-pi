import { expect, it } from "bun:test";
import type { KeyboardEvent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Composer, type ComposerProps, shouldSubmitOnEnter } from "../src/components/shell/Composer";
import { guestClient } from "./helpers/Ucollabweb1";

function props(uiRequest: ComposerProps["uiRequest"]): ComposerProps {
	return {
		client: guestClient(),
		phase: "live",
		readOnly: false,
		uiRequest,
		working: true,
		queuedMessageCount: 0,
		followUp: false,
		followUps: [],
		upload: null,
		draftKey: null,
		voice: null,
		models: null,
		model: undefined,
		thinkingLevel: undefined,
		thinkingLevels: undefined,
		followsRoom: false,
		promptModel: false,
		onSessionCommand: () => {},
	};
}

function render(uiRequest: ComposerProps["uiRequest"]): string {
	return renderToStaticMarkup(<Composer {...props(uiRequest)} />);
}

it("offers host choices and their descriptions to mobile guests", () => {
	const html = render({
		reqId: 1,
		kind: "select",
		title: "Continue?",
		options: ["Yes", { label: "No", description: "Stop here" }],
	});
	for (const label of ["Continue?", "Yes", "Stop here"]) expect(html).toContain(label);
});

it("shows what a question is about above it", () => {
	const context = "The migration locks the table.";
	const requests: NonNullable<ComposerProps["uiRequest"]>[] = [
		{ reqId: 1, kind: "select", title: "Run it now?", context, options: ["Yes"] },
		{ reqId: 2, kind: "editor", title: "Run it now?", context },
	];
	for (const request of requests) {
		const html = render(request);
		expect(html).toContain(context);
		expect(html.indexOf(context)).toBeLessThan(html.indexOf("Run it now?"));
	}
});

function buttons(html: string): string[] {
	const found: string[] = [];
	new HTMLRewriter()
		.on("button[title]", {
			element(el) {
				found.push(el.getAttribute("title") ?? "");
			},
		})
		.transform(html);
	return found;
}

it("offers 'After turn' only while the agent works on a host that supports it", () => {
	const idle = props(null);
	const after = "Send when this turn ends (Alt+Enter)";
	expect(buttons(renderToStaticMarkup(<Composer {...idle} followUp working />))).toContain(after);
	expect(buttons(renderToStaticMarkup(<Composer {...idle} followUp working={false} />))).not.toContain(after);
	expect(buttons(renderToStaticMarkup(<Composer {...idle} followUp={false} working />))).not.toContain(after);
});

it("lists queued follow-ups as chips and keeps them out of the queued badge", () => {
	const idle = props(null);
	const html = renderToStaticMarkup(
		<Composer {...idle} followUp followUps={["run the tests", "then commit"]} queuedMessageCount={3} />,
	);
	expect(html).toContain("run the tests");
	expect(html).toContain("then commit");
	expect(html).toContain('aria-label="1 message queued"');
	const all = renderToStaticMarkup(<Composer {...idle} followUp followUps={["a", "b"]} queuedMessageCount={2} />);
	expect(all).not.toContain("sh-queued");
});

it("hides the remove action from read-only guests", () => {
	const html = renderToStaticMarkup(<Composer {...props(null)} readOnly followUps={["later"]} />);
	expect(html).toContain("later");
	expect(html).not.toContain("remove queued follow-up");
});

const TASKS = {
	todos: { phases: [], done: 2, total: 5, current: "Check half-open socket handling" },
	subagents: null,
	hasAgent: () => false,
	onOpenAgent: () => {},
};

it("holds the task line, the chips and the field in one card", () => {
	const html = renderToStaticMarkup(<Composer {...props(null)} working={false} tasks={TASKS} />);
	const card = html.indexOf("sh-composer-card");
	expect(card).toBeGreaterThan(-1);
	expect(html.indexOf("sh-tasks", card)).toBeGreaterThan(card);
	expect(html).toContain("Tasks 2/5");
	expect(html.indexOf("sh-quick-chip", card)).toBeGreaterThan(card);
	expect(html.indexOf("sh-composer-input", card)).toBeGreaterThan(html.indexOf("sh-quick-chip"));
	expect(html.split("sh-composer-card").length - 1).toBe(1);
});

it("shows no task line without tasks, and no chips while the agent works", () => {
	expect(renderToStaticMarkup(<Composer {...props(null)} working={false} />)).not.toContain("sh-tasks");
	const working = renderToStaticMarkup(<Composer {...props(null)} working tasks={TASKS} />);
	expect(working).toContain("Tasks 2/5");
	expect(working).not.toContain("sh-quick-chip");
});

it("takes an agent's question into the same card, task line included", () => {
	const ask = props({ reqId: 3, kind: "editor", title: "Name it", prefill: "" });
	const html = renderToStaticMarkup(<Composer {...ask} tasks={TASKS} />);
	expect(html).toContain("sh-composer-ask");
	expect(html.indexOf("sh-tasks", html.indexOf("sh-composer-card"))).toBeGreaterThan(-1);
});

/** Each option row's marker, in order ("" for a row without one). */
function markers(html: string): string[] {
	return [...html.matchAll(/<span class="sh-ask-option-marker">([^<]*)<\/span>/g)].map(match => match[1]!);
}

it("fills the radio row the host preselected, as the terminal does", () => {
	const html = render({
		reqId: 3,
		kind: "select",
		title: "Pick one",
		options: ["A", "B", "C"],
		initialIndex: 1,
		selectionMarker: "radio",
	});
	expect(markers(html)).toEqual(["○", "◉", "○"]);
	expect(html.match(/sh-ask-option-checked/g)?.length).toBe(1);
});

it("leaves action rows after markableCount without a marker", () => {
	const radio = render({
		reqId: 4,
		kind: "select",
		title: "Pick one",
		options: ["A", "B", "Other (type your own)", "Discuss in chat"],
		initialIndex: 0,
		selectionMarker: "radio",
		markableCount: 2,
	});
	expect(markers(radio)).toEqual(["◉", "○", "", ""]);
	const checkbox = render({
		reqId: 5,
		kind: "select",
		title: "Pick some",
		options: ["A", "B", "Next"],
		selectionMarker: "checkbox",
		checkedIndices: [1],
		markableCount: 2,
	});
	expect(markers(checkbox)).toEqual(["☐", "☑", ""]);
});

it("preserves a whitespace-only host editor draft and keeps submit enabled", () => {
	const html = render({ reqId: 2, kind: "editor", title: "Other", prefill: "   " });
	expect(html).toContain("Other");
	expect(html).toContain(">   </textarea>");
	expect(html).toContain("Submit");
	let enabled = false;
	new HTMLRewriter()
		.on('button[title="Submit response"]:not([disabled])', {
			element() {
				enabled = true;
			},
		})
		.transform(html);
	expect(enabled).toBe(true);
});

it("inserts a newline instead of submitting on touch keyboards", () => {
	const event = {
		key: "Enter",
		shiftKey: false,
		nativeEvent: { isComposing: false },
	} as KeyboardEvent<HTMLTextAreaElement>;
	expect(shouldSubmitOnEnter(event, false, true)).toBe(false);
});

it.each([
	["Enter", false, false, false, true],
	["Enter", true, false, false, false],
	["Enter", false, true, false, false],
	["Enter", false, false, true, false],
	["a", false, false, false, false],
])("submits %s with Shift=%s, native IME=%s, WebKit IME=%s: %s", (key, shiftKey, isComposing, webkit, submit) => {
	const event = { key, shiftKey, nativeEvent: { isComposing } } as KeyboardEvent<HTMLTextAreaElement>;
	expect(shouldSubmitOnEnter(event, webkit)).toBe(submit);
});
