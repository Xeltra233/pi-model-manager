// presets/codex-client-identity.ts
// 终端与系统探测规则参考 openai/codex rust-v0.177.4：terminal-detection 与 login/default_client。
// Codex CLI 兼容：按本机终端和系统生成静态 UA。会话和轮次标识只在内存中生成。

import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { arch as osArch, release as osRelease, type as osType } from "node:os";

export const CODEX_CLIENT_ORIGINATOR = "codex_cli_rs";
export const CODEX_CLIENT_VERSION = "0.177.4";

export interface CodexSessionIdentity {
	sessionId: string;
	windowId: string;
	installationId: string;
	contextWindowId: string;
}

const dynamicHeaders = new Set([
	"session-id", "thread-id", "x-client-request-id", "x-codex-window-id", "x-codex-installation-id", "x-codex-turn-metadata",
]);

export function isCodexDynamicHeader(name: string): boolean {
	return dynamicHeaders.has(name.toLowerCase());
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

export function buildCodexUserAgent(env: EnvLike = process.env): string {
	const os = getCodexOsDescription();
	return `${CODEX_CLIENT_ORIGINATOR}/${CODEX_CLIENT_VERSION} (${os.type} ${os.version}; ${getCodexArchitecture()}) ${getCodexTerminalToken(env)}`;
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

let fallbackSessionId: string | undefined;
let installationId: string | undefined;
const sessions = new Map<string, CodexSessionIdentity>();

export function getCodexSessionIdentity(hostSessionId?: string): CodexSessionIdentity {
	const sessionId = hostSessionId && /^[a-zA-Z0-9_-]{1,64}$/.test(hostSessionId)
		? hostSessionId : (fallbackSessionId ??= createCodexUuidV7());
	const cached = sessions.get(sessionId);
	if (cached) return cached;
	const identity = {
		sessionId, windowId: `${sessionId}:0`, contextWindowId: createCodexUuidV7(),
		installationId: installationId ??= randomUUID(),
	};
	// 后台任务也可能传独立的 sessionId；不永久保留已结束的上下文。
	if (sessions.size >= 32) sessions.delete(sessions.keys().next().value!);
	sessions.set(sessionId, identity);
	return identity;
}

export function resetCodexSessionIdentity(): void {
	fallbackSessionId = installationId = undefined;
	sessions.clear();
}

/** 运行期投影。只接收插件生成的轮次，不把显式请求头中的私有值复制进 body。 */
export function withCodexSessionHeaders(headers: Headers, identity: CodexSessionIdentity, turn: string): void {
	const { sessionId, windowId, installationId } = identity;
	headers.set("session-id", sessionId);
	headers.set("thread-id", sessionId);
	headers.set("x-client-request-id", sessionId);
	headers.set("x-codex-window-id", windowId);
	headers.set("x-codex-installation-id", installationId);
	headers.set("x-codex-turn-metadata", turn);
}
