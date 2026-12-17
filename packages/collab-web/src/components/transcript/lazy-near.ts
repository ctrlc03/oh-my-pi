/**
 * Runs work for elements only once they come near the screen: a reply's images read through the companion and its page
 * previews are fetched as the reader scrolls toward them, not all together when a long transcript mounts.
 */

/** How far outside the scrolling box an element counts as near: about a screenful ahead of a reader. */
export const NEAR_MARGIN_PX = 600;

/** The nearest ancestor that scrolls vertically, or null when the page itself does. */
function scrollParent(el: Element): Element | null {
	for (let parent = el.parentElement; parent !== null; parent = parent.parentElement) {
		const { overflowY } = getComputedStyle(parent);
		if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") return parent;
	}
	return null;
}

/**
 * Calls `load` once for each of `elements` when it comes within {@link NEAR_MARGIN_PX} of its scrolling box (so an
 * element in a collapsed block waits until it is shown). Without `IntersectionObserver`, every element loads at
 * once. Returns the cancel: elements not yet near are never loaded.
 */
export function whenNear(elements: readonly Element[], load: (el: Element) => void): () => void {
	if (elements.length === 0) return () => {};
	if (typeof IntersectionObserver === "undefined") {
		for (const el of elements) load(el);
		return () => {};
	}
	// A margin on the viewport does not reach into a scrolling ancestor, which clips first: observe against the scroller.
	const observer = new IntersectionObserver(
		entries => {
			for (const entry of entries) {
				if (!entry.isIntersecting) continue;
				observer.unobserve(entry.target);
				load(entry.target);
			}
		},
		{ root: scrollParent(elements[0]!), rootMargin: `${NEAR_MARGIN_PX}px 0px` },
	);
	for (const el of elements) observer.observe(el);
	return () => observer.disconnect();
}
