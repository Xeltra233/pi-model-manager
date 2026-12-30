import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { Provider } from "@earendil-works/pi-ai";

const dir = await mkdtemp(join(tmpdir(), "pi-config-refresh-"));
process.env.PI_CODING_AGENT_DIR = dir;
// 配置模块在加载时固定路径；只在测试目录就绪后导入，不能使用本机配置。
const { refreshModelConfiguration } = await import("../model-mutations.ts");
const { STATE_PATH, STATE_DIR } = await import("../state-metadata-store.ts");
const { MODELS_JSON_PATH } = await import("../models-json-manager.ts");
await mkdir(STATE_DIR, { recursive: true });
after(() => rm(dir, { recursive: true, force: true }));

test("刷新仅重读本地配置，忙碌、损坏或目录失败时不替换接入，当前模型移除时提示重选", async () => {
	const id = "fixture";
	const model = { provider: id, id: "active" };
	let current: Provider | undefined;
	let idle = true;
	let aborted = false;
	const notices: string[] = [];
	const pi = {
		registerProvider(provider: Provider) { current = provider; },
		unregisterProvider() { current = undefined; },
	} as unknown as ExtensionAPI;
	const ctx = {
		model, isIdle: () => idle,
		ui: { notify(message: string, level: string) { notices.push(`${level}: ${message}`); } },
		modelRegistry: {
			async refresh(options: { allowNetwork: boolean }) {
				assert.equal(options.allowNetwork, false);
				return { aborted, errors: new Map() };
			},
			getError: () => undefined,
			find: () => current ? model : undefined,
		},
	} as unknown as ExtensionCommandContext;
	const load = () => refreshModelConfiguration(pi, ctx);
	const write = async (path: string) => {
		const provider = { api: "openai-responses", baseUrl: `https://example.test/${path}`,
			piModelManager: { managed: true }, models: [{ id: model.id }] };
		await writeFile(MODELS_JSON_PATH, JSON.stringify({ providers: { [id]: provider } }));
	};
	await writeFile(STATE_PATH, JSON.stringify({ version: 5, managedProviderIds: [id], providers: { [id]: { clientHeaderProfile: "recommended" } },
		models: {}, requestHeaderProfiles: {}, clientHeaderCaptures: {} }));
	await write("old");
	await load();
	assert.match(notices.at(-1)!, /^info:/);
	const first = current;
	assert.ok(first);
	await write("new");
	idle = false;
	await load();
	assert.equal(current, first);
	assert.match(notices.at(-1)!, /^warning:/);
	idle = true;
	aborted = true;
	await load();
	assert.equal(current, first);
	assert.match(notices.at(-1)!, /^error:/);
	aborted = false;
	await writeFile(MODELS_JSON_PATH, "invalid-private-fixture");
	await load();
	assert.match(notices.at(-1)!, /^error:/);
	assert.doesNotMatch(notices.at(-1)!, /private-fixture/);
	assert.equal(current, first);
	await write("new");
	const saved = await readFile(MODELS_JSON_PATH, "utf8");
	await load();
	assert.equal((await current!.getModels())[0]!.baseUrl, "https://example.test/new");
	assert.equal(await readFile(MODELS_JSON_PATH, "utf8"), saved);
	await writeFile(MODELS_JSON_PATH, '{"providers":{}}');
	await load();
	assert.equal(current, undefined);
	assert.match(notices.at(-1)!, /^warning: .*\/model/);
});
