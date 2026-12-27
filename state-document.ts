// state-document.ts
//
// 纯函数模块：draft ↔ stored 转换、validate、upsert/delete、显示用助手。
// 不做 IO，不依赖 ctx/pi；测试时直接喂 fixture 即可。
//
// 设计原则：
//   - 所有 upsert/delete 都返回新 StateDocument（不可变，深拷贝再改）
//   - validate 返回 string[]（空数组 = 通过）
//   - builtInProviderIds 由调用方传入，校验“接入 ID 不与 pi 内置 id 冲突”
//     （由调用方从 catalog 边界传入，避免本纯函数模块依赖 Pi 运行时 API）

import { cloneJson, cloneStringRecord, hasStringRecordEntries, stringifyJson, trimOrFallback } from "./common.ts";
import {
	applyAnthropicThinkingCompat,
	isAnthropicThinkingDisabledRejected,
	resolveAnthropicThinkingProtocol,
} from "./anthropic-thinking.ts";
import {
	getConfigValueEnvVarNames,
	getSingleConfigValueEnvVarName,
	isCommandConfigValue,
} from "./config-value-reference.ts";
import { joinLocalizedList, t } from "./i18n.ts";
import { findPresetForApi } from "./presets/providers.ts";
import { normalizeThinkingLevelMap } from "./presets/thinking.ts";
import { isSensitiveHeaderName } from "./sensitive-redaction.ts";
import { fromNativeBaseUrl, resolveRuntimeBaseUrl, validateRequestBaseUrl } from "./runtime-base-url.ts";
import type {
	ApiKind,
	CompatSettings,
	OpenAIChatCompatibilityMode,
	ModelDraft,
	ProviderDraft,
	RequestHeaderProfileDraft,
	StateDocument,
	StoredModel,
	StoredProvider,
	StoredRequestHeaderProfile,
	ThinkingLevelMap,
} from "./types.ts";
import { DEFAULT_PROVIDER_HTTP_PROXY_URL, ZERO_COST } from "./types.ts";

// ========== 小工具 ==========

const API_KINDS: ApiKind[] = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"];
const ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const MAX_PROVIDER_ID_LENGTH = 48;
const RESERVED_REQUEST_HEADER_PROFILE_IDS = new Set(["claude-code", "codex-cli", "claude-code-live", "codex-cli-live"]);

function isApiKind(value: unknown): value is ApiKind {
	return typeof value === "string" && API_KINDS.includes(value as ApiKind);
}

function getOpenAIChatCompatibilityMode(compat: CompatSettings | undefined): OpenAIChatCompatibilityMode {
	return compat?.supportsDeveloperRole === false ? "compatible" : "standard";
}

export function getModelFullId(providerId: string, modelId: string): string {
	return `${providerId}/${modelId}`;
}

export function getProviderDisplayName(providerId: string, provider: StoredProvider): string {
	return trimOrFallback(provider.name, providerId.replace(/^custom-/, ""));
}


export function getApiKeyEnvVarName(apiKey: string): string | undefined {
	return getSingleConfigValueEnvVarName(apiKey);
}

export function getAuthStatusText(apiKey: string | undefined): string {
	if (!apiKey) return "no apiKey";
	if (isCommandConfigValue(apiKey)) return "command apiKey";
	const envVarNames = getConfigValueEnvVarNames(apiKey);
	if (envVarNames.length === 0) return "literal apiKey";
	const missingNames = envVarNames.filter((name) => !process.env[name]);
	if (missingNames.length > 0) return `env missing: ${missingNames.join(", ")}`;
	const singleEnvVarName = getApiKeyEnvVarName(apiKey);
	return singleEnvVarName ? `env ${singleEnvVarName}` : `env template: ${envVarNames.join(", ")}`;
}


// ========== draft 工厂 ==========

export function createProviderDraft(api: ApiKind = "openai-responses"): ProviderDraft {
	const preset = findPresetForApi(api);
	return {
		providerId: "",
		providerName: preset.defaultProviderName,
		api,
		openAIChatCompatibilityMode: "standard",
		baseUrl: preset.baseUrl,
		apiKey: preset.apiKey,
		authHeader: preset.authHeader,
		clientHeaderProfile: "recommended",
		customClientHeaders: {},
		httpProxyEnabled: false,
		httpProxyUrl: DEFAULT_PROVIDER_HTTP_PROXY_URL,
		openAIResponsesStreamCompletionMode: "standard",
		selectedIndex: 0,
	};
}

