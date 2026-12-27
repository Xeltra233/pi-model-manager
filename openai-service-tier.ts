// openai-service-tier.ts
//
// 模型级 OpenAI Responses service_tier 注入。

import type { StateDocument } from "./types.ts";

type ActiveModelRef = {
	provider: string;
	id: string;
	api: string;
};

type PayloadRecord = Record<string, unknown>;

function isPayloadRecord(payload: unknown): payload is PayloadRecord {
	return typeof payload === "object" && payload !== null && !Array.isArray(payload);
}

export function injectOpenAIServiceTier(
	payload: unknown,
	model: ActiveModelRef | undefined,
	state: StateDocument,
): PayloadRecord | undefined {
	if (!model || model.api !== "openai-responses") return undefined;
	if (!isPayloadRecord(payload)) return undefined;
	if (payload.model !== model.id) return undefined;
	if ("service_tier" in payload) return undefined;

	const provider = state.providers[model.provider];
	if (!provider?.managed) return undefined;
	const tier = provider.models.find((candidate) => candidate.id === model.id)?.openAIServiceTier;
	if (!tier) return undefined;

	return {
		...payload,
		service_tier: tier,
	};
}
