import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import test from "node:test";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Context } from "@earendil-works/pi-ai";
import { isObjectRecord } from "../common.ts";
import { buildCodexUserAgent } from "../presets/codex-client-identity.ts";
import { reconcileProvider, unregisterManagedProvider } from "../provider-registrar.ts";
import { closeLocalProxyServer } from "../local-proxy-service.ts";
import { createProviderTransport } from "../provider-transport.ts";
import type { ApiKind, StoredProvider } from "../types.ts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { buildSynchronizedModelsDocument } from "../models-json-sync.ts";

const realRuntime = process.env.PI_MODEL_MANAGER_REAL_RUNTIME === "1";
const emptyCredentials = { async read() {}, async list() { return []; }, async modify() {}, async delete() {} };
const context: Context = {
	systemPrompt: "Follow the test system instructions.",
	messages: [{ role: "user", content: "hello", timestamp: 1 }],
	tools: [{ name: "lookup", description: "Look up a value", parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] } }],
};

function sse(api: ApiKind): string {
	const event = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
	if (api === "openai-completions") return event({ id: "test", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })
		+ event({ id: "test", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "data: [DONE]\n\n";
	if (api === "google-generative-ai") return event({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } });
	if (api === "anthropic-messages") {
		return [
			{ type: "message_start", message: { id: "test", type: "message", role: "assistant", model: "claude-sonnet-4-6", content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
			{ type: "message_stop" },
		].map((value) => `event: ${value.type}\n${event(value)}`).join("");
	}
	const item = { id: "msg_test", type: "message", role: "assistant", content: [{ type: "output_text", text: "ok", annotations: [] }] };
	return [
		{ type: "response.created", response: { id: "resp_test", status: "in_progress", output: [] } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
		{ type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
		{ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "ok" },
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.completed", response: { id: "resp_test", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
	].map(event).join("");
}

function splitResponsesSse(api: ApiKind): string[] {
	return sse(api).split("\n\n").filter(Boolean).map((frame) => `${frame}\n\n`);
}

function provider(api: ApiKind, baseUrl: string): StoredProvider {
	const ids = { "openai-completions": "deepseek-reasoner", "openai-responses": "gpt-5.2", "anthropic-messages": "claude-sonnet-4-6", "google-generative-ai": "gemini-2.5-flash" };
	return {
		name: "Wire fixture", api, baseUrl, apiKey: "fake-gateway-key", managed: true,
		clientHeaderProfile: "custom", customClientHeaders: { "User-Agent": "wire-fixture", "X-Test-Client": "user-value", "Anthropic-Beta": "user-beta,interleaved-thinking-2025-05-14" },
		models: [{ id: ids[api], reasoning: true, input: ["text"], contextWindow: 128000, maxTokens: 12000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ...(api === "anthropic-messages" ? { compat: { forceAdaptiveThinking: true } } : {}) }],
	};
}

test("真实 Pi：OpenCode 四协议会话隔离，不携带 Codex 和 Claude Code 的标识", { skip: !realRuntime, timeout: 15000 }, async () => {
	const runtime = await ModelRuntime.create({ credentials: emptyCredentials, modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
	const pi = { registerProvider: runtime.registerNativeProvider.bind(runtime), unregisterProvider: runtime.unregisterProvider.bind(runtime) } as Parameters<typeof reconcileProvider>[0];
	const seen: Record<string, string | string[] | undefined>[] = [];
	let api: ApiKind = "openai-completions";
	const server = createServer((req, res) => {
		seen.push(req.headers);
		res.writeHead(200, { "content-type": "text/event-stream" }).end(sse(api));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const id = "wire-opencode";
	try {
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		for (api of ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"] as const) {
			const config = provider(api, `http://127.0.0.1:${address.port}/v1`);
			config.clientHeaderProfile = "opencode";
			config.models[0]!.preferWebsockets = false;
			await reconcileProvider(pi, id, config);
			const model = runtime.getModel(id, config.models[0]!.id)!;
			for (const sessionId of ["first", "first", "second"]) {
				const result = await runtime.streamSimple(model, context, { sessionId }).result();
				assert.equal(result.stopReason, "stop", `${api}: ${result.errorMessage}`);
				const h = seen.at(-1)!;
				assert.equal(h["user-agent"], "opencode/latest/2.6.6/cli");
				assert.equal(h["x-opencode-client"], "cli");
				assert.match(String(h["x-opencode-project"]), /^[a-f0-9]{40}$/);
				assert.match(String(h["x-opencode-session-id"]), /^ses_[a-zA-Z0-9]{26}$/);
				for (const key of ["x-session-affinity", "x-session-id", "x-opencode-session"]) assert.equal(h[key], h["x-opencode-session-id"]);
				for (const key of ["originator", "x-app", "x-codex-turn-metadata", "x-parent-session-id"]) assert.equal(h[key], undefined);
			}
			assert.equal(seen.length, 3);
			assert.equal(seen[0]!["x-session-id"], seen[1]!["x-session-id"]);
			assert.notEqual(seen[1]!["x-session-id"], seen[2]!["x-session-id"]);
			seen.length = 0;
			unregisterManagedProvider(pi, id);
		}
	} finally {
		unregisterManagedProvider(pi, id);
		server.close();
		await once(server, "close");
	}
});
test("真实 Pi：WS 首帧 503 时保留原请求并只回退一次，同接入其他模型仍用 WS", { skip: !realRuntime, timeout: 10_000 }, async () => {
	const calls: string[] = [];
	const turns: { session?: string; turn?: string; payload: Record<string, unknown> }[] = [];
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		const payload = JSON.parse(body);
		turns.push({ session: req.headers["session-id"]?.toString(), turn: req.headers["x-codex-turn-metadata"]?.toString(), payload });
		calls.push(`${req.method} ${req.url} ${payload.model} ${payload.stream} ${payload.service_tier} ${req.headers["x-test-client"]}`);
		res.writeHead(200, { "content-type": "text/event-stream" }).end(sse("openai-responses"));
	});
	const ws = new WebSocketServer({ server });
	ws.on("connection", (client, req) => client.on("message", (raw) => {
		const payload = JSON.parse(String(raw));
		turns.push({ session: req.headers["session-id"]?.toString(), turn: req.headers["x-codex-turn-metadata"]?.toString(), payload });
		const { model, service_tier } = payload;
		calls.push(`WS ${model} ${service_tier}`);
		if (model === "gpt-5.2") {
			client.send(JSON.stringify({ type: "error", status: 503, error: { message: "WebSocket not supported for this model" } }));
			return;
		}
		for (const frame of splitResponsesSse("openai-responses")) client.send(frame.slice(6).trim());
	}));
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const runtime = await ModelRuntime.create({ credentials: emptyCredentials, modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
	// This fixture needs only the two registration methods of the extension host.
	const pi = {
		registerProvider: runtime.registerNativeProvider.bind(runtime),
		unregisterProvider: runtime.unregisterProvider.bind(runtime),
	} as Parameters<typeof reconcileProvider>[0];
	const id = "wire-ws-rejection";
	try {
		const config = provider("openai-responses", `http://127.0.0.1:${address.port}/v1`);
		config.models.push({ ...config.models[0]!, id: "working" });
		await reconcileProvider(pi, id, config);
		for (const model of config.models) {
			const result = await runtime.streamSimple(runtime.getModel(id, model.id)!, context, {
				onPayload: (payload) => {
					assert.ok(isObjectRecord(payload));
					return { ...payload, service_tier: "priority" };
				},
			}).result();
			assert.equal(result.stopReason, "stop", result.errorMessage);
			assert.equal(result.content.find((block) => block.type === "text")?.text, "ok");
		}
		assert.deepEqual(calls, ["WS gpt-5.2 priority", "POST /v1/responses gpt-5.2 true priority user-value", "WS working priority"]);
		assert.ok(turns.every(({ payload, turn }) => payload.metadata === undefined && payload.client_metadata === undefined && !turn));
		for (const profile of ["recommended", "codex-cli"] as const) {
			config.clientHeaderProfile = profile;
			await reconcileProvider(pi, id, config);
			const selected = runtime.getModel(id, "gpt-5.2")!;
			const ids = new Set<string>();
			for (const sessionId of ["pi-one", "pi-one", "pi-two"]) {
				turns.length = 0;
				const result = await runtime.streamSimple(selected, context, { sessionId, reasoning: "high",
					onPayload: async (payload) => {
						assert.ok(isObjectRecord(payload));
						return { ...payload, service_tier: "priority" };
					},
				}).result();
				assert.equal(result.stopReason, "stop", result.errorMessage);
				assert.deepEqual(turns.map((turn) => turn.session), [sessionId, sessionId]);
				const [wsTurn, httpTurn] = turns;
				const { metadata } = wsTurn!.payload;
				assert.ok(isObjectRecord(metadata) && typeof metadata.pi_turn_id === "string");
				assert.equal(metadata.pi_session_id, sessionId);
				assert.ok(!ids.has(metadata.pi_turn_id));
				ids.add(metadata.pi_turn_id);
				assert.deepEqual(httpTurn!.payload.metadata, metadata);
				const client = wsTurn!.payload.client_metadata;
				assert.ok(isObjectRecord(client));
				assert.equal(client.turn_id, metadata.pi_turn_id);
				assert.equal(client.session_id, sessionId);
				assert.equal(client["x-codex-turn-metadata"], wsTurn!.turn);
				assert.equal(JSON.parse(wsTurn!.turn!).reasoning_effort, "high");
				assert.equal(httpTurn!.turn, wsTurn!.turn);
				assert.deepEqual(httpTurn!.payload.client_metadata, client);
				assert.equal(httpTurn!.payload.prompt_cache_key, sessionId);
				assert.equal(httpTurn!.payload.service_tier, "priority");
				assert.equal(httpTurn!.payload.tool_choice, "auto");
				assert.equal(httpTurn!.payload.parallel_tool_calls, true);
				assert.equal(httpTurn!.payload.store, false);
				assert.deepEqual(httpTurn!.payload.include, ["reasoning.encrypted_content"]);
			}
		}
		config.models[0]!.preferWebsockets = false;
		await reconcileProvider(pi, id, config);
		const direct = runtime.getModel(id, "gpt-5.2")!;
		turns.length = 0;
		const noCache = await runtime.streamSimple(direct, context, { sessionId: "uncached", cacheRetention: "none" }).result();
		assert.equal(noCache.stopReason, "stop", noCache.errorMessage);
		assert.equal(turns.length, 1);
		assert.notEqual(turns[0]!.session, "uncached");
		assert.equal(turns[0]!.payload.prompt_cache_key, undefined);
		assert.ok(!JSON.stringify(turns[0]!.payload).includes("uncached"));
		const explicit = await runtime.streamSimple(direct, context, { headers: { "Session-Id": "external-header" } }).result();
		assert.equal(explicit.stopReason, "stop", explicit.errorMessage);
		assert.equal(turns[1]!.session, "external-header");
		assert.ok(!JSON.stringify(turns[1]!.payload).includes("external-header"));
		assert.equal(turns[1]!.turn, undefined);
		assert.equal(turns[1]!.payload.client_metadata, undefined);
		const custom = await runtime.streamSimple(direct, context, {
			onPayload: () => ({ model: direct.id, stream: true, client_metadata: { caller: "value" } }),
		}).result();
		assert.equal(custom.stopReason, "stop", custom.errorMessage);
		assert.deepEqual(turns[2]!.payload.client_metadata, { caller: "value" });
		assert.equal(turns[2]!.turn, undefined);

		for (const selected of [direct, runtime.getModel(id, "working")!]) {
			turns.length = 0;
			const results = await Promise.all(["low", "high"].map((effort) => runtime.streamSimple(selected, context, {
				sessionId: "same-session",
				onPayload: async (payload) => {
					assert.ok(isObjectRecord(payload));
					return { ...payload, reasoning: { effort } };
				},
			}).result()));
			for (const result of results) assert.equal(result.stopReason, "stop", result.errorMessage);
			assert.equal(turns.length, 2);
			assert.notEqual(turns[0]!.turn, turns[1]!.turn);
			for (const { session, turn, payload } of turns) {
				assert.equal(session, "same-session");
				assert.ok(turn && isObjectRecord(payload.client_metadata) && isObjectRecord(payload.reasoning));
				assert.equal(payload.client_metadata["x-codex-turn-metadata"], turn);
				assert.equal(JSON.parse(turn).reasoning_effort, payload.reasoning.effort);
				assert.equal(payload.type, selected === direct ? undefined : "response.create");
			}
		}
	} finally {
		unregisterManagedProvider(pi, id);
		ws.close();
		server.close();
		await once(server, "close");
	}
});

test("真实 Pi：四协议代理前后端点、业务头、payload 和 SSE 结果一致", { skip: !realRuntime, timeout: 30_000 }, async () => {
	const captured: { url: string; headers: Record<string, unknown>; body: unknown }[] = [];
	const serverErrors: string[] = [];
	let api: ApiKind = "openai-completions";
	const server = createServer(async (req, res) => {
		try {
			let body = "";
			for await (const chunk of req) body += chunk;
			const headers = { ...req.headers };
			const url = String(headers["x-test-target-url"] ?? req.url);
			for (const name of ["x-test-target-url", "host", "connection", "proxy-connection", "content-length", "transfer-encoding"]) delete headers[name];
			captured.push({ url, headers, body: JSON.parse(body) });
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(sse(api));
		} catch (error) {
			res.destroy(error as Error);
		}
	});
	server.on("clientError", (error: any, socket) => {
		serverErrors.push(`${error.code}: ${error.message}\n${error.rawPacket?.toString()}`);
		socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const localUrl = `http://127.0.0.1:${(server.address() as any).port}`;
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (url.hostname === "127.0.0.1") return originalFetch(request);
		assert.ok(url.hostname.endsWith(".invalid") || url.hostname === "api.deepseek.com", `Unexpected network target: ${url.origin}`);
		const local = new Request(`${localUrl}${url.pathname}${url.search}`, request);
		local.headers.set("x-test-target-url", request.url);
		return originalFetch(local);
	};
	const runtime = await ModelRuntime.create({ credentials: emptyCredentials, modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
	const pi = { registerProvider: (native: any) => runtime.registerNativeProvider(native), unregisterProvider: (id: string) => runtime.unregisterProvider(id) } as any;
	try {
		for (api of ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"] as ApiKind[]) {
			const id = `wire-${api}`;
			const hostname = api === "openai-completions" ? "api.deepseek.com" : "gateway.invalid";
			const config = provider(api, `http://${hostname}/xxx`);
			if (api === "google-generative-ai") {
				config.models[0]!.id = "gemini-4-hydrogen";
				config.models[0]!.thinkingLevelMap = { off: null, minimal: null, xhigh: "xhigh", max: null };
			}
			const untouched = structuredClone(config);
			const results: unknown[] = [];
			for (const enabled of [false, true]) {
				await reconcileProvider(pi, id, { ...config, httpProxyEnabled: enabled, httpProxyUrl: localUrl });
				const model = runtime.getModel(id, config.models[0]!.id)!;
				assert.equal(model.baseUrl, config.baseUrl);
				const result = await runtime.streamSimple(model, context, { reasoning: api === "google-generative-ai" ? "xhigh" : "high", maxTokens: 12000 }).result();
				assert.equal(result.stopReason, "stop", `${api}, proxy=${enabled}: ${result.errorMessage}; ${serverErrors.join("\n")}`);
				assert.equal(result.content.filter((block: any) => block.type === "text").map((block: any) => block.text).join(""), "ok");
				results.push(captured.at(-1));
			}
			assert.deepEqual(config, untouched);
			assert.deepEqual(results[1], results[0], api);
			const request = captured.at(-1)!;
			assert.equal(request.headers["user-agent"], "wire-fixture");
			assert.equal(request.headers["x-test-client"], "user-value");
			const path = new URL(request.url).pathname;
			assert.ok(path.startsWith("/xxx/"), path);
			if (api === "google-generative-ai") {
				assert.ok(isObjectRecord(request.body));
				assert.ok(isObjectRecord(request.body.generationConfig));
				assert.ok(isObjectRecord(request.body.generationConfig.thinkingConfig));
				assert.equal(request.body.generationConfig.thinkingConfig.thinkingLevel, "XHIGH");
			}
			if (api === "anthropic-messages") {
				assert.equal(path, "/xxx/messages");
				assert.equal(request.headers["anthropic-beta"], "user-beta,interleaved-thinking-2025-05-14");
			}
			if (api === "openai-completions") {
				const body = request.body as any;
				assert.equal(body.messages[0].role, "system");
				assert.equal(body.max_tokens, 12000);
				assert.deepEqual(body.thinking, { type: "enabled" });
				assert.equal(body.store, undefined);
			}
			unregisterManagedProvider(pi, id);
		}
		api = "openai-responses";
		const codexId = "wire-codex-responses";
		const codexConfig = provider(api, "http://gateway.invalid/xxx");
		codexConfig.clientHeaderProfile = "codex-cli";
		codexConfig.customClientHeaders = {};
		await reconcileProvider(pi, codexId, codexConfig);
		const codexModel = runtime.getModel(codexId, codexConfig.models[0]!.id)!;
		const codexResult = await runtime.streamSimple(codexModel, context).result();
		assert.equal(codexResult.stopReason, "stop", codexResult.errorMessage);
		const codexRequest = captured.at(-1)!;
		assert.equal(codexRequest.headers.originator, "codex_cli_rs");
		assert.equal(codexRequest.headers["user-agent"], buildCodexUserAgent());
		assert.equal(codexRequest.headers["x-codex-exclude"], "tools,usage.attribution");
		assert.equal(codexRequest.headers["x-codex-exclude-stream-fields"], "delta.sequence_number,reasoning.added.encrypted_content");
		assert.equal(codexRequest.headers["x-codex-beta-features"], "remote_compaction_v2");
		const uuidV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
		assert.match(codexRequest.headers["session-id"], uuidV7);
		assert.match(codexRequest.headers["thread-id"], uuidV7);
		assert.equal(codexRequest.headers["x-codex-window-id"], `${codexRequest.headers["session-id"]}:0`);
		assert.equal(codexRequest.headers["x-client-request-id"], codexRequest.headers["thread-id"]);
		assert.equal(codexRequest.headers["thread-id"], codexRequest.headers["session-id"]);
		assert.ok(isObjectRecord(codexRequest.body) && isObjectRecord(codexRequest.body.client_metadata));
		assert.equal(codexRequest.body.client_metadata["x-codex-turn-metadata"], codexRequest.headers["x-codex-turn-metadata"]);
		unregisterManagedProvider(pi, codexId);
		assert.equal(captured.length, 9);

		for (api of ["openai-completions", "openai-responses"] as const) {
			const config = provider(api, localUrl);
			config.clientHeaderProfile = api === "openai-completions" ? "codex-cli" : "disabled";
			config.models[0]!.preferWebsockets = false;
			await reconcileProvider(pi, codexId, config);
			const selected = runtime.getModel(codexId, config.models[0]!.id)!;
			const result = await runtime.streamSimple(selected, context).result();
			assert.equal(result.stopReason, "stop", result.errorMessage);
			const { headers, body } = captured.at(-1)!;
			assert.equal(headers.originator, api === "openai-completions" ? "codex_cli_rs" : undefined);
			assert.equal(headers["x-codex-turn-metadata"], undefined);
			assert.ok(isObjectRecord(body));
			assert.equal(body.client_metadata, undefined);
			unregisterManagedProvider(pi, codexId);
		}
	} finally {
		globalThis.fetch = originalFetch;
		await closeLocalProxyServer();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});


test("Responses 兼容模式在正式终态事件后完成并取消未关闭上游", async () => {
	const upstreamCancelled = Promise.withResolvers<void>();
	const frames = splitResponsesSse("openai-responses");
	let index = 0;
	const upstream = new Response(new ReadableStream<Uint8Array>({
		pull(controller) {
			if (index < frames.length) controller.enqueue(new TextEncoder().encode(frames[index++]));
		},
		cancel() {
			upstreamCancelled.resolve();
		},
	}), { headers: { "content-type": "text/event-stream" } });
	const consume = (_model: unknown, _context: unknown, options: any) => ({
		result: async () => (await options.fetch("http://gateway.invalid/v1/responses")).text(),
	});
	const native = { id: "terminal-wire", name: "Wire fixture", api: "openai-responses", models: [], stream: consume, streamSimple: consume } as any;
	const runtime = { getAuth: async () => ({ auth: { headers: {} } }) } as any;
	const compatible = {
		...provider("openai-responses", "http://gateway.invalid/v1"),
		openAIResponsesStreamCompletionMode: "terminal-event" as const,
	};
	const transport = createProviderTransport(runtime, native, compatible);
	const output = await transport.streamSimple({ ...compatible.models[0], api: "openai-responses", baseUrl: compatible.baseUrl } as any, {} as any, { fetch: async () => upstream }).result();
	assert.match(output, /response\.completed/);
	await upstreamCancelled.promise;
});

test("Responses 标准模式仍等待上游流结束", async () => {
	const release = Promise.withResolvers<void>();
	const terminalSent = Promise.withResolvers<void>();
	const frames = splitResponsesSse("openai-responses");
	let index = 0;
	const upstream = new Response(new ReadableStream<Uint8Array>({
		async pull(controller) {
			if (index < frames.length) {
				controller.enqueue(new TextEncoder().encode(frames[index++]));
				if (index === frames.length) terminalSent.resolve();
				return;
			}
			await release.promise;
			controller.close();
		},
	}), { headers: { "content-type": "text/event-stream" } });
	const consume = (_model: unknown, _context: unknown, options: any) => ({
		result: async () => (await options.fetch("http://gateway.invalid/v1/responses")).text(),
	});
	const native = { id: "standard-wire", name: "Wire fixture", api: "openai-responses", models: [], stream: consume, streamSimple: consume } as any;
	const runtime = { getAuth: async () => ({ auth: { headers: {} } }) } as any;
	const standard = provider("openai-responses", "http://gateway.invalid/v1");
	const transport = createProviderTransport(runtime, native, standard);
	const pending = transport.streamSimple({ ...standard.models[0], api: "openai-responses", baseUrl: standard.baseUrl } as any, {} as any, { fetch: async () => upstream }).result();
	await terminalSent.promise;
	assert.equal(await Promise.race([pending.then(() => "done"), new Promise((resolve) => setTimeout(() => resolve("waiting"), 50))]), "waiting");
	release.resolve();
	assert.match(await pending, /response\.completed/);
});


test("真实 Pi：标准 Anthropic 原生可用，加载插件后独立端点和混合协议仍按 API 根地址发送", { skip: !realRuntime, timeout: 15_000 }, async () => {
	const directory = await mkdtemp(resolve(".test-native-wire-"));
	const modelsPath = join(directory, "models.json");
	const config = provider("anthropic-messages", "http://gateway.invalid/tenant/v1");
	config.models.push({ ...config.models[0]!, id: "custom-root", baseUrl: "http://gateway.invalid/xxx" });
	config.models.push({ ...provider("openai-completions", "unused").models[0]!, api: "openai-completions", baseUrl: "http://api.deepseek.com/independent" });
	const source = buildSynchronizedModelsDocument({ version: 2, providers: { "native-wire": config }, managedProviderIds: ["native-wire"], requestHeaderProfiles: {}, clientHeaderCaptures: {} }, { providers: {} });
	await writeFile(modelsPath, JSON.stringify(source));
	const urls: string[] = [];
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		urls.push(request.url);
		return new Response(sse(request.url.endsWith("/chat/completions") ? "openai-completions" : "anthropic-messages"), { headers: { "content-type": "text/event-stream" } });
	};
	try {
		const runtime = await ModelRuntime.create({ credentials: emptyCredentials, modelsPath, allowModelNetwork: false });
		const pi = { registerProvider: (native: any) => runtime.registerNativeProvider(native), unregisterProvider: (id: string) => runtime.unregisterProvider(id) } as any;
		const nativeModel = runtime.getModel("native-wire", config.models[0]!.id)!;
		assert.ok(nativeModel);
		assert.equal((await runtime.streamSimple(nativeModel, context as any).result()).stopReason, "stop");
		assert.equal(urls.at(-1), "http://gateway.invalid/tenant/v1/messages?beta=true");
		await reconcileProvider(pi, "native-wire", config);
		for (const model of config.models) {
			const selected = runtime.getModel("native-wire", model.id)!;
			assert.equal((await runtime.streamSimple(selected, context as any).result()).stopReason, "stop");
		}
		assert.deepEqual(urls.slice(1), ["http://gateway.invalid/tenant/v1/messages?beta=true", "http://gateway.invalid/xxx/messages?beta=true", "http://api.deepseek.com/independent/chat/completions"]);
		unregisterManagedProvider(pi, "native-wire");
		for (const api of ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"] as ApiKind[]) {
			for (const suffix of ["?tenant=a", "#fragment"]) {
				const invalid = provider(api, `http://gateway.invalid/v1${suffix}`);
				await reconcileProvider(pi, "invalid-wire", invalid);
				const result = await runtime.streamSimple(runtime.getModel("invalid-wire", invalid.models[0]!.id)!, context as any).result();
				assert.equal(result.stopReason, "error");
				assert.match(result.errorMessage!, /Base URL/);
			}
		}
		assert.equal(urls.length, 4, "无效 Base URL 不进入 fetch");
		unregisterManagedProvider(pi, "invalid-wire");
	} finally {
		globalThis.fetch = originalFetch;
		await rm(directory, { recursive: true, force: true });
	}
});

test("真实 Pi：四协议代理流可在结束前收到文本并取消，代理失败不会直连", { skip: !realRuntime, timeout: 20_000 }, async () => {
	let api: ApiKind = "openai-completions";
	let failProxy = false;
	let upstreamClosed = Promise.withResolvers<void>();
	const server = createServer(async (req, res) => {
		for await (const _ of req) {}
		res.on("close", () => upstreamClosed.resolve());
		if (failProxy) {
			res.writeHead(502, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: "proxy fixture failure" } }));
			return;
		}
		res.writeHead(200, { "content-type": "text/event-stream" });
		const frames = { "openai-completions": 1, "anthropic-messages": 3, "openai-responses": 4, "google-generative-ai": 1 };
		res.write(`${sse(api).split("\n\n").slice(0, frames[api]).join("\n\n")}\n\n`);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const proxyUrl = `http://127.0.0.1:${(server.address() as any).port}`;
	const originalFetch = globalThis.fetch;
	let directRequests = 0;
	globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		if (new URL(request.url).hostname === "127.0.0.1") return originalFetch(request);
		directRequests += 1;
		throw new Error("Unexpected direct request");
	};
	const runtime = await ModelRuntime.create({ credentials: emptyCredentials, modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
	const pi = { registerProvider: (native: any) => runtime.registerNativeProvider(native), unregisterProvider: (id: string) => runtime.unregisterProvider(id) } as any;
	try {
		for (api of ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"] as ApiKind[]) {
			const config = { ...provider(api, "http://gateway.invalid/xxx"), httpProxyEnabled: true, httpProxyUrl: proxyUrl };
			await reconcileProvider(pi, "cancel-wire", config);
			upstreamClosed = Promise.withResolvers<void>();
			const controller = new AbortController();
			const stream = runtime.streamSimple(runtime.getModel("cancel-wire", config.models[0]!.id)!, context as any, { signal: controller.signal });
			let receivedText = false;
			for await (const event of stream) {
				if (event.type === "text_delta") {
					receivedText = true;
					controller.abort();
					break;
				}
			}
			assert.equal(receivedText, true, api);
			assert.equal((await stream.result()).stopReason, "aborted", api);
			await upstreamClosed.promise;
			unregisterManagedProvider(pi, "cancel-wire");
		}
		failProxy = true;
		const config = { ...provider("openai-completions", "http://gateway.invalid/xxx"), httpProxyEnabled: true, httpProxyUrl: proxyUrl };
		await reconcileProvider(pi, "failure-wire", config);
		const result = await runtime.streamSimple(runtime.getModel("failure-wire", config.models[0]!.id)!, context as any, { signal: AbortSignal.timeout(5000) }).result();
		assert.equal(result.stopReason, "error", result.errorMessage);
		assert.match(result.errorMessage!, /proxy fixture failure|502/);
		assert.equal(directRequests, 0);
		unregisterManagedProvider(pi, "failure-wire");
	} finally {
		globalThis.fetch = originalFetch;
		await closeLocalProxyServer();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});