export function createProviderDraftFromStored(providerId: string, stored: StoredProvider): ProviderDraft {
	const api = isApiKind(stored.api) ? stored.api : "openai-completions";
	const preset = findPresetForApi(api);
	return {
		providerId,
		providerName: stored.name ?? (providerId.replace(/^custom-/, "") || preset.defaultProviderName),
		api,
		openAIChatCompatibilityMode: getOpenAIChatCompatibilityMode(stored.compat),
		baseUrl: stored.managed ? stored.baseUrl : fromNativeBaseUrl(api, stored.baseUrl),
		apiKey: stored.apiKey ?? "",
		authHeader: stored.authHeader ?? preset.authHeader,
		clientHeaderProfile: stored.clientHeaderProfile ?? "recommended",
		requestHeaderProfileId: stored.requestHeaderProfileId,
		customClientHeaders: cloneStringRecord(stored.customClientHeaders),
		httpProxyEnabled: stored.httpProxyEnabled ?? false,
		httpProxyUrl: stored.httpProxyUrl?.trim() || DEFAULT_PROVIDER_HTTP_PROXY_URL,
		openAIResponsesStreamCompletionMode: stored.openAIResponsesStreamCompletionMode ?? "standard",
		selectedIndex: 0,
	};
}

function createModelDraftFromProvider(providerDraft: ProviderDraft): ModelDraft {
	const preset = findPresetForApi(providerDraft.api);
	return {
		providerId: providerDraft.providerId,
		providerName: providerDraft.providerName,
		api: providerDraft.api,
		baseUrl: providerDraft.baseUrl,
		apiKey: providerDraft.apiKey,
		authHeader: providerDraft.authHeader,
		clientHeaderProfile: providerDraft.clientHeaderProfile,
		requestHeaderProfileId: providerDraft.requestHeaderProfileId,
		customClientHeaders: cloneStringRecord(providerDraft.customClientHeaders),
		httpProxyEnabled: providerDraft.httpProxyEnabled,
		httpProxyUrl: providerDraft.httpProxyUrl,

		modelId: "",
		modelName: "",
		// 新建模型默认开启视觉输入；不支持图片的模型可在编辑器里关闭。
		inputKinds: ["text", "image"],
		reasoningMode: preset.defaultReasoning ? "enabled" : "disabled",
		anthropicThinkingProtocol: providerDraft.api === "anthropic-messages" ? "adaptive" : undefined,
		contextWindow: preset.contextWindow,
		maxTokens: preset.maxTokens,
		openAIServiceTier: undefined,
		preferWebsockets: providerDraft.api === "openai-responses" ? true : undefined,
		claudeCode1mContext: false,
		selectedIndex: 0,
	};
}

export function createModelDraftForStoredProvider(providerId: string, stored: StoredProvider): ModelDraft {
	return createModelDraftFromProvider(createProviderDraftFromStored(providerId, stored));
}

export function createModelDraftFromStoredModel(
	providerId: string,
	stored: StoredProvider,
	model: StoredModel,
): ModelDraft {
	const providerApi = isApiKind(stored.api) ? stored.api : "openai-completions";
	const effectiveApi = isApiKind(model.api) ? model.api : providerApi;
	const preset = findPresetForApi(effectiveApi);
	const reasoning = model.reasoning ?? preset.defaultReasoning;
	const modelAdaptiveOverride = model.compat?.forceAdaptiveThinking;
	const storedThinkingProtocol = modelAdaptiveOverride === true
		|| (modelAdaptiveOverride === undefined && stored.compat?.forceAdaptiveThinking === true)
		? "adaptive"
		: "legacy";
	// 只接受一种协议的模型以能力表为准：旧配置没写 compat 时也必须展示真实生效的协议。
	const thinkingProtocol = resolveAnthropicThinkingProtocol(model.id) ?? storedThinkingProtocol;
	const model1mOverride = model.compat?.claudeCode1mContext;
	const uses1mContext = model1mOverride === true
		|| (model1mOverride === undefined && stored.compat?.claudeCode1mContext === true);
	return {
		providerId,
		providerName: stored.name ?? (providerId.replace(/^custom-/, "") || preset.defaultProviderName),
		api: effectiveApi,
		baseUrl: stored.managed
			? model.baseUrl ?? stored.baseUrl
			: fromNativeBaseUrl(effectiveApi, model.baseUrl ?? stored.baseUrl),
		apiKey: stored.apiKey ?? "",
		authHeader: stored.authHeader ?? preset.authHeader,
		clientHeaderProfile: stored.clientHeaderProfile ?? "recommended",
		requestHeaderProfileId: stored.requestHeaderProfileId,
		customClientHeaders: cloneStringRecord(stored.customClientHeaders),
		httpProxyEnabled: stored.httpProxyEnabled ?? false,
		httpProxyUrl: stored.httpProxyUrl?.trim() || DEFAULT_PROVIDER_HTTP_PROXY_URL,

		modelId: model.id,
		modelName: model.name ?? "",
		inputKinds: [...(model.input ?? preset.inputKinds)],
		reasoningMode: reasoning ? "enabled" : "disabled",
		anthropicThinkingProtocol: effectiveApi === "anthropic-messages" ? thinkingProtocol : undefined,
		contextWindow: model.contextWindow ?? preset.contextWindow,
		maxTokens: model.maxTokens ?? preset.maxTokens,
		openAIServiceTier: effectiveApi === "openai-responses" ? model.openAIServiceTier : undefined,
		preferWebsockets: effectiveApi === "openai-responses" ? model.preferWebsockets !== false : undefined,
		claudeCode1mContext: effectiveApi === "anthropic-messages" ? uses1mContext : undefined,
		selectedIndex: 0,
	};
}

