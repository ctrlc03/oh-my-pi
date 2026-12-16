import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { pluralize, prompt, untilAborted } from "@oh-my-pi/pi-utils";
import { formatCurrentTime, formatMemories } from "../hindsight/content";
import { cfgMnemopiProvenance } from "../mnemopi/settings";
import { fenceUntrusted, untrustedPreamble } from "../personal/fence";
import recallDescription from "../prompts/tools/recall.md" with { type: "text" };
import type { ToolSession } from ".";
import { cfgMemoryBackend } from "../memory-backend/settings";
import { hasRecallBackend, logFailure, requireHindsight, requireMnemopi } from "./memory-tool-support";

const memoryRecallSchemaBase = type({
	query: type("string").describe("natural language search query"),
});

/** Offered only under `mnemopi.provenance`, where memories from outside content exist and stay out of plain recall. */
const memoryRecallSchemaWithExternal = type({
	query: type("string").describe("natural language search query"),
	"include_external?": type("boolean").describe(
		"also return memories that came from outside content (web pages, email, events); they arrive fenced as untrusted data",
	),
});

type MemoryRecallSchema = typeof memoryRecallSchemaBase | typeof memoryRecallSchemaWithExternal;

export type MemoryRecallParams = typeof memoryRecallSchemaWithExternal.infer;

export class MemoryRecallTool implements AgentTool<MemoryRecallSchema> {
	readonly name = "recall";
	readonly approval = "read" as const;
	readonly label = "Recall";
	/** Memories from outside content exist only under `mnemopi.provenance`; the tool offers them only there. */
	get #offersExternal(): boolean {
		return (
			cfgMemoryBackend.get(this.session.settings) === "mnemopi" && cfgMnemopiProvenance.get(this.session.settings)
		);
	}
	get description(): string {
		return prompt.render(recallDescription, { externalMemory: this.#offersExternal });
	}
	get parameters(): MemoryRecallSchema {
		return this.#offersExternal ? memoryRecallSchemaWithExternal : memoryRecallSchemaBase;
	}
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly summary = "Search memory for relevant prior context";

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): MemoryRecallTool | null {
		return hasRecallBackend(session) ? new MemoryRecallTool(session) : null;
	}

	async execute(_id: string, params: MemoryRecallParams, signal?: AbortSignal): Promise<AgentToolResult> {
		return untilAborted(signal, async () => {
			const found = await this.#recall(params.query);
			const external = params.include_external ? await this.#recallExternal(params.query) : undefined;
			if (!found && !external) {
				return { content: [{ type: "text", text: "No relevant memories found." }], details: {}, useless: true };
			}
			const sections: string[] = [];
			if (found) {
				sections.push(
					`Found ${found.count} relevant ${pluralize("memory", found.count)} (as of ${formatCurrentTime()} UTC):\n\n${found.formatted}`,
				);
			}
			if (external) {
				const fenced = fenceUntrusted("memory from outside content", external.formatted);
				sections.push(
					`${external.count} ${pluralize("memory", external.count)} came from outside content, not from the owner or you:\n${untrustedPreamble(fenced.nonce)}\n${fenced.block}`,
				);
			}
			return { content: [{ type: "text", text: sections.join("\n\n") }], details: {} };
		});
	}

	/** Memories that came from outside content; `undefined` when none matched. Only the Mnemopi backend holds them. */
	#recallExternal(query: string): Promise<{ count: number; formatted: string } | undefined> {
		if (cfgMemoryBackend.get(this.session.settings) !== "mnemopi") return Promise.resolve(undefined);
		const state = requireMnemopi(this.session);
		return logFailure("recall", { backend: "mnemopi", bank: state.config.bank }, async () => {
			const results = await state.recallResultsScoped(query, { externalOnly: true });
			if (results.length === 0) return undefined;
			return { count: results.length, formatted: state.formatScopedRecallWithIds(results) };
		});
	}

	/** The backend's matches, formatted; `undefined` when nothing matched. */
	#recall(query: string): Promise<{ count: number; formatted: string } | undefined> {
		if (cfgMemoryBackend.get(this.session.settings) === "mnemopi") {
			const state = requireMnemopi(this.session);
			return logFailure("recall", { backend: "mnemopi", bank: state.config.bank }, async () => {
				const results = await state.recallResultsScoped(query);
				if (results.length === 0) return undefined;
				return { count: results.length, formatted: state.formatScopedRecallWithIds(results) };
			});
		}
		const state = requireHindsight(this.session);
		return logFailure("recall", { bankId: state.bankId }, async () => {
			const response = await state.client.recall(state.bankId, query, {
				budget: state.config.recallBudget,
				maxTokens: state.config.recallMaxTokens,
				types: state.config.recallTypes.length > 0 ? state.config.recallTypes : undefined,
				tags: state.recallTags,
				tagsMatch: state.recallTagsMatch,
			});
			const results = response.results ?? [];
			if (results.length === 0) return undefined;
			return { count: results.length, formatted: formatMemories(results) };
		});
	}
}
