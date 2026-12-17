import { describe, expect, it } from "bun:test";
import { appVersionLabel, ompLine, parseOmpBuild, versionLine } from "../src/main/version-text";

describe("parseOmpBuild", () => {
	it("reads the build line of omp companion --help", () => {
		expect(parseOmpBuild("omp companion\n\nBuild: collab-v19.7.0-2 (ctrlc03/oh-my-pi)\nUsage: omp companion")).toBe(
			"collab-v19.7.0-2 (ctrlc03/oh-my-pi)",
		);
	});

	it("is null for a help without one (an older build)", () => {
		expect(parseOmpBuild("Usage: omp companion")).toBeNull();
		expect(parseOmpBuild("Build:   \n")).toBeNull();
	});
});

describe("version texts", () => {
	it("names the release tag, or a development build with the package version", () => {
		const release = { tag: "collab-v19.7.0-2", repo: "o/r" };
		expect(appVersionLabel(release, "0.1.0")).toBe("collab-v19.7.0-2");
		expect(versionLine(release, "0.1.0")).toBe("Version collab-v19.7.0-2");
		expect(versionLine({ tag: null, repo: "o/r" }, "0.1.0")).toBe("Version 0.1.0 (development build)");
	});

	it("says what is known of the omp", () => {
		expect(ompLine({ kind: "build", label: "collab-v19.7.0-2 (o/r)" })).toBe("omp collab-v19.7.0-2 (o/r)");
		expect(ompLine({ kind: "checkout" })).toContain("source checkout");
		expect(ompLine({ kind: "unreadable" })).toContain("not reported");
		expect(ompLine(null)).toContain("looking");
	});
});
