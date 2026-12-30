// openai-responses-payload.ts
//
// 为受管理的 Responses 接入提取首条系统规则，保持顶层 instructions 的接入约定。

import { randomUUID } from "node:crypto";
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

/** Standard Responses fields only. Pi builds this once, before selecting WS or HTTP. */
export function completeCodexResponsesPayload(payload: unknown, modelId: string, sessionId: string, cacheEnabled: boolean): unknown {
	if (!isObjectRecord(payload) || payload.model !== modelId) return payload;
	const next = { ...payload };
	if (next.store === undefined) next.store = false;
	if (next.include === undefined && isObjectRecord(next.reasoning)) next.include = ["reasoning.encrypted_content"];
	if (Array.isArray(next.tools) && next.tools.length > 0) {
		if (next.tool_choice === undefined) next.tool_choice = "auto";
		if (next.parallel_tool_calls === undefined) next.parallel_tool_calls = true;
	}
	if (cacheEnabled && next.prompt_cache_key === undefined) next.prompt_cache_key = sessionId;
	// Never overwrite application metadata or send a simulated installation / attestation.
	if (next.metadata === undefined) next.metadata = { pi_session_id: sessionId, pi_turn_id: randomUUID() };
	return next;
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
