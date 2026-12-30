// presets/codex-client-identity.ts
//
// 按 openai/codex `rust-v0.177.4` 的源码重建 Codex TUI 的客户端身份字符串与请求标识：
// - codex-rs/login/src/auth/default_client.rs `get_codex_user_agent()`
// - codex-rs/terminal-detection/src/lib.rs `user_agent_token()`
// - codex-rs/app-server/src/startup_config.rs（USER_AGENT_SUFFIX = "{client.name}; {client.version}"）
//
// [喵喵喵]: 这里只复刻「从本机环境推导」的规则，不复制任何真实客户端的抓包结果；
// 因此同一台机器上生成的 User-Agent 与官方 TUI 一致，换机器也会随之变化。

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { arch as osArch, release as osRelease, type as osType } from "node:os";

export const CODEX_CLIENT_ORIGINATOR = "codex-tui";
export const CODEX_CLIENT_VERSION = "0.177.4";

export interface CodexSessionIdentity {
	sessionId: string;
	threadId: string;
	windowId: string;
}

type EnvLike = Record<string, string | undefined>;

function nonEmpty(value: string | undefined): string | undefined {
	if (value === undefined || value.trim() === "") return undefined;
	return value;
}

function has(env: EnvLike, name: string): boolean {
	return env[name] !== undefined;
}

/** 与 codex 的 sanitize_header_value 一致：只保留 User-Agent 允许的 ASCII 字符。 */
function sanitizeHeaderValue(value: string): string {
	return value.replace(/[^A-Za-z0-9._/-]/g, "_");
}

function formatTerminalVersion(name: string, version: string | undefined): string {
	return version === undefined || version === "" ? name : `${name}/${version}`;
}

function isTmuxTermProgram(value: string): boolean {
	return value.trim().toLowerCase() === "tmux";
}

/**
 * 复刻 `detect_terminal_identity_from_env` 的探测顺序，返回 User-Agent 中的终端 token。
 * 未识别到任何终端标识时与官方实现一致地返回 `unknown`。
 */
export function getCodexTerminalToken(env: EnvLike = process.env): string {
	const termProgram = nonEmpty(env.TERM_PROGRAM);
	if (termProgram !== undefined && !isTmuxTermProgram(termProgram)) {
		const version = nonEmpty(env.TERM_PROGRAM_VERSION);
		return sanitizeHeaderValue(formatTerminalVersion(termProgram, version));
	}
	if (has(env, "GHOSTTY_RESOURCES_DIR")) return "Ghostty";
	if (has(env, "WEZTERM_VERSION")) {
		return sanitizeHeaderValue(formatTerminalVersion("WezTerm", nonEmpty(env.WEZTERM_VERSION)));
	}
	if (has(env, "ITERM_SESSION_ID") || has(env, "ITERM_PROFILE") || has(env, "ITERM_PROFILE_NAME")) return "iTerm.app";
	const term = env.TERM;
	if (has(env, "KITTY_WINDOW_ID") || term?.includes("kitty") === true) return "kitty";
	if (has(env, "ALACRITTY_SOCKET") || term === "alacritty") return "Alacritty";
	if (has(env, "KONSOLE_VERSION")) {
		return sanitizeHeaderValue(formatTerminalVersion("Konsole", nonEmpty(env.KONSOLE_VERSION)));
	}
	if (has(env, "GNOME_TERMINAL_SCREEN")) return "gnome-terminal";
	if (has(env, "VTE_VERSION")) {
		return sanitizeHeaderValue(formatTerminalVersion("VTE", nonEmpty(env.VTE_VERSION)));
	}
	if (has(env, "WT_SESSION")) return "WindowsTerminal";
	const termValue = nonEmpty(term);
	if (termValue !== undefined) return sanitizeHeaderValue(termValue);
	return "unknown";
}

function readDarwinProductVersion(): string | undefined {
	try {
		const plist = readFileSync("/System/Library/CoreServices/SystemVersion.plist", "utf8");
		const match = plist.match(/<key>ProductVersion<\/key>\s*<string>([^<]+)<\/string>/);
		return nonEmpty(match?.[1]);
	} catch {
		return undefined;
	}
}

function readLinuxOsReleaseVersion(): string | undefined {
	try {
		const text = readFileSync("/etc/os-release", "utf8");
		for (const line of text.split("\n")) {
			const match = line.match(/^\s*VERSION_ID\s*=\s*"?([^"\n]+)"?\s*$/);
			if (match?.[1]) return nonEmpty(match[1]);
		}
		return undefined;
	} catch {
		return undefined;
	}
}

