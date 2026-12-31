// 静态客户端请求头。OpenCode 会话字段仅在发送时合并。
// ClaudeCode profile 的 body metadata 信号由 ../claude-code-compat.ts 在请求发送前补齐。
//
// [喵喵喵]: 内置值由私有抓包工具生成，公开插件不携带捕获能力 (2026-07-26)

import { cloneStringRecord, hasStringRecordEntries } from "../common.ts";
import { t } from "../i18n.ts";
import type { ApiKind, BuiltInClientHeaderProfileId, ClientHeaderProfileId, CompatSettings, StoredClientHeaderCapture } from "../types.ts";
import { CLAUDE_CODE_CLIENT_HEADERS, CODEX_CLI_CLIENT_HEADERS, OPENCODE_CLIENT_HEADERS } from "./builtin-client-headers.ts";
import { isCodexDynamicHeader } from "./codex-client-identity.ts";

const ANTHROPIC_INTERLEAVED_THINKING_BETA = "interleaved-thinking-2025-05-14";
const ANTHROPIC_CONTEXT_1M_BETA = "context-1m-2025-08-07";


export function getClientHeaderProfileLabel(profile: ClientHeaderProfileId): string {
	if (profile === "recommended") return t("自动推荐");
	if (profile === "disabled") return t("不添加");
	if (profile === "custom") return t("自定义请求头");
	if (profile === "opencode") return "OpenCode";
	return profile === "claude-code" ? "ClaudeCode" : "Codex";
}

function removeAnthropicBetaFeature(headers: Record<string, string>, feature: string): void {
	const betaHeaderKey = Object.keys(headers).find((name) => name.toLowerCase() === "anthropic-beta");
	if (!betaHeaderKey) return;
	const retained = headers[betaHeaderKey]!
		.split(",")
		.map((value) => value.trim())
		.filter((value) => value && value !== feature);
	if (retained.length > 0) headers[betaHeaderKey] = retained.join(",");
	else delete headers[betaHeaderKey];
}

function addAnthropicBetaFeature(headers: Record<string, string>, feature: string): void {
	const betaHeaderKey = Object.keys(headers).find((name) => name.toLowerCase() === "anthropic-beta") ?? "anthropic-beta";
	const current = headers[betaHeaderKey];
	if (!current) {
		headers[betaHeaderKey] = feature;
		return;
	}
	const list = current
		.split(",")
		.map((value) => value.trim())
		.filter(Boolean);
	if (!list.includes(feature)) {
		list.push(feature);
		headers[betaHeaderKey] = list.join(",");
	}
}

function cloneHeadersForCompat(
	headers: Record<string, string>,
	api: ApiKind,
	compat?: CompatSettings,
	contextWindow?: number,
): Record<string, string> {
	const cloned = cloneStringRecord(headers);
	if (api === "anthropic-messages") {
		if (compat?.forceAdaptiveThinking === true) {
			removeAnthropicBetaFeature(cloned, ANTHROPIC_INTERLEAVED_THINKING_BETA);
		}
		const wants1m = compat?.claudeCode1mContext === true;
		const is1mWindow = typeof contextWindow === "number" && contextWindow >= 1_000_000;
		if (wants1m && is1mWindow) {
			addAnthropicBetaFeature(cloned, ANTHROPIC_CONTEXT_1M_BETA);
		} else {
			removeAnthropicBetaFeature(cloned, ANTHROPIC_CONTEXT_1M_BETA);
		}
	}
	return cloned;
}


/** 按大小写不敏感的字段名合并请求头，后者覆盖前者。 */
export function mergeModelRequestHeaders(
	nativeHeaders: Record<string, string> | undefined,
	profileHeaders: Record<string, string> | undefined,
): Record<string, string> | undefined {
	const merged: Record<string, string> = {};
	for (const headers of [nativeHeaders, profileHeaders]) {
		for (const [name, value] of Object.entries(headers ?? {})) merged[name.toLowerCase()] = value;
	}
	return hasStringRecordEntries(merged) ? merged : undefined;
}

function readHeader(headers: Record<string, string>, name: string): string | undefined {
	for (const key in headers) if (key.toLowerCase() === name) return headers[key];
	return undefined;
}

function isStaleCodexManagedHeader(name: string, value: string): boolean {
	const key = name.toLowerCase();
	if (key === "originator") return /^(?:codex-tui|codex_cli_rs)$/i.test(value);
	if (key === "user-agent") return /^(?:codex-tui|codex_cli_rs)\//i.test(value);
	return key === "x-codex-beta-features" || key === "x-codex-exclude" || key === "x-codex-exclude-stream-fields";
}