// ========== validate ==========

function validateUrl(url: string, label: string, errors: string[]): void {
	try {
		validateRequestBaseUrl(url);
	} catch (error) {
		errors.push(error instanceof TypeError ? t("{label} 不是有效 URL", { label }) : (error as Error).message);
	}
}

function validateHttpProxyUrl(url: string, errors: string[]): void {
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") errors.push(t("代理地址目前只支持 http:// 或 https:// 代理"));
		if (!parsed.hostname) errors.push(t("代理地址必须包含主机名"));
	} catch {
		errors.push(t("代理地址不是有效 URL"));
	}
}

export function validateProviderDraft(
	draft: ProviderDraft,
	document: StateDocument,
	builtInProviderIds: ReadonlySet<string>,
	oldProviderId?: string,
): string[] {
	const errors: string[] = [];
	const id = draft.providerId.trim();

	if (!id) errors.push(t("接入 ID 不能为空"));
	else if (!ID_PATTERN.test(id)) errors.push(t("接入 ID 只能包含字母、数字、点、下划线和连字符"));
	else if (id.length > MAX_PROVIDER_ID_LENGTH) errors.push(t("接入 ID 最多 {count} 个字符", { count: MAX_PROVIDER_ID_LENGTH }));

	if (id && oldProviderId !== id && document.providers[id]) {
		errors.push(t("接入 ID 已存在：{id}", { id }));
	}
	if (id && builtInProviderIds.has(id)) {
		errors.push(t("接入 ID 与 pi 内置接入冲突：{id}（请改用其它 ID）", { id }));
	}

	if (!draft.baseUrl.trim()) errors.push(t("Base URL 不能为空"));
	else validateUrl(draft.baseUrl.trim(), "Base URL", errors);


	if (draft.clientHeaderProfile === "custom") {
		const profileId = draft.requestHeaderProfileId?.trim();
		if (!profileId && !hasStringRecordEntries(draft.customClientHeaders)) errors.push(t("请选择一个自定义请求头"));
		else if (profileId && !document.requestHeaderProfiles[profileId]) errors.push(t("自定义请求头不存在：{profileId}", { profileId }));
	}

	if (draft.httpProxyEnabled) {
		const proxyUrl = draft.httpProxyUrl.trim() || DEFAULT_PROVIDER_HTTP_PROXY_URL;
		validateHttpProxyUrl(proxyUrl, errors);
	}

	return errors;
}

export function validateModelDraft(
	draft: ModelDraft,
	document: StateDocument,
	replacedModelId?: string,
): string[] {
	const errors: string[] = [];
	if (!draft.providerId.trim()) errors.push(t("接入 ID 不能为空"));
	if (!draft.modelId.trim()) errors.push(t("模型 ID 不能为空"));

	const provider = document.providers[draft.providerId];
	if (!provider) errors.push(t("接入配置不存在：{providerId}", { providerId: draft.providerId }));

	if (!draft.baseUrl.trim()) errors.push(t("Base URL 不能为空"));
	else validateUrl(draft.baseUrl.trim(), "Base URL", errors);


	if (!Number.isInteger(draft.contextWindow) || draft.contextWindow <= 0)
		errors.push(t("上下文窗口必须是正整数"));
	if (!Number.isInteger(draft.maxTokens) || draft.maxTokens <= 0)
		errors.push(t("最大输出必须是正整数"));

	const duplicate = (provider?.models ?? []).find((m) => m.id === draft.modelId.trim());
	if (duplicate && duplicate.id !== replacedModelId)
		errors.push(t("模型已存在：{modelId}", { modelId: draft.modelId.trim() }));

	return errors;
}

