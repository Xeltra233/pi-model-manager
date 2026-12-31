// OpenCode v2.6.6: packages/core/src/session/{model-request,affinity}.ts。
import { createHash, randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

interface Identity {
	id: string;
	cwd: string;
	parent?: string;
	child: boolean;
}

// 注册表可能服务多个会话。父子关系仅适用于当前宿主 ID，不串到并发请求。
const sessions = new WeakMap<ExtensionAPI, Identity>();

export function bindOpenCodeSession(pi: ExtensionAPI, ctx: ExtensionContext, reason: string): void {
	const source = ctx.sessionManager?.getHeader?.()?.parentSession;
	const parent = source?.match(/_([\da-f-]{36})\.jsonl$/i)?.[1] ?? source;
	sessions.set(pi, { id: ctx.sessionManager?.getSessionId?.() ?? randomUUID(), cwd: ctx.cwd, parent, child: reason === "new" });
}

function alias(id: string): string {
	return "ses_" + createHash("sha256").update(`opencode:session:${id}`).digest("hex").slice(0, 26);
}

export function openCodeSessionHeaders(pi: ExtensionAPI | undefined, requestId: string | undefined): Record<string, string> {
	const session = pi && sessions.get(pi);
	const id = requestId ?? session?.id ?? randomUUID();
	const current = alias(id);
	const origin = session?.id === id && session.parent ? alias(session.parent) : undefined;
	const affinity = origin ?? current;
	return {
		"x-opencode-project": createHash("sha1").update(`directory:${session?.cwd ?? process.cwd()}`).digest("hex"),
		"x-opencode-session-id": current,
		"x-session-id": affinity,
		"x-session-affinity": affinity,
		"x-opencode-session": affinity,
		...(origin && session?.child ? { "x-parent-session-id": origin, "x-opencode-parent-session-id": origin } : {}),
	};
}
