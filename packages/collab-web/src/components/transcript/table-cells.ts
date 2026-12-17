/**
 * A rendered table read back as Markdown cells, the form the chart planner reads (`table-chart.ts`): the planner takes
 * emphasis from the source (`**4**`, the value a reply wants noticed), which the page keeps as `<strong>`.
 */

/** Fewest body rows a table needs before the planner is loaded for it. */
const MIN_ROWS = 2;

/** A cell's content as Markdown: text, with bold marked as `**`, a line break as a space, and no other markup. */
function cellMarkdown(node: Node): string {
	let out = "";
	for (const child of node.childNodes) {
		if (child.nodeType === 3) {
			out += child.nodeValue ?? "";
		} else if (child.nodeType === 1) {
			const el = child as Element;
			if (el.localName === "br") out += " ";
			else if (el.localName === "strong" || el.localName === "b") out += `**${cellMarkdown(el)}**`;
			else out += cellMarkdown(el);
		}
	}
	return out.trim();
}

/** The header cells and the body rows of `table`. */
export function tableCells(table: HTMLTableElement): [header: string[], rows: string[][]] {
	const header = Array.from(table.tHead?.rows[0]?.cells ?? [], cellMarkdown);
	const rows = Array.from(table.tBodies, body =>
		Array.from(body.rows, row => Array.from(row.cells, cellMarkdown)),
	).flat();
	return [header, rows];
}

/**
 * Whether `table` could be one of numbers worth planning a chart for: a header, a few rows and a digit in the body.
 * Cheap, so tables that cannot be charted never cost the planner's download.
 */
export function chartCandidate(table: HTMLTableElement): boolean {
	const head = table.tHead?.rows[0];
	if (head === undefined || head.cells.length < 2) return false;
	const rows = Array.from(table.tBodies, body => Array.from(body.rows)).flat();
	return (
		rows.length >= MIN_ROWS && rows.some(row => Array.from(row.cells).some(cell => /\d/.test(cell.textContent ?? "")))
	);
}
