import assert from "node:assert/strict";
import test from "node:test";
import type { Provider } from "@earendil-works/pi-ai";
import { createEmptyMetadata } from "../state-metadata-store.ts";
import { buildStateDocumentFromModelsJson } from "../state-store.ts";
import { reconcileProvider, unregisterManagedProvider } from "../provider-registrar.ts";
import { renameModelInDoc, type ModelsJsonDocument } from "../models-json-manager.ts";
import { buildModelFromDraft, createModelDraftFromStoredModel } from "../state-document.ts";
import {
	buildModelsDocumentWithSynchronizedModel,
	buildModelsDocumentWithoutModel,
	buildSynchronizedModelsDocument,
} from "../models-json-sync.ts";
import type { StateDocument, StoredModel, StoredProvider } from "../types.ts";

function createModel(id: string, name = id): StoredModel {
	return {
		id,
		name,
		reasoning: false,
		input: ["text"],
		contextWindow: 128_000,
		maxTokens: 16_384,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}

function createProvider(models: StoredModel[], managed = true): StoredProvider {
	return {
		name: "Managed",
		api: "openai-responses",
		baseUrl: "https://example.test/v1",
		managed,
		clientHeaderProfile: managed ? "recommended" : "disabled",
		models,
	};
}

function createState(provider: StoredProvider): StateDocument {
	return {
		version: 2,
		providers: { managed: provider },
		managedProviderIds: provider.managed ? ["managed"] : [],
		requestHeaderProfiles: {},
		clientHeaderCaptures: {},
	};
}

function createSource(): ModelsJsonDocument {
	return {
		rootExtension: { keep: true },
		providers: {
			managed: {
				name: "Raw provider name",
				baseUrl: "https://example.test/v1",
				api: "openai-responses",
				providerExtension: "keep-provider",
				models: [
					{ id: "untouched", modelExtension: { keep: "exact" } },
					{ id: "edited", name: "Before", modelExtension: "keep-model" },
				],
			},
			external: {
				baseUrl: "https://external.test/custom",
				api: "openai-completions",
				externalExtension: [1, 2, 3],
				models: [{ id: "external-model", externalModelField: "keep" }],
			},
		},
	};
}

test("Model 保存只替换目标节点并保留顺序与未知字段", () => {
	const source = createSource();
	const untouchedBefore = structuredClone(source.providers.managed!.models![0]);
	const externalBefore = structuredClone(source.providers.external);
	const state = createState(createProvider([
		createModel("untouched"),
		createModel("edited", "After"),
	]));

	const next = buildModelsDocumentWithSynchronizedModel(state, source, "managed", "edited");

	assert.deepEqual(next.providers.managed!.models![0], untouchedBefore);
	assert.equal(next.providers.managed!.models![1]!.name, "After");
	assert.equal(next.providers.managed!.models![1]!.modelExtension, "keep-model");
	assert.equal(next.providers.managed!.providerExtension, "keep-provider");
	assert.deepEqual(next.providers.external, externalBefore);
});

test("Model 重命名保留原节点未知字段且不移动列表位置", () => {
	const source = createSource();
	const renamedSource = renameModelInDoc(source, "managed", "edited", "renamed");
	const state = createState(createProvider([
		createModel("untouched"),
		createModel("renamed", "Renamed"),
	]));

	const next = buildModelsDocumentWithSynchronizedModel(
		state,
		renamedSource,
		"managed",
		"renamed",
		"edited",
	);

	assert.deepEqual(next.providers.managed!.models!.map((model) => model.id), ["untouched", "renamed"]);
	assert.equal(next.providers.managed!.models![1]!.modelExtension, "keep-model");
	assert.equal(next.providers.managed!.models![1]!.name, "Renamed");
});

test("Model 重命名保留自定义 thinkingLevelMap", () => {
	const existing: StoredModel = {
		...createModel("edited"),
		reasoning: true,
		thinkingLevelMap: { high: "custom-high", xhigh: null },
	};
	const provider = createProvider([existing]);
	const draft = createModelDraftFromStoredModel("managed", provider, existing);
	draft.modelId = "renamed";

	const renamed = buildModelFromDraft(existing, draft, provider.compat);
	assert.deepEqual(renamed.thinkingLevelMap, {
		minimal: null,
		low: "low",
		medium: "medium",
		high: "custom-high",
		xhigh: null,
		max: "max",
	});
});

test("Model 删除只删除目标节点，最后一个 Model 删除时才移除 Provider", () => {
	const source = createSource();
	const stateWithProvider = createState(createProvider([createModel("untouched")]));
	const withOneModel = buildModelsDocumentWithoutModel(stateWithProvider, source, "managed", "edited");
	assert.deepEqual(withOneModel.providers.managed!.models, [source.providers.managed!.models![0]]);
	assert.ok(withOneModel.providers.managed);

	const stateWithoutProvider: StateDocument = {
		...stateWithProvider,
		providers: {},
		managedProviderIds: [],
	};
	const withoutProvider = buildModelsDocumentWithoutModel(stateWithoutProvider, source, "managed", "edited");
	assert.equal(withoutProvider.providers.managed, undefined);
	assert.deepEqual(withoutProvider.providers.external, source.providers.external);
});

test("Provider 级同步不改写未列入目标集合的原生 Provider", () => {
	const source = createSource();
	const externalBefore = structuredClone(source.providers.external);
	const state = createState(createProvider([
		createModel("untouched"),
		createModel("edited", "After"),
	]));

	const next = buildSynchronizedModelsDocument(state, source, [], ["managed"]);
	assert.deepEqual(next.providers.external, externalBefore);
});

test("Google 模型读取、编辑、保存和注册保留显式思考档位", async () => {
	const mappings = [
		{ off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null },
		{ xhigh: "high", max: "high" },
		{ minimal: "low", low: "medium", medium: "high", high: "xhigh", xhigh: "max" },
	];
	for (const thinkingLevelMap of mappings) {
		const source: ModelsJsonDocument = { providers: { managed: {
			api: "google-generative-ai", baseUrl: "https://example.test/v1beta", apiKey: "fixture-key",
			models: [{ ...createModel("gemini-4-hydrogen"), reasoning: true, thinkingLevelMap }],
		} } };
		const before = structuredClone(source);
		const metadata = createEmptyMetadata();
		metadata.managedProviderIds = ["managed"];
		const state = await buildStateDocumentFromModelsJson(source, metadata);
		const provider = state.providers.managed!;
		const model = provider.models[0]!;
		const draft = createModelDraftFromStoredModel("managed", provider, model);
		draft.modelName = "Renamed display name";
		provider.models[0] = buildModelFromDraft(model, draft);
		const saved = buildModelsDocumentWithSynchronizedModel(state, source, "managed", model.id);
		const providerSaved = buildSynchronizedModelsDocument(state, source);
		let registered: Provider | undefined;
		const pi = { registerProvider: (value: Provider) => { registered = value; }, unregisterProvider() {} } as never;
		try {
			await reconcileProvider(pi, "managed", provider);
			const expected = { minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: null, max: null, ...thinkingLevelMap };
			assert.deepEqual(model.thinkingLevelMap, expected);
			assert.deepEqual(saved.providers.managed!.models![0]!.thinkingLevelMap, expected);
			assert.deepEqual(providerSaved.providers.managed!.models![0]!.thinkingLevelMap, expected);
			assert.deepEqual(registered!.getModels()[0]!.thinkingLevelMap, expected);
			assert.equal(saved.providers.managed!.models![0]!.name, "Renamed display name");
			assert.deepEqual(source, before);
		} finally {
			unregisterManagedProvider(pi, "managed");
		}
	}
});

test("图片输出单价在读取、编辑、保存、重读和注册中保真", async () => {
	for (const imageOutput of [12.5, 0, undefined]) {
		const cost = {
			input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2,
			...(imageOutput === undefined ? {} : { imageOutput }),
			tiers: [{ inputTokensAbove: 200_000, input: 3, output: 4, cacheRead: 0.3, cacheWrite: 0.4 }],
		};
		const source: ModelsJsonDocument = { providers: { managed: {
			api: "openai-responses", baseUrl: "https://example.test/v1", apiKey: "fixture-key",
			models: [{ ...createModel("edited"), cost }],
		} } };
		const metadata = createEmptyMetadata();
		metadata.managedProviderIds = ["managed"];
		const state = await buildStateDocumentFromModelsJson(source, metadata);
		const provider = state.providers.managed!;
		const model = provider.models[0]!;
		assert.deepEqual(model.cost, cost);
		const draft = createModelDraftFromStoredModel("managed", provider, model);
		draft.modelName = "Updated";
		provider.models[0] = buildModelFromDraft(model, draft);
		for (const saved of [
			buildModelsDocumentWithSynchronizedModel(state, source, "managed", model.id),
			buildSynchronizedModelsDocument(state, source),
		]) {
			assert.deepEqual(saved.providers.managed!.models![0]!.cost, cost);
			assert.equal(saved.providers.managed!.models![0]!.name, "Updated");
			const reloaded = await buildStateDocumentFromModelsJson(saved, metadata);
			assert.deepEqual(reloaded.providers.managed!.models[0]!.cost, cost);
		}
		let registered: Provider | undefined;
		const pi = { registerProvider: (value: Provider) => { registered = value; }, unregisterProvider() {} } as never;
		try {
			await reconcileProvider(pi, "managed", provider);
			assert.deepEqual(registered!.getModels()[0]!.cost, cost);
		} finally {
			unregisterManagedProvider(pi, "managed");
		}
	}
});