export function getProviderChangeWarnings(
	current: StoredProvider | undefined,
	draft: ProviderDraft,
): string[] {
	if (!current) return [];
	const affected = current.models?.length ?? 0;
	if (affected === 0) return [];
	const changes: string[] = [];
	if ((current.baseUrl ?? "") !== draft.baseUrl.trim()) changes.push("Base URL");
	if ((current.apiKey ?? "") !== draft.apiKey.trim()) changes.push("API key");
	if ((current.api ?? "") !== draft.api) changes.push(t("API 协议"));
	if ((current.authHeader ?? false) !== draft.authHeader) changes.push(t("认证头"));
	if (draft.api === "openai-completions"
		&& getOpenAIChatCompatibilityMode(current.compat) !== (draft.openAIChatCompatibilityMode ?? "standard")) {
		changes.push(t("协议兼容"));
	}
	if (draft.api === "openai-responses"
		&& (current.openAIResponsesStreamCompletionMode ?? "standard") !== (draft.openAIResponsesStreamCompletionMode ?? "standard")) {
		changes.push(t("流结束兼容"));
	}
	if ((current.clientHeaderProfile ?? "recommended") !== draft.clientHeaderProfile
		|| (current.requestHeaderProfileId ?? "") !== (draft.requestHeaderProfileId ?? ""))
		changes.push(t("请求头"));
	if ((current.httpProxyEnabled ?? false) !== draft.httpProxyEnabled
		|| (current.httpProxyUrl?.trim() || DEFAULT_PROVIDER_HTTP_PROXY_URL) !== (draft.httpProxyUrl.trim() || DEFAULT_PROVIDER_HTTP_PROXY_URL)) {
		changes.push(t("本机代理"));
	}
	if (changes.length === 0) return [];
	return [t("将修改接入级配置：{changes}，会影响该接入下 {count} 个模型。", { changes: joinLocalizedList(changes), count: affected })];
}

// ========== build：draft → stored ==========

function stripLegacyModelHeaderProfile(model: StoredModel): StoredModel {
	const {
		clientHeaderProfile: _clientHeaderProfile,
		requestHeaderProfileId: _requestHeaderProfileId,
		customClientHeaders: _customClientHeaders,
		...rest
	} = model;
	return rest;
}

function keepModelFieldsSupportedByApi(model: StoredModel, providerApi: ApiKind, providerApiChanged: boolean): StoredModel {
	const normalized = stripLegacyModelHeaderProfile(model);
	const effectiveApi = isApiKind(normalized.api) ? normalized.api : providerApi;
	const next = effectiveApi === "openai-responses"
		? normalized
		: (() => {
			const { openAIServiceTier: _openAIServiceTier, preferWebsockets: _preferWebsockets, ...rest } = normalized;
			return rest;
		})();
	const thinkingLevelMap = normalizeThinkingLevelMap(
		effectiveApi,
		next.reasoning,
		providerApiChanged && !normalized.api ? undefined : next.thinkingLevelMap,
		next.id,
	);
	if (thinkingLevelMap) next.thinkingLevelMap = thinkingLevelMap;
	else delete next.thinkingLevelMap;
	return next;
}

