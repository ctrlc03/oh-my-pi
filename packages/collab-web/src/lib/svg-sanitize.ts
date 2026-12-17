/**
 * A reply's ```` ```svg ```` drawing, made safe to put in the page: parsed as SVG and rebuilt from an allowlist of
 * drawing elements and attributes, so no script, event handler, foreign content, external reference or `url()` fetch
 * survives. Colors the prompt asks drawings to use (`var(--fg)`, `--muted`, `--surface`, `--success`, `--c1`…) resolve
 * against the transcript's own theme (`.tr-svg-figure` in transcript.css), which an `<img>` could not do.
 */

const SVG_NS = "http://www.w3.org/2000/svg";

/** Largest drawing source drawn; a larger one stays as its code. */
export const MAX_SVG_SOURCE = 256 * 1024;

const ELEMENTS: ReadonlySet<string> = new Set([
	"svg",
	"g",
	"defs",
	"symbol",
	"use",
	"title",
	"desc",
	"path",
	"rect",
	"circle",
	"ellipse",
	"line",
	"polyline",
	"polygon",
	"text",
	"tspan",
	"textPath",
	"linearGradient",
	"radialGradient",
	"stop",
	"marker",
	"clipPath",
	"mask",
	"pattern",
	"filter",
	"feGaussianBlur",
	"feOffset",
	"feBlend",
	"feMerge",
	"feMergeNode",
	"feFlood",
	"feComposite",
	"feColorMatrix",
	"feDropShadow",
]);

/**
 * Attribute values that could fetch, run or escape: `javascript:`, `url(` not to a fragment, CSS imports and
 * expressions, and any backslash, since a CSS escape (`\75rl(`) spells `url(` where no text check sees it.
 */
function unsafeValue(value: string): boolean {
	if (value.includes("\\")) return true;
	const compact = value.replace(/\s+/g, "").toLowerCase();
	if (compact.includes("javascript:") || compact.includes("@import") || compact.includes("expression(")) return true;
	for (const match of compact.matchAll(/url\(/g)) {
		const rest = compact.slice(match.index + 4).replace(/^["']/, "");
		if (!rest.startsWith("#")) return true;
	}
	return false;
}

/** Properties a `style` attribute keeps: paint and text, nothing that places, sizes or loads. */
const STYLE_PROPERTIES: ReadonlySet<string> = new Set([
	"fill",
	"fill-opacity",
	"fill-rule",
	"stroke",
	"stroke-width",
	"stroke-opacity",
	"stroke-dasharray",
	"stroke-dashoffset",
	"stroke-linecap",
	"stroke-linejoin",
	"opacity",
	"color",
	"stop-color",
	"stop-opacity",
	"font",
	"font-family",
	"font-size",
	"font-style",
	"font-weight",
	"text-anchor",
	"dominant-baseline",
	"letter-spacing",
]);

/** A `style` value with only the {@link STYLE_PROPERTIES} declarations whose values are safe; "" when none are. */
function safeStyle(value: string): string {
	return value
		.split(";")
		.map(declaration => declaration.trim())
		.filter(declaration => {
			const colon = declaration.indexOf(":");
			if (colon <= 0) return false;
			const property = declaration.slice(0, colon).trim().toLowerCase();
			return STYLE_PROPERTIES.has(property) && !unsafeValue(declaration.slice(colon + 1));
		})
		.join(";");
}

function allowedAttribute(name: string, value: string): boolean {
	const lower = name.toLowerCase();
	if (lower.startsWith("on")) return false;
	if (lower === "href" || lower === "xlink:href") return value.trim().startsWith("#");
	return !unsafeValue(value);
}

function copy(source: Element, doc: Document): Element | null {
	if (source.namespaceURI !== SVG_NS || !ELEMENTS.has(source.localName)) return null;
	const out = doc.createElementNS(SVG_NS, source.localName);
	for (const attr of Array.from(source.attributes)) {
		if (attr.name.toLowerCase() === "style") {
			const style = safeStyle(attr.value);
			if (style) out.setAttribute("style", style);
			continue;
		}
		if (!allowedAttribute(attr.name, attr.value)) continue;
		if (attr.namespaceURI) out.setAttributeNS(attr.namespaceURI, attr.name, attr.value);
		else out.setAttribute(attr.name, attr.value);
	}
	for (const child of Array.from(source.childNodes)) {
		if (child.nodeType === 3) out.appendChild(doc.createTextNode(child.nodeValue ?? ""));
		else if (child.nodeType === 1) {
			const kept = copy(child as Element, doc);
			if (kept) out.appendChild(kept);
		}
	}
	return out;
}

/** The drawing `source` as a safe `<svg>` element of `doc`; null when it is not a well-formed SVG or too large. */
export function sanitizeSvg(source: string, doc: Document = document): SVGSVGElement | null {
	if (source.length > MAX_SVG_SOURCE || typeof DOMParser === "undefined") return null;
	const parsed = new DOMParser().parseFromString(source.trim(), "image/svg+xml");
	const root = parsed.documentElement;
	if (!root || root.localName !== "svg" || parsed.getElementsByTagName("parsererror").length > 0) return null;
	const svg = copy(root, doc) as SVGSVGElement | null;
	if (svg === null) return null;
	// Scales with its box, as an image does; the drawing's own size caps it.
	if (!svg.hasAttribute("viewBox")) {
		const w = Number.parseFloat(svg.getAttribute("width") ?? "");
		const h = Number.parseFloat(svg.getAttribute("height") ?? "");
		if (w > 0 && h > 0) svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
	}
	const width = Number.parseFloat(svg.getAttribute("width") ?? "") || Number(svg.viewBox?.baseVal?.width) || 0;
	svg.removeAttribute("width");
	svg.removeAttribute("height");
	if (width > 0) svg.style.maxWidth = `${width}px`;
	svg.setAttribute("role", "img");
	return svg;
}
