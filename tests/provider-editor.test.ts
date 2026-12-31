import assert from "node:assert/strict";
import test from "node:test";
import { Key } from "@earendil-works/pi-tui";
import { setImmediate as nextTick } from "node:timers/promises";
import { setUiLanguage } from "../i18n.ts";
import { editProvider } from "../tui/editor-provider.ts";
import type { ProviderDraft } from "../types.ts";

interface MenuComponent {
	handleInput(input: string): void;
	render(width: number): string[];
}

function createChatDraft(): ProviderDraft {
	return {
		providerId: "gateway",
		providerName: "Gateway",
		api: "openai-completions",
		openAIChatCompatibilityMode: "standard",
		baseUrl: "https://gateway.example.test/v1",
		apiKey: "",
		authHeader: false,
		clientHeaderProfile: "recommended",
		customClientHeaders: {},
		httpProxyEnabled: false,
		httpProxyUrl: "http://127.0.0.1:7890",
		openAIResponsesStreamCompletionMode: "standard",
		selectedIndex: 0,
	};
}

function openEditor(draft: ProviderDraft) {
	let component: MenuComponent | undefined;
	const ctx = {
		ui: {
			custom(factory: any) {
				return new Promise((resolve) => {
					component = factory(
						{ requestRender() {} },
						{
							fg: (_color: string, text: string) => text,
							bg: (_color: string, text: string) => text,
							bold: (text: string) => text,
						},
						{},
						resolve,
					);
				});
			},
		},
	} as any;

	const outcome = editProvider(ctx, draft, "编辑接入");
	return { outcome, get menu() { assert.ok(component); return component; } };
}

test("仅 Responses 的推荐和手选 Codex 标注会话请求头与请求体，切到 Chat 立即移除", async () => {
	const editor = openEditor(createResponsesDraft());
	const text = () => editor.menu.render(80).join("\n");
	const select = async (key: string) => {
		editor.menu.handleInput(key);
		editor.menu.handleInput(Key.enter);
		await nextTick();
	};
	assert.match(text(), /自动推荐 → Codex · 会话请求头与请求体/);
	await select(Key.end);
	assert.match(text(), /Codex · 会话请求头与请求体/);
	assert.doesNotMatch(text(), /(?:不添加|ClaudeCode).*会话请求头/);
	await select(Key.end);
	assert.match(text(), /请求头\s+Codex · 会话请求头与请求体/);
	await select(Key.home);
	await select(Key.down);
	assert.match(text(), /openai-completions/);
	assert.doesNotMatch(text(), /会话请求头|指纹/);
	await select(Key.end);
	assert.doesNotMatch(text(), /会话请求头|指纹/);
	editor.menu.handleInput(Key.escape);
	await nextTick();
	editor.menu.handleInput(Key.escape);
	assert.deepEqual(await editor.outcome, { action: "cancel" });
});

test("英文提示区分 Codex 与其他请求头", async (t) => {
	setUiLanguage("en");
	t.after(() => setUiLanguage("zh-CN"));
	for (const clientHeaderProfile of ["recommended", "codex-cli", "disabled", "claude-code", "opencode", "custom"] as const) {
		const { menu, outcome } = openEditor({ ...createResponsesDraft(), clientHeaderProfile });
		const text = menu.render(80).join("\n");
		if (clientHeaderProfile === "recommended" || clientHeaderProfile === "codex-cli") {
			assert.ok(text.includes("Codex · session headers and body"));
		} else assert.doesNotMatch(text, /session headers and body|fingerprint|指纹/);
		menu.handleInput(Key.escape);
		await outcome;
	}
});

test("Chat 接入的协议兼容支持左右键两态切换并显示说明", async () => {
	const draft = createChatDraft();
	const { menu, outcome } = openEditor(draft);
	for (let index = 0; index < 4; index += 1) menu.handleInput(Key.down);
	assert.match(menu.render(100).join("\n"), /协议兼容\s+标准 · Pi 默认/);
	assert.match(menu.render(100).join("\n"), /标准模式：保持 Pi 默认兼容判断。/);

	menu.handleInput(Key.right);
	assert.equal(draft.openAIChatCompatibilityMode, "compatible");
	assert.match(menu.render(100).join("\n"), /兼容 · system/);
	assert.match(menu.render(100).join("\n"), /兼容模式：系统提示词强制使用 system role/);

	menu.handleInput(Key.left);
	assert.equal(draft.openAIChatCompatibilityMode, "standard");

	menu.handleInput(Key.ctrl("s"));
	assert.deepEqual(await outcome, { action: "save", draft });
});

function createResponsesDraft(): ProviderDraft {
	return {
		...createChatDraft(),
		api: "openai-responses",
		openAIResponsesStreamCompletionMode: "standard",
	};
}

test("Responses 接入的流结束兼容支持左右键切换并显示说明", async () => {
	const draft = createResponsesDraft();
	const { menu, outcome } = openEditor(draft);
	for (let index = 0; index < 4; index += 1) menu.handleInput(Key.down);
	assert.match(menu.render(100).join("\n"), /流结束兼容\s+标准 · 等待连接关闭/);
	assert.match(menu.render(100).join("\n"), /标准模式：等待上游正常结束流/);

	menu.handleInput(Key.right);
	assert.equal(draft.openAIResponsesStreamCompletionMode, "terminal-event");
	assert.match(menu.render(100).join("\n"), /兼容 · 终态即结束/);
	assert.match(menu.render(100).join("\n"), /正式终态事件已转交后主动结束/);

	menu.handleInput(Key.ctrl("s"));
	assert.deepEqual(await outcome, { action: "save", draft });
});