function buildProviderFromDraft(
	current: StoredProvider | undefined,
	draft: ProviderDraft,
): StoredProvider {
	const apiChanged = Boolean(current && current.api !== draft.api);
	const next: StoredProvider = {
		...(current ?? { models: [] }),
		name: trimOrFallback(draft.providerName, draft.providerId.trim()),
		api: draft.api,
		baseUrl: draft.baseUrl.trim(),
		managed: true,
		authHeader: draft.authHeader,
		clientHeaderProfile: draft.clientHeaderProfile,
		models: (current?.models ?? []).map((model) => {
			const nextModel = keepModelFieldsSupportedByApi(model, draft.api, apiChanged);
			if (current && !current.managed && (model.baseUrl
				|| (!apiChanged && draft.baseUrl === fromNativeBaseUrl(current.api, current.baseUrl)))) {
				const api = model.api ?? current.api;
				const baseUrl = fromNativeBaseUrl(api, model.baseUrl ?? current.baseUrl);
				if (baseUrl !== draft.baseUrl) nextModel.baseUrl = baseUrl;
				else delete nextModel.baseUrl;
			}
			return nextModel;
		}),
	};
	const apiKey = draft.apiKey.trim();
	if (apiKey) next.apiKey = apiKey;
	else delete next.apiKey;
	const httpProxyUrl = draft.httpProxyUrl.trim() || DEFAULT_PROVIDER_HTTP_PROXY_URL;
	if (draft.httpProxyEnabled) next.httpProxyEnabled = true;
	else delete next.httpProxyEnabled;
	if (draft.httpProxyEnabled || httpProxyUrl !== DEFAULT_PROVIDER_HTTP_PROXY_URL) next.httpProxyUrl = httpProxyUrl;
	else delete next.httpProxyUrl;
	if (draft.api === "openai-responses" && draft.openAIResponsesStreamCompletionMode === "terminal-event") {
		next.openAIResponsesStreamCompletionMode = "terminal-event";
	} else {
		delete next.openAIResponsesStreamCompletionMode;
	}
	if (draft.clientHeaderProfile === "custom" && draft.requestHeaderProfileId?.trim()) {
		next.requestHeaderProfileId = draft.requestHeaderProfileId.trim();
	} else {
		delete next.requestHeaderProfileId;
	}
	if (draft.clientHeaderProfile === "custom" && hasStringRecordEntries(draft.customClientHeaders)) {
		next.customClientHeaders = cloneStringRecord(draft.customClientHeaders);
	} else {
		delete next.customClientHeaders;
	}
	if (draft.api === "openai-completions" && draft.openAIChatCompatibilityMode !== undefined) {
		const compat: CompatSettings = cloneJson(next.compat) ?? {};
		if (draft.openAIChatCompatibilityMode === "standard") delete compat.supportsDeveloperRole;
		else compat.supportsDeveloperRole = false;
		if (Object.keys(compat).length > 0) next.compat = compat;
		else delete next.compat;
	}
	return next;
}

export function buildModelFromDraft(
	existing: StoredModel | undefined,
	draft: ModelDraft,
	providerCompat: CompatSettings | undefined = undefined,
): StoredModel {
	const modelId = draft.modelId.trim();
	const reasoning = draft.reasoningMode === "enabled";
	const compat: CompatSettings = cloneJson(existing?.compat) ?? {};
	const effectiveApi = isApiKind(existing?.api) ? existing.api : draft.api;
	const storedThinkingLevelMap = cloneJson(existing?.thinkingLevelMap);
	const thinkingLevelMap = normalizeThinkingLevelMap(effectiveApi, reasoning, storedThinkingLevelMap, modelId);

	const next: StoredModel = {
		id: modelId,
		reasoning,
		input: [...draft.inputKinds],
		contextWindow: draft.contextWindow,
		maxTokens: draft.maxTokens,
		cost: cloneJson(existing?.cost) ?? { ...ZERO_COST },
	};
	if (existing?.api) next.api = existing.api;
	if (existing?.baseUrl) next.baseUrl = existing.baseUrl;
	if (hasStringRecordEntries(existing?.headers)) next.headers = cloneStringRecord(existing?.headers);

	const name = draft.modelName.trim();
	if (name) next.name = name;

	if (thinkingLevelMap) next.thinkingLevelMap = thinkingLevelMap;

	if (effectiveApi === "openai-responses") {
		if (draft.openAIServiceTier) next.openAIServiceTier = draft.openAIServiceTier;
		next.preferWebsockets = draft.preferWebsockets !== false;
	}

	if (effectiveApi === "anthropic-messages" && draft.anthropicThinkingProtocol) {
		const existingOverride = existing?.compat?.forceAdaptiveThinking;
		const providerForcesAdaptiveThinking = providerCompat?.forceAdaptiveThinking === true;
		// [喵喵喵]: 只接受一种协议的模型不接受用户手选另一种；这里直接落能力表结论，
		// 避免保存出一个必然 400 的 compat。
		const thinkingProtocol = resolveAnthropicThinkingProtocol(modelId) ?? draft.anthropicThinkingProtocol;
		if (thinkingProtocol === "adaptive") {
			if (existingOverride === true || !providerForcesAdaptiveThinking) compat.forceAdaptiveThinking = true;
			else delete compat.forceAdaptiveThinking;
		} else if (existingOverride === false || providerForcesAdaptiveThinking) {
			compat.forceAdaptiveThinking = false;
		} else {
			delete compat.forceAdaptiveThinking;
		}
	}
	if (effectiveApi === "anthropic-messages") {
		const existing1mOverride = existing?.compat?.claudeCode1mContext;
		const providerForces1m = providerCompat?.claudeCode1mContext === true;
		if (draft.claudeCode1mContext === true) {
			if (existing1mOverride === true || !providerForces1m) compat.claudeCode1mContext = true;
			else delete compat.claudeCode1mContext;
		} else if (draft.claudeCode1mContext === false) {
			if (existing1mOverride === false || providerForces1m) compat.claudeCode1mContext = false;
			else delete compat.claudeCode1mContext;
		} else {
			delete compat.claudeCode1mContext;
		}
	}

	if (Object.keys(compat).length > 0) next.compat = compat;

	return next;
}

