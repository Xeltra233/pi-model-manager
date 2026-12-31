// 由私有 request-capture-service 根据真实客户端请求生成；公开插件仅消费这些脱敏后的内置值。
//
// [喵喵喵]: Codex 身份不再写死抓包结果，按 openai/codex rust-v0.177.4 的推导规则在本机重建，
// 生成逻辑见 ./codex-client-identity.ts（User-Agent、终端 token、架构与系统版本）。

import {
	buildCodexUserAgent,
	CODEX_CLIENT_ORIGINATOR,
} from "./codex-client-identity.ts";

// OpenCode v2.6.6: packages/core/src/app.ts, packages/cli/src/server-process.ts。
export const OPENCODE_CLIENT_HEADERS: Record<string, string> = {
	"user-agent": "opencode/latest/2.6.6/cli",
	"x-opencode-client": "cli",
};

export const CLAUDE_CODE_CLIENT_HEADERS: Record<string, string> = {
	"anthropic-beta": "claude-code-20250219,context-1m-2025-08-07,interleaved-thinking-2025-05-14,thinking-token-count-2026-05-13,context-management-2025-06-27,prompt-caching-scope-2026-01-05,mid-conversation-system-2026-04-07,per-turn-control-2026-07-01,mid-conversation-tool-changes-2026-07-01,effort-2025-11-24",
	"anthropic-dangerous-direct-browser-access": "true",
	"anthropic-version": "2023-06-01",
	"user-agent": "claude-cli/2.1.278 (external, sdk-cli)",
	"x-app": "cli",
	"x-stainless-arch": "x64",
	"x-stainless-lang": "js",
	"x-stainless-os": "Windows",
	"x-stainless-package-version": "0.112.1",
	"x-stainless-retry-count": "0",
	"x-stainless-runtime": "node",
	"x-stainless-runtime-version": "v26.3.0",
	"x-stainless-timeout": "300",
};

export const CODEX_CLI_CLIENT_HEADERS: Record<string, string> = {
	"originator": CODEX_CLIENT_ORIGINATOR,
	"user-agent": buildCodexUserAgent(),
	// 会话和轮次字段仅在 Responses 发送时添加。
	"x-codex-exclude": "tools,usage.attribution",
	"x-codex-exclude-stream-fields": "delta.sequence_number,reasoning.added.encrypted_content",
	"x-codex-beta-features": "remote_compaction_v2",
};