/** 复刻 `os_info` 在 User-Agent 中给出的系统描述（类型 + 版本）。 */
export function getCodexOsDescription(): { type: string; version: string } {
	if (process.platform === "win32") return { type: "Windows", version: osRelease() };
	if (process.platform === "darwin") return { type: "Mac OS", version: readDarwinProductVersion() ?? osRelease() };
	if (process.platform === "linux") return { type: "Linux", version: readLinuxOsReleaseVersion() ?? osRelease() };
	return { type: osType(), version: osRelease() };
}

/** 与 Rust 的 `std::env::consts::ARCH` 保持同一写法。 */
export function getCodexArchitecture(): string {
	switch (osArch()) {
		case "x64": return "x86_64";
		case "arm64": return "aarch64";
		case "ia32": return "x86";
		case "arm": return "arm";
		default: return osArch();
	}
}

/**
 * 复刻 `get_codex_user_agent()`：
 * `{originator}/{version} ({os_type} {os_version}; {arch}) {terminal} ({client.name}; {client.version})`
 * 末尾括号来自 app-server 的 USER_AGENT_SUFFIX，TUI 通过 app-server 启动时固定存在。
 */
export function buildCodexUserAgent(env: EnvLike = process.env): string {
	const os = getCodexOsDescription();
	const prefix = `${CODEX_CLIENT_ORIGINATOR}/${CODEX_CLIENT_VERSION} (${os.type} ${os.version}; ${getCodexArchitecture()}) ${getCodexTerminalToken(env)}`;
	return `${prefix} (${CODEX_CLIENT_ORIGINATOR}; ${CODEX_CLIENT_VERSION})`;
}

/** 生成 UUIDv7：Codex 的 session/thread/window 标识都使用时间有序的 v7。 */
export function createCodexUuidV7(now: number = Date.now()): string {
	const bytes = randomBytes(16);
	let timestamp = BigInt(Math.max(0, Math.trunc(now)));
	for (let index = 5; index >= 0; index -= 1) {
		bytes[index] = Number(timestamp & 0xffn);
		timestamp >>= 8n;
	}
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
	const hex = bytes.toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

let sessionIdentity: CodexSessionIdentity | undefined;

/** 没有宿主会话 ID 时使用；切换 Pi 会话时重置，不写入模型配置。 */
export function getCodexSessionIdentity(): CodexSessionIdentity {
	sessionIdentity ??= {
		sessionId: createCodexUuidV7(),
		threadId: createCodexUuidV7(),
		windowId: createCodexUuidV7(),
	};
	return sessionIdentity;
}

export function resetCodexSessionIdentity(): void {
	sessionIdentity = undefined;
}

function findHeaderValue(headers: Record<string, string>, name: string): string | undefined {
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === name) return value;
	}
	return undefined;
}

/**
 * 为已经带 Codex originator 的请求补齐会话级标识。
 * 官方客户端每个 Responses 请求都发送这些字段，并让 `x-client-request-id` 与 `thread-id` 同值。
 * 未使用 Codex 身份的请求原样返回，避免给自定义请求头附加来源不明的元数据。
 */
export function withCodexSessionHeaders(
	headers: Record<string, string> | undefined,
	hostSessionId?: string,
): Record<string, string> | undefined {
	if (!headers) return headers;
	const originator = findHeaderValue(headers, "originator");
	if (!originator || originator.trim().toLowerCase() !== CODEX_CLIENT_ORIGINATOR) return headers;
	const identity = getCodexSessionIdentity();
	const present = new Set(Object.keys(headers).map((name) => name.toLowerCase()));
	const sessionId = hostSessionId && /^[a-zA-Z0-9_-]{1,64}$/.test(hostSessionId) ? hostSessionId : undefined;
	const effectiveThreadId = findHeaderValue(headers, "thread-id") ?? findHeaderValue(headers, "x-client-request-id") ?? sessionId ?? identity.threadId;
	const additions: Record<string, string> = {
		"session-id": sessionId ?? identity.sessionId,
		"thread-id": effectiveThreadId,
		"x-client-request-id": effectiveThreadId,
		"x-codex-window-id": findHeaderValue(headers, "x-codex-window-id") ?? identity.windowId,
	};
	const next = { ...headers };
	for (const [name, value] of Object.entries(additions)) {
		if (present.has(name)) continue;
		next[name] = value;
	}
	return next;
}
