import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";

const agentDir = await mkdtemp(join(tmpdir(), "pi-model-manager-codex-conv-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

// 路径常量在模块导入时读取 PI_CODING_AGENT_DIR，必须先设置临时目录再加载。
const { buildCodexUserAgent } = await import("../presets/codex-client-identity.ts");
const { buildModelRequestHeaders } = await import("../provider-registrar.ts");
const { persistManagedConfiguration } = await import("../configuration-persistence.ts");
const { STATE_DIR, STATE_PATH } = await import("../state-metadata-store.ts");
const { MODELS_JSON_PATH } = await import("../models-json-manager.ts");
const { invalidateStateCache } = await import("../state-cache.ts");
const { readState } = await import("../state-store.ts");
const { findProvidersNeedingClientHeaderConvergence } = await import("../state-document.ts");
import type { StateDocument } from "../types.ts";

interface StoredModelsFixture {
	providers: {
		gateway: {
			models: Array<{ id: string; headers?: Record<string, string> }>;
		};
	};
}

beforeEach(async () => {
	await rm(agentDir, { recursive: true, force: true });
	await mkdir(STATE_DIR, { recursive: true });
});

after(async () => {
	await rm(agentDir, { recursive: true, force: true });
});

const staleCodexHeaders = {
	originator: "codex_cli_rs",
	"user-agent": "codex_cli_rs/0.172.0 (Windows 10.0.19045; x86_64) WindowsTerminal",
	"x-codex-beta-features": "remote_compaction_v2",
	"x-codex-exclude": "tools,usage.attribution",
	"x-codex-exclude-stream-fields": "delta.sequence_number,reasoning.added.encrypted_content",
};

async function readStoredModels(): Promise<StoredModelsFixture> {
	return JSON.parse(await readFile(MODELS_JSON_PATH, "utf8")) as StoredModelsFixture;
}

async function seedStoredModels(headers: Record<string, string>): Promise<void> {
	const models = {
		providers: {
			gateway: {
				name: "Gateway",
				api: "openai-responses",
				baseUrl: "https://gw.test/v1",
				piModelManager: { managed: true },
				models: [{ id: "gpt-6-astra", headers }],
			},
		},
	};
	const metadata = {
		version: 5,
		managedProviderIds: ["gateway"],
		providers: { gateway: { clientHeaderProfile: "recommended" } },
		models: {},
		requestHeaderProfiles: {},
		clientHeaderCaptures: {},
	};
	await writeFile(MODELS_JSON_PATH, `${JSON.stringify(models, null, 2)}\n`, "utf8");
	await writeFile(STATE_PATH, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
	invalidateStateCache();
}

function findConvergenceTargets(state: StateDocument, source: StoredModelsFixture) {
	return findProvidersNeedingClientHeaderConvergence(
		state,
		source,
		(provider, model) => ({
			headers: buildModelRequestHeaders(
				provider,
				model,
				state.requestHeaderProfiles,
				state.clientHeaderCaptures,
			),
		}),
	);
}

async function persistHeaderConvergence(): Promise<void> {
	let refreshes = 0;
	await persistManagedConfiguration(
		{ modelRegistry: { refresh: async () => { refreshes += 1; } } } as unknown as Parameters<typeof persistManagedConfiguration>[0],
		(latest) => ({
			document: latest,
			changedProviderIds: ["gateway"],
			removedProviderIds: [],
		}),
	);
	assert.equal(refreshes, 1);
}

test("插件升级后的旧 Codex 指纹会自动收敛并保留其它原生头", async () => {
	await seedStoredModels({
		...staleCodexHeaders, originator: "codex-tui", "user-agent": "codex-tui/0.177.4 (legacy)",
		"session-id": "old", "thread-id": "old", "x-codex-window-id": "old:0",
		"x-codex-turn-metadata": "old-turn", "x-codex-installation-id": "old-install", "x-custom": "keep",
	});
	const state = await readState();
	assert.deepEqual(state.providers.gateway!.models[0]!.headers, { "x-custom": "keep" });
	const source = await readStoredModels();
	assert.deepEqual(findConvergenceTargets(state, source), [{ providerId: "gateway", modelIds: ["gpt-6-astra"] }]);

	await persistHeaderConvergence();

	const saved = await readStoredModels();
	const headers = saved.providers.gateway.models[0].headers;
	assert.equal(headers.originator, "codex_cli_rs");
	assert.equal(headers["user-agent"], buildCodexUserAgent());
	assert.equal(headers["x-codex-beta-features"], "remote_compaction_v2");
	assert.equal(headers["x-codex-exclude"], "tools,usage.attribution");
	assert.equal(headers["x-codex-exclude-stream-fields"], "delta.sequence_number,reasoning.added.encrypted_content");
	assert.equal(headers["x-custom"], "keep");

	const refreshed = await readState();
	assert.deepEqual(findConvergenceTargets(refreshed, saved), []);
});

test("单独设置的网关会话字段不会被当成旧 Codex 轮次清除", async () => {
	const explicit = { "session-id": "custom", "x-codex-window-id": "gateway-window", "x-codex-extra": "keep" };
	await seedStoredModels({ ...staleCodexHeaders, ...explicit });
	await persistHeaderConvergence();
	const headers = (await readStoredModels()).providers.gateway.models[0]!.headers!;
	for (const [name, value] of Object.entries(explicit)) assert.equal(headers[name], value);
});

test("显式原生 User-Agent 覆盖不会被 Codex 收敛误改写", async () => {
	await seedStoredModels({
		...staleCodexHeaders,
		originator: "codex-tui",
		"user-agent": "my-client/1.0",
		"x-custom": "keep",
	});
	const state = await readState();
	assert.deepEqual(state.providers.gateway!.models[0]!.headers, {
		"user-agent": "my-client/1.0",
		"x-custom": "keep",
	});
	const source = await readStoredModels();
	assert.deepEqual(findConvergenceTargets(state, source), [{ providerId: "gateway", modelIds: ["gpt-6-astra"] }]);

	await persistHeaderConvergence();

	const saved = await readStoredModels();
	const headers = saved.providers.gateway.models[0].headers;
	assert.equal(headers.originator, "codex_cli_rs");
	assert.equal(headers["user-agent"], "my-client/1.0");
	assert.equal(headers["x-custom"], "keep");
	const refreshed = await readState();
	assert.deepEqual(findConvergenceTargets(refreshed, saved), []);
});