// ========== 请求头 ==========

export function createRequestHeaderProfileDraft(): RequestHeaderProfileDraft {
	return {
		profileId: "custom-headers",
		profileName: t("自定义请求头"),
		headers: {},
		selectedIndex: 0,
	};
}

export function createRequestHeaderProfileDraftFromStored(
	profileId: string,
	profile: StoredRequestHeaderProfile,
): RequestHeaderProfileDraft {
	return {
		profileId,
		profileName: profile.name,
		headers: cloneStringRecord(profile.headers),
		selectedIndex: 0,
	};
}


export function countModelsUsingRequestHeaderProfile(document: StateDocument, profileId: string): number {
	let count = 0;
	for (const provider of Object.values(document.providers)) {
		if (provider.clientHeaderProfile === "custom" && provider.requestHeaderProfileId === profileId) {
			count += provider.models.length;
		}
	}
	return count;
}

export function validateRequestHeaderProfileDraft(
	draft: RequestHeaderProfileDraft,
	document: StateDocument,
	oldProfileId?: string,
): string[] {
	const errors: string[] = [];
	const profileId = draft.profileId.trim();
	if (!profileId) errors.push(t("请求头 ID 不能为空"));
	else if (!ID_PATTERN.test(profileId)) errors.push(t("请求头 ID 只能包含字母、数字、点、下划线和连字符"));
	else if (RESERVED_REQUEST_HEADER_PROFILE_IDS.has(profileId)) errors.push(t("请求头 ID 是插件内置保留名：{profileId}", { profileId }));
	if (profileId && oldProfileId !== profileId && document.requestHeaderProfiles[profileId]) {
		errors.push(t("请求头 ID 已存在：{profileId}", { profileId }));
	}
	if (!draft.profileName.trim()) errors.push(t("请求头名称不能为空"));
	if (!hasStringRecordEntries(draft.headers)) errors.push(t("请求头至少需要 1 项"));
	const sensitiveHeaders = Object.keys(draft.headers).filter(isSensitiveHeaderName);
	if (sensitiveHeaders.length > 0) {
		errors.push(t("请求头包含会明文落盘的敏感字段：{headers}（请改用 provider API key / 环境变量 / !command）", { headers: joinLocalizedList(sensitiveHeaders) }));
	}
	return errors;
}

export function upsertRequestHeaderProfileInDocument(
	document: StateDocument,
	oldProfileId: string | undefined,
	draft: RequestHeaderProfileDraft,
): StateDocument {
	const next: StateDocument = cloneJson(document);
	const profileId = draft.profileId.trim();
	if (oldProfileId && oldProfileId !== profileId) {
		delete next.requestHeaderProfiles[oldProfileId];
		for (const provider of Object.values(next.providers)) {
			if (!provider.managed) continue;
			if (provider.requestHeaderProfileId === oldProfileId) provider.requestHeaderProfileId = profileId;
			for (const model of provider.models ?? []) {
				if (model.requestHeaderProfileId === oldProfileId) model.requestHeaderProfileId = profileId;
			}
		}
	}
	next.requestHeaderProfiles[profileId] = {
		name: draft.profileName.trim(),
		headers: cloneStringRecord(draft.headers),
	};
	return next;
}
// [喵喵喵]: models.json 里冻结的 model.headers 会整体覆盖注册时生成的请求头；插件升级后
// 内置 Codex 指纹变化时，必须在启动期把旧 headers 回写到 models.json，否则要手动重新保存。
export interface ClientHeaderConvergenceTarget {
	providerId: string;
	modelIds: string[];
}

function readHeaderRecord(value: unknown): Record<string, unknown> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	return Object.keys(record).length > 0 ? record : undefined;
}

function headerRecordsEqual(
	a: Record<string, unknown> | undefined,
	b: Record<string, unknown> | undefined,
): boolean {
	const left = Object.entries(a ?? {});
	const right = Object.entries(b ?? {});
	if (left.length !== right.length) return false;
	const map = new Map(right.map(([key, value]) => [key.toLowerCase(), value]));
	return left.every(([key, value]) => {
		const other = map.get(key.toLowerCase());
		if (typeof value === "object" && value !== null) return stringifyJson(value) === stringifyJson(other);
		return String(other ?? "") === String(value);
	});
}

