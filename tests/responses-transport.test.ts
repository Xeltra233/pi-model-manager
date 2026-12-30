import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { WebSocketServer } from "ws";
import { buildModelFromDraft, createModelDraftForStoredProvider, createModelDraftFromStoredModel } from "../state-document.ts";
import { injectOpenAIServiceTier } from "../openai-service-tier.ts";
import { ResponsesSockets } from "../responses-websocket.ts";
import type { StateDocument, StoredProvider } from "../types.ts";

const provider: StoredProvider = {
	name: "Relay", api: "openai-responses", baseUrl: "https://example.invalid/v1", managed: true,
	clientHeaderProfile: "disabled", models: [],
};

test("Responses: legacy/default WS, explicit off and independent speed tiers", () => {
	const draft = createModelDraftForStoredProvider("relay", provider);
	assert.equal(draft.preferWebsockets, true);
	draft.modelId = "gpt-6-astra";
	const legacy = buildModelFromDraft(undefined, draft);
	delete legacy.preferWebsockets;
	assert.equal(createModelDraftFromStoredModel("relay", provider, legacy).preferWebsockets, true);
	const active = { provider: "relay", id: draft.modelId, api: provider.api };
	for (const tier of [undefined, "priority", "ultrafast"] as const) {
		const saved = buildModelFromDraft(legacy, { ...draft, preferWebsockets: false, openAIServiceTier: tier });
		const state: StateDocument = { version: 2, managedProviderIds: ["relay"], requestHeaderProfiles: {}, clientHeaderCaptures: {}, providers: { relay: { ...provider, models: [saved] } } };
		const reopened = createModelDraftFromStoredModel("relay", provider, saved);
		assert.equal(reopened.preferWebsockets, false);
		assert.equal(reopened.openAIServiceTier, tier);
		const payload = { model: saved.id, input: [] };
		assert.equal(injectOpenAIServiceTier(payload, active, state)?.service_tier, tier);
		assert.equal(injectOpenAIServiceTier({ ...payload, service_tier: "auto" }, active, state), undefined);
		assert.equal(injectOpenAIServiceTier(payload, { ...active, api: "openai-completions" }, state), undefined);
		assert.equal(injectOpenAIServiceTier({ ...payload, model: "another" }, active, state), undefined);
	}
});

test("WS reuses completed turns only, falls back on initial rejection but not after progress, and supports abort", { timeout: 5000 }, async () => {
	const server = createServer();
	const ws = new WebSocketServer({ server });
	let connections = 0;
	const frames: unknown[] = [];
	const cancelled = Promise.withResolvers<void>();
	const pending = Promise.withResolvers<void>();
	ws.on("connection", (client) => {
		connections++;
		client.on("message", (raw) => {
			const payload = JSON.parse(String(raw));
			frames.push(payload);
			if (payload.input === "break") return client.terminate();
			if (payload.input === "early" || payload.input === "late") {
				if (payload.input === "late") client.send(JSON.stringify({ type: "response.created" }));
				client.send(JSON.stringify({ type: "response.failed", response: { error: { status_code: "503" } } }));
				return;
			}
			if (payload.input === "cancel") {
				client.once("close", () => cancelled.resolve());
				pending.resolve();
				return;
			}
			client.send(JSON.stringify({ type: "response.output_text.delta", delta: "ok" }));
			client.send(JSON.stringify({ type: "response.completed" }));
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const sockets = new ResponsesSockets();
	const controller = new AbortController();
	const send = (input: string, session = "one") => sockets.request(new URL(`http://127.0.0.1:${address.port}/v1/responses`), new Headers(), {
		model: "gpt-6-astra", stream: true, stream_options: {}, service_tier: "ultrafast", input,
	}, controller.signal, undefined, session);
	try {
		for (const session of ["one", "one", "two"]) {
			const result = await send("hi", session);
			assert.ok(result);
			assert.match(await result.text(), /output_text.delta.*ok.*response.completed/s);
		}
		assert.equal(connections, 2);
		assert.deepEqual(frames[0], { type: "response.create", input: "hi", model: "gpt-6-astra", service_tier: "ultrafast" });
		const broken = await send("break");
		assert.ok(broken);
		await assert.rejects(broken.text(), /terminal response/);
		assert.equal(await send("early"), undefined);
		const late = await send("late");
		assert.ok(late);
		assert.match(await late.text(), /response.created.*response.failed.*503/s);
		const waiting = send("cancel");
		await pending.promise;
		controller.abort();
		const current = await waiting;
		assert.ok(current);
		await assert.rejects(current.text(), { name: "AbortError" });
		await cancelled.promise;
		assert.equal(frames.length, 7);
	} finally {
		sockets.close();
		ws.close();
		server.close();
		await once(server, "close");
	}
});
