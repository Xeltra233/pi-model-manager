// openai-responses-payload.ts
//
// 为受管理的 Responses 接入提取首条系统规则，保持顶层 instructions 的接入约定。

import { createCodexUuidV7, type CodexSessionIdentity } from "./presets/codex-client-identity.ts";
import { isObjectRecord } from "./common.ts";
import type { StateDocument } from "./types.ts";

type ActiveModelRef = {
	provider: string;
	id: string;
	api: string;
};

type PayloadRecord = Record<string, unknown>;

function isPayloadRecord(payload: unknown): payload is PayloadRecord {
	return isObjectRecord(payload);
}

function isPromptRole(role: unknown): role is "developer" | "system" {
	return role === "developer" || role === "system";
}

function extractTextInstruction(content: unknown): string | undefined {
	if (typeof content === "string") {
		const trimmed = content.trim();
		return trimmed ? content : undefined;
	}
	if (!Array.isArray(content)) return undefined;

	const parts: string[] = [];
	for (const item of content) {
		if (!isObjectRecord(item)) return undefined;
		const type = item.type;
		if (type !== "input_text" && type !== "text") return undefined;
		if (typeof item.text !== "string") return undefined;
		if (item.text.trim()) parts.push(item.text);
	}
	const instruction = parts.join("\n");
	return instruction.trim() ? instruction : undefined;
}


function normalizeOpenAIResponsesInstructionsPayload(payload: unknown): PayloadRecord | undefined {
	if (!isPayloadRecord(payload)) return undefined;
	if (payload.instructions !== undefined) return undefined;

	const input = payload.input;
	if (!Array.isArray(input) || input.length === 0) return undefined;

	const leadingItem = input[0];
	if (!isObjectRecord(leadingItem) || !isPromptRole(leadingItem.role)) return undefined;

	const instructions = extractTextInstruction(leadingItem.content);
	if (!instructions) return undefined;

	return {
		...payload,
		instructions,
		input: input.slice(1),
	};
}

/** Pi 的 onPayload 完成后生成一次；同一请求的 WS、HTTP 和重试共享该轮。 */
export function completeCodexResponsesPayload(payload: unknown, modelId: string, identity: CodexSessionIdentity, cacheEnabled: boolean) {
	if (!isObjectRecord(payload) || payload.model !== modelId || payload.client_metadata !== undefined) return undefined;
	const { sessionId, windowId, installationId, contextWindowId } = identity;
	const turnId = createCodexUuidV7();
	const effort = isObjectRecord(payload.reasoning) ? payload.reasoning.effort : undefined;
	// 与 OMP 的 Codex 0.177.4 模板对齐。非 ASCII 模型名用 JSON 转义，保证 HTTP 头能逐字复用。
	const turn = JSON.stringify({
		installation_id: installationId, session_id: sessionId, thread_id: sessionId, agent_name: "/root",
		turn_id: turnId, window_id: windowId, window_number: 0, context_window_id: contextWindowId,
		request_kind: "turn", history_initialization: "new", root_turn_id: turnId, thread_source: "user",
		turn_trigger: "user", sandbox: "none", sandbox_mode: "danger-full-access", auto_review_enabled: false,
		node_repl_auto_review_required: false, node_repl_disabled: false, turn_started_at_unix_ms: Date.now(),
		analytics_enabled: true, model: modelId,
		reasoning_effort: typeof effort === "string" && effort ? effort : undefined,
	}).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
	const next: PayloadRecord = {
		...payload,
		client_metadata: {
			root_turn_id: turnId, "x-codex-installation-id": installationId, session_id: sessionId,
			thread_id: sessionId, "x-codex-window-id": windowId, "x-codex-turn-metadata": turn, turn_id: turnId,
		},
	};
	if (next.store === undefined) next.store = false;
	if (next.include === undefined && isObjectRecord(next.reasoning)) next.include = ["reasoning.encrypted_content"];
	if (Array.isArray(next.tools) && next.tools.length > 0) {
		if (next.tool_choice === undefined) next.tool_choice = "auto";
		if (next.parallel_tool_calls === undefined) next.parallel_tool_calls = true;
	}
	if (cacheEnabled && next.prompt_cache_key === undefined) next.prompt_cache_key = sessionId;
	if (next.metadata === undefined) next.metadata = { pi_session_id: sessionId, pi_turn_id: turnId };
	return { payload: next, turn };
}

export function normalizeManagedOpenAIResponsesPayload(
	payload: unknown,
	model: ActiveModelRef | undefined,
	state: StateDocument,
): PayloadRecord | undefined {
	if (!model || model.api !== "openai-responses") return undefined;
	if (!isPayloadRecord(payload) || payload.model !== model.id) return undefined;

	const provider = state.providers[model.provider];
	if (!provider?.managed) return undefined;
	const storedModel = provider.models.find((candidate) => candidate.id === model.id);
	if (!storedModel || (storedModel.api ?? provider.api) !== model.api) return undefined;

	return normalizeOpenAIResponsesInstructionsPayload(payload);
}
