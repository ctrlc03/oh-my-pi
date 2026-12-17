/**
 * The chart under a table of numbers, decided and drawn by the terminal's own planner (`tui.autoGraph`, local guess):
 * the same reading of cells, the same rules for which tables get a chart and the same SVG, whose colors are the
 * figure tokens (`var(--c1)`, `var(--muted)`…) that `.tr-svg-figure` resolves in the transcript's theme. Loaded on
 * demand: the planner is large and most replies have no table of numbers.
 */
import { buildChart, planChart, worthCharting } from "../../../../coding-agent/src/auto-graph/chart-plan";
import { renderChartSvg } from "../../../../coding-agent/src/auto-graph/chart-svg";
import { analyzeTable } from "../../../../coding-agent/src/auto-graph/table-data";

/** Fewest body rows a table needs before it is read at all: with fewer there is nothing to compare. */
export const MIN_CHART_ROWS = 2;

/** Charts kept per table source, so a block that renders again (a reply as it settles) does not plan its tables again. */
const CACHE_LIMIT = 64;
const cache = new Map<string, string | null>();

/**
 * The chart SVG for a table (`header` and body `rows`, each cell as Markdown), or undefined when the table is not
 * one the terminal would chart: no readable numbers, no shape that fits, or a chart not worth drawing.
 */
export function tableChartSvg(header: readonly string[], rows: readonly (readonly string[])[]): string | undefined {
	if (rows.length < MIN_CHART_ROWS) return undefined;
	const key = JSON.stringify([header, rows]);
	const known = cache.get(key);
	if (known !== undefined) return known ?? undefined;
	const analysis = analyzeTable(header, rows);
	const plan = planChart(analysis);
	const spec = plan && buildChart(analysis, plan);
	const svg = spec && worthCharting(spec) ? renderChartSvg(spec) : null;
	if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!);
	cache.set(key, svg);
	return svg ?? undefined;
}