/** 读取 models.json 时剥离当前 profile 管理的字段，避免把生成值误当作用户原生 headers。 */
export function stripManagedClientHeaders(
	storedHeaders: Record<string, string> | undefined,
	profileHeaders: Record<string, string> | undefined,
	profileContext?: { profile: ClientHeaderProfileId; api: ApiKind },
): Record<string, string> | undefined {
	const nativeHeaders = cloneStringRecord(storedHeaders);
	for (const [name, value] of Object.entries(profileHeaders ?? {})) {
		for (const [storedName, storedValue] of Object.entries(nativeHeaders)) {
			if (storedName.toLowerCase() === name.toLowerCase() && storedValue === value) delete nativeHeaders[storedName];
		}
	}
	if (profileContext?.profile === "opencode") {
		for (const [name, value] of Object.entries(nativeHeaders)) {
			if (name.toLowerCase() === "user-agent" && /^opencode\/latest\/\d+\.\d+\.\d+\/cli$/.test(value)) delete nativeHeaders[name];
		}
	}
	// 插件升级后内置 Codex 指纹会变化（如 UA 版本号）；旧版本写进 models.json 的值
	// 不能继续被当成“用户原生覆盖”，否则会永久压住新模板。只清理明确的 Codex 生成形态，
	// 用户自定义的其他同名请求头仍保留覆盖语义。
	if (profileContext && resolveClientHeaderProfile(profileContext.profile, profileContext.api) === "codex-cli") {
		// 只有成套的旧 Codex 标识才归插件管理；单独配置的网关会话头不是生成值。
		const session = readHeader(nativeHeaders, "session-id");
		const frozen = session && readHeader(nativeHeaders, "thread-id") === session
			&& readHeader(nativeHeaders, "x-codex-window-id") === `${session}:0`;
		for (const [storedName, storedValue] of Object.entries(nativeHeaders)) {
			if (isStaleCodexManagedHeader(storedName, storedValue) || (frozen && isCodexDynamicHeader(storedName))) delete nativeHeaders[storedName];
		}
	}
	return hasStringRecordEntries(nativeHeaders) ? nativeHeaders : undefined;
}

function getRecommendedClientHeaderProfile(api: ApiKind): ClientHeaderProfileId {
	if (api === "anthropic-messages") return "claude-code";
	if (api === "openai-completions" || api === "openai-responses") return "codex-cli";
	return "disabled";
}

export function resolveClientHeaderProfile(profile: ClientHeaderProfileId, api: ApiKind): ClientHeaderProfileId {
	return profile === "recommended" ? getRecommendedClientHeaderProfile(api) : profile;
}

export function getClientHeadersForProfile(
	profile: ClientHeaderProfileId,
	api: ApiKind,
	customHeaders: Record<string, string>,
	clientHeaderCaptures: Partial<Record<BuiltInClientHeaderProfileId, StoredClientHeaderCapture>> = {},
	compat?: CompatSettings,
	contextWindow?: number,
): Record<string, string> | undefined {
	const resolved = resolveClientHeaderProfile(profile, api);
	if (resolved === "disabled") return undefined;
	if (resolved === "opencode") {
		const headers = { ...OPENCODE_CLIENT_HEADERS };
		for (const [key, value] of Object.entries(clientHeaderCaptures.opencode?.headers ?? {})) {
			const name = key.toLowerCase();
			if (Object.hasOwn(headers, name) && value) headers[name] = value;
		}
		return headers;
	}
	if (resolved === "claude-code") {
		const headers = hasStringRecordEntries(clientHeaderCaptures[resolved]?.headers)
			? clientHeaderCaptures[resolved]!.headers
			: CLAUDE_CODE_CLIENT_HEADERS;
		return cloneHeadersForCompat(headers, api, compat, contextWindow);
	}
	if (resolved === "codex-cli") {
		const captured = clientHeaderCaptures[resolved]?.headers;
		if (!captured) return cloneStringRecord(CODEX_CLI_CLIENT_HEADERS);
		const staticHeaders = Object.fromEntries(Object.entries(captured).filter(([name]) => !isCodexDynamicHeader(name)));
		return mergeModelRequestHeaders(CODEX_CLI_CLIENT_HEADERS, staticHeaders);
	}
	return hasStringRecordEntries(customHeaders) ? cloneStringRecord(customHeaders) : undefined;
}
export function getClientHeaderProfileDisplay(profile: ClientHeaderProfileId, api: ApiKind): string {
	const resolved = resolveClientHeaderProfile(profile, api);
	if (profile === "recommended") {
		return `${getClientHeaderProfileLabel("recommended")} → ${getClientHeaderProfileLabel(resolved)}`;
	}
	return getClientHeaderProfileLabel(profile);
}