export function findProvidersNeedingClientHeaderConvergence(
	document: StateDocument,
	source: { providers?: Record<string, { models?: ReadonlyArray<{ id?: unknown; headers?: unknown }> } | undefined> },
	expectedFor: (provider: StoredProvider, model: StoredModel) => { headers?: Record<string, string> } | undefined,
): ClientHeaderConvergenceTarget[] {
	const targets: ClientHeaderConvergenceTarget[] = [];
	for (const [providerId, provider] of Object.entries(document.providers)) {
		if (!provider.managed) continue;
		const sourceModels = new Map(
			(source.providers?.[providerId]?.models ?? [])
				.filter((model): model is { id: string; headers?: unknown } => typeof model.id === "string")
				.map((model) => [model.id, model]),
		);
		const modelIds = provider.models
			.filter((model) => {
				const expected = expectedFor(provider, model);
				if (!expected) return false;
				const sourceModel = sourceModels.get(model.id);
				return !headerRecordsEqual(expected.headers, readHeaderRecord(sourceModel?.headers));
			})
			.map((model) => model.id);
		if (modelIds.length > 0) targets.push({ providerId, modelIds });
	}
	return targets;
}

// [喵喵喵]: 早期版本只在注册时补全 baseUrl，models.json 里留下的是半成品（如 openai 缺 /v1）。
// 插件未加载时 pi 会回落到 models.json 直接请求，因此需要把存量值一次性归一化。
// 只处理受管理接入；原生接入的 baseUrl 不是本插件写的，不能代为改写。
export function findProvidersNeedingBaseUrlNormalization(document: StateDocument): string[] {
	return Object.entries(document.providers)
		.filter(([, provider]) => provider.managed && provider.baseUrl)
		.filter(([, provider]) => resolveRuntimeBaseUrl(provider.api, provider.baseUrl) !== provider.baseUrl)
		.map(([providerId]) => providerId);
}

export function normalizeProviderBaseUrlsInDocument(
	document: StateDocument,
	providerIds: readonly string[],
): StateDocument {
	const next: StateDocument = cloneJson(document);
	for (const providerId of providerIds) {
		const provider = next.providers[providerId];
		if (!provider?.managed || !provider.baseUrl) continue;
		provider.baseUrl = resolveRuntimeBaseUrl(provider.api, provider.baseUrl);
	}
	return next;
}

// [喵喵喵]: 旧配置把 Claude 4.7+ 留在了 legacy thinking（thinking.type=enabled），上游直接 400。
// state 视图已经按能力表归一化，所以迁移必须比对 models.json 里的原始值，否则永远检测不到差异。
// 启动时补齐 forceAdaptiveThinking，并给不能关闭思考的模型写上 off=null。
export interface AnthropicThinkingSourceEntry {
	compat?: CompatSettings;
	models?: ReadonlyArray<{ id?: string; compat?: CompatSettings; thinkingLevelMap?: ThinkingLevelMap }>;
}

export function findAnthropicThinkingNormalizationTargets(
	document: StateDocument,
	source: { providers?: Record<string, AnthropicThinkingSourceEntry | undefined> },
): Array<{ providerId: string; modelIds: string[] }> {
	const targets: Array<{ providerId: string; modelIds: string[] }> = [];
	for (const [providerId, provider] of Object.entries(document.providers)) {
		if (!provider.managed) continue;
		const sourceProvider = source.providers?.[providerId];
		if (!sourceProvider) continue;
		const sourceModels = new Map(
			(sourceProvider.models ?? [])
				.filter((model): model is { id: string } => typeof model.id === "string")
				.map((model) => [model.id, model]),
		);
		const modelIds = provider.models
			.filter((model) => needsAnthropicThinkingNormalization(provider, model, sourceProvider, sourceModels.get(model.id)))
			.map((model) => model.id);
		if (modelIds.length > 0) targets.push({ providerId, modelIds });
	}
	return targets;
}

