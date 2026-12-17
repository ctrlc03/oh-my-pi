/**
 * The HTML export viewer's stand-in for `components/transcript/table-chart.ts` (scripts/build-export-viewer.ts
 * resolves that module here): the chart planner would be a large part of the pinned viewer, and exports draw tables as
 * tables.
 */
export function tableChartSvg(): string | undefined {
	return undefined;
}

export const MIN_CHART_ROWS = Number.POSITIVE_INFINITY;
