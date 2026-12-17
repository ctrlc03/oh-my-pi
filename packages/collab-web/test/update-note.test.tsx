import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { HealthNote } from "../src/components/shell/HealthNote";
import { UpdateNote } from "../src/components/shell/UpdateNote";
import type { CompanionClient, CompanionRelease } from "../src/lib/companion";

const client = {} as CompanionClient;
const release: CompanionRelease = {
	current: "collab-v19.7.0-2",
	latest: "collab-v19.7.0-10",
	updateAvailable: true,
	canUpdate: true,
};
const html = (patch: Partial<CompanionRelease> | null) =>
	renderToStaticMarkup(<UpdateNote client={client} release={patch === null ? null : { ...release, ...patch }} />);

describe("UpdateNote", () => {
	it("offers the newer release and says running sessions keep their version", () => {
		const text = html({});
		expect(text).toContain("Update to v19.7.0-10");
		expect(text).toContain("keep the old version");
	});

	it("offers nothing when the computer is current, cannot update itself, or predates updates", () => {
		expect(html({ updateAvailable: false })).toBe("");
		expect(html({ canUpdate: false, reason: "source checkout" })).toBe("");
		expect(html(null)).toBe("");
	});

	it("shows an update running (started from any device) without a button, and a failure", () => {
		const running = html({ updating: true });
		expect(running).toContain("Updating your computer to v19.7.0-10");
		expect(running).not.toContain("<button");
		expect(html({ updateAvailable: false, error: "download failed" })).toContain(
			"The update failed: download failed",
		);
	});
});

describe("HealthNote", () => {
	it("lists each problem with its fix, errors in the red style", () => {
		const text = renderToStaticMarkup(
			<HealthNote
				items={[
					{ id: "tmux", level: "error", message: "tmux is not installed.", fix: "Install tmux." },
					{ id: "relay", level: "warning", message: "The relay is down." },
				]}
			/>,
		);
		expect(text).toContain("tmux is not installed.");
		expect(text).toContain("Install tmux.");
		expect(text.match(/sh-power-low/g)?.length).toBe(1);
		expect(renderToStaticMarkup(<HealthNote items={[]} />)).toBe("");
	});
});