function needsAnthropicThinkingNormalization(
	provider: StoredProvider,
	model: StoredModel,
	sourceProvider: AnthropicThinkingSourceEntry,
	sourceModel: { compat?: CompatSettings; thinkingLevelMap?: ThinkingLevelMap } | undefined,
): boolean {
	if (!sourceModel) return false;
	const api = isApiKind(model.api) ? model.api : provider.api;
	if (api !== "anthropic-messages" || !model.reasoning) return false;
	const storedAdaptive = sourceModel.compat?.forceAdaptiveThinking ?? sourceProvider.compat?.forceAdaptiveThinking;
	const required = resolveAnthropicThinkingProtocol(model.id);
	if (required === "adaptive" && storedAdaptive !== true) return true;
	if (required === "legacy" && storedAdaptive === true) return true;
	// 不能关闭思考的模型需要 off=null，Pi 才会省略 thinking.type=disabled。
	return isAnthropicThinkingDisabledRejected(model.id) && sourceModel.thinkingLevelMap?.off !== null;
}

export function normalizeAnthropicThinkingInDocument(
	document: StateDocument,
	providerIds: readonly string[],
): StateDocument {
	const next: StateDocument = cloneJson(document);
	for (const providerId of providerIds) {
		const provider = next.providers[providerId];
		if (!provider?.managed) continue;
		for (const model of provider.models) {
			const api = isApiKind(model.api) ? model.api : provider.api;
			const compat = applyAnthropicThinkingCompat(api, model.reasoning, model.id, model.compat, provider.compat);
			if (compat) model.compat = compat;
			const thinkingLevelMap = normalizeThinkingLevelMap(api, model.reasoning, model.thinkingLevelMap, model.id);
			if (thinkingLevelMap) model.thinkingLevelMap = thinkingLevelMap;
			else delete model.thinkingLevelMap;
		}
	}
	return next;
}

export function deleteRequestHeaderProfileFromDocument(document: StateDocument, profileId: string): StateDocument {
	const next: StateDocument = cloneJson(document);
	delete next.requestHeaderProfiles[profileId];
	for (const provider of Object.values(next.providers)) {
		if (!provider.managed) continue;
		if (provider.requestHeaderProfileId === profileId) {
			provider.clientHeaderProfile = "recommended";
			delete provider.requestHeaderProfileId;
		}
		for (const model of provider.models ?? []) {
			if (model.requestHeaderProfileId !== profileId) continue;
			model.clientHeaderProfile = "recommended";
			delete model.requestHeaderProfileId;
		}
	}
	return next;
}

// ========== upsert / delete on document ==========

function upsertModel(models: StoredModel[], next: StoredModel, replacedId: string | undefined): StoredModel[] {
	const retained = models.filter((m) => m.id !== next.id && m.id !== replacedId);
	return [...retained, next];
}

export function upsertProviderInDocument(
	document: StateDocument,
	oldProviderId: string | undefined,
	draft: ProviderDraft,
): StateDocument {
	const next: StateDocument = cloneJson(document);
	const sourceProvider = oldProviderId
		? next.providers[oldProviderId]
		: next.providers[draft.providerId];
	const nextProvider = buildProviderFromDraft(sourceProvider, draft);
	if (oldProviderId && oldProviderId !== draft.providerId) {
		delete next.providers[oldProviderId];
		next.managedProviderIds = next.managedProviderIds.filter((providerId) => providerId !== oldProviderId);
	}
	next.providers[draft.providerId] = nextProvider;
	if (nextProvider.managed && !next.managedProviderIds.includes(draft.providerId)) {
		next.managedProviderIds.push(draft.providerId);
	}
	return next;
}

export function upsertModelInDocument(
	document: StateDocument,
	draft: ModelDraft,
	options: { replacedModelId?: string } = {},
): StateDocument {
	const next: StateDocument = cloneJson(document);
	const provider = next.providers[draft.providerId];
	if (!provider) throw new Error(t("upsertModel：接入不存在：{providerId}", { providerId: draft.providerId }));
	const existing = (provider.models ?? []).find(
		(m) => m.id === options.replacedModelId || m.id === draft.modelId.trim(),
	);
	const newModel = buildModelFromDraft(existing, draft, provider.compat);
	provider.models = upsertModel(provider.models ?? [], newModel, options.replacedModelId);
	return next;
}

export function deleteModelFromDocument(
	document: StateDocument,
	providerId: string,
	modelId: string,
): StateDocument {
	const next: StateDocument = cloneJson(document);
	const provider = next.providers[providerId];
	if (!provider) return next;
	provider.models = (provider.models ?? []).filter((m) => m.id !== modelId);
	return next;
}

export function deleteProviderFromDocument(
	document: StateDocument,
	providerId: string,
): StateDocument {
	const next: StateDocument = cloneJson(document);
	delete next.providers[providerId];
	next.managedProviderIds = next.managedProviderIds.filter((id) => id !== providerId);
	return next;
}
