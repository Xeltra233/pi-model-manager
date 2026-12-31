// pi-model-manager 主入口
//
// factory 阶段（pi 会等待）读取配置并注册模型 catalog，但不启动长生命周期本地代理。
// session_start 再激活完整 provider transport，session_shutdown 幂等关闭代理服务。
//
// models.json 是模型定义唯一来源；state.json 只保存请求头 profile、抓包缓存、service_tier 等插件私有元数据。
// 启动期通知用 session_start 事件 + ctx.ui.notify（factory 期没有 ctx）。
//
// 命令：/model-manager → TUI 面板

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatUnknownError } from "./common.ts";
import { DEFAULT_UI_LANGUAGE, joinLocalizedList, setUiLanguage, t } from "./i18n.ts";
import { readUiLanguage } from "./ui-language-settings.ts";
import { persistManagedConfiguration, recoverPendingConfigurationTransaction, migrateManagedEndpointConfiguration } from "./configuration-persistence.ts";
import { resetClaudeCodeMetadataSession } from "./claude-code-compat.ts";
import { resetCodexSessionIdentity } from "./presets/codex-client-identity.ts";
import { bindOpenCodeSession } from "./presets/opencode-client-identity.ts";
import {
	findAnthropicThinkingNormalizationTargets,
	findProvidersNeedingBaseUrlNormalization,
	findProvidersNeedingClientHeaderConvergence,
	normalizeAnthropicThinkingInDocument,
	normalizeProviderBaseUrlsInDocument,
} from "./state-document.ts";
import { readModelsJsonSnapshot } from "./models-json-manager.ts";
import { refreshModelConfiguration } from "./model-mutations.ts";
import { closeLocalProxyServer } from "./local-proxy-service.ts";
import { closeProviderSockets } from "./provider-transport.ts";
import { buildModelRequestHeaders, registerAllFromState, registerCatalogFromState } from "./provider-registrar.ts";
import { createRequestPipeline } from "./request-pipeline.ts";
import { createEmptyState, readState } from "./state-store.ts";
import { runDashboard } from "./tui/dashboard.ts";

interface StartupSummary {
	startupErrors: string[];
}

export default async function modelManagerExtension(pi: ExtensionAPI): Promise<void> {
	const summary: StartupSummary = { startupErrors: [] };
	setUiLanguage(DEFAULT_UI_LANGUAGE);
	try {
		setUiLanguage(await readUiLanguage());
	} catch (error) {
		summary.startupErrors.push(t("读取语言设置失败，已使用简体中文：{error}", { error: formatUnknownError(error) }));
	}

	let configurationBlocked = false;
	let migratedEndpointConfiguration = false;
	try {
		await recoverPendingConfigurationTransaction();
		migratedEndpointConfiguration = await migrateManagedEndpointConfiguration();
	} catch (error) {
		configurationBlocked = true;
		summary.startupErrors.push(t("恢复未完成配置事务失败：{error}（为避免读取半完成配置，本次暂不注册模型）", { error: formatUnknownError(error) }));
	}
	if (!configurationBlocked) {
		try {
			const stateForStartup = await readState().catch((error) => {
				summary.startupErrors.push(t("读取 models.json/state.json 失败：{error}（本次启动仅使用内存空配置，不覆盖原文件）", { error: formatUnknownError(error) }));
				return createEmptyState();
			});
			for (const warning of await registerCatalogFromState(pi, stateForStartup)) {
				summary.startupErrors.push(t("注册模型目录失败：{warning}", { warning }));
			}
		} catch (error) {
			summary.startupErrors.push(t("读取/注册模型配置失败：{error}", { error: formatUnknownError(error) }));
		}
	}

	// ---- 2. session_start 激活 transport 并汇报 ----
	let notified = false;
	const requestPipeline = createRequestPipeline();
	pi.on("session_start", async (event, ctx) => {
		resetClaudeCodeMetadataSession();
		resetCodexSessionIdentity();
		bindOpenCodeSession(pi, ctx, event.reason);
		const transportErrors: string[] = [];
		let migratedBaseUrlProviderIds: string[] = [];
		let alignedThinkingModelIds: string[] = [];
		try {
			if (configurationBlocked) {
				await recoverPendingConfigurationTransaction();
				migratedEndpointConfiguration = await migrateManagedEndpointConfiguration() || migratedEndpointConfiguration;
				configurationBlocked = false;
			}
			const currentState = await readState();
			for (const warning of await registerAllFromState(pi, currentState)) {
				transportErrors.push(t("激活模型接入失败：{warning}", { warning }));
			}
			// [喵喵喵]: 一次性补齐早期版本留在 models.json 里的半成品 baseUrl；
			// 归一化幂等，写完后后续启动检测不到差异，不会重复写盘。
			const staleBaseUrlProviderIds = findProvidersNeedingBaseUrlNormalization(currentState);
			if (staleBaseUrlProviderIds.length > 0) {
				await persistManagedConfiguration(ctx, (latest) => ({
					document: normalizeProviderBaseUrlsInDocument(latest, staleBaseUrlProviderIds),
					changedProviderIds: [...staleBaseUrlProviderIds],
					removedProviderIds: [],
				}));
				migratedBaseUrlProviderIds = staleBaseUrlProviderIds;
			}
			// [喵喵喵]: Claude 4.7+ 只接受 adaptive thinking，旧配置里缺失的 compat 会让上游回
			// 400（"requires adaptive thinking"）。这里按能力表补齐并写回 models.json。
			const thinkingTargets = findAnthropicThinkingNormalizationTargets(
				currentState,
				(await readModelsJsonSnapshot()).document,
			);
			if (thinkingTargets.length > 0) {
				const providerIds = thinkingTargets.map((target) => target.providerId);
				await persistManagedConfiguration(ctx, (latest) => ({
					document: normalizeAnthropicThinkingInDocument(latest, providerIds),
					changedProviderIds: providerIds,
					removedProviderIds: [],
				}));
				alignedThinkingModelIds = thinkingTargets.flatMap((target) =>
					target.modelIds.map((modelId) => `${target.providerId}/${modelId}`));
			}
			// [喵喵喵]: models.json 里冻结的 model.headers 会覆盖 profile 生成的请求头；
			// 插件升级后旧 Codex 指纹不能等用户重新保存，启动时自动收敛并刷新当前 runtime。
			const headerTargets = findProvidersNeedingClientHeaderConvergence(
				currentState,
				(await readModelsJsonSnapshot()).document,
				(provider, model) => ({
					headers: buildModelRequestHeaders(
						provider,
						model,
						currentState.requestHeaderProfiles,
						currentState.clientHeaderCaptures,
					),
				}),
			);
			if (headerTargets.length > 0) {
				const providerIds = headerTargets.map((target) => target.providerId);
				await persistManagedConfiguration(ctx, (latest) => ({
					document: latest,
					changedProviderIds: providerIds,
					removedProviderIds: [],
				}));
				const refreshedState = await readState();
				for (const warning of await registerAllFromState(pi, refreshedState)) {
					transportErrors.push(t("激活模型接入失败：{warning}", { warning }));
				}
			}
		} catch (error) {
			configurationBlocked = true;
			transportErrors.push(t("恢复、读取或激活模型配置失败：{error}", { error: formatUnknownError(error) }));
		}

		if (event.reason === "startup" && !notified) {
			notified = true;
			for (const error of summary.startupErrors) {
				ctx.ui.notify(`[pi-model-manager] ${error}`, "error");
			}
		}
		for (const error of transportErrors) {
			ctx.ui.notify(`[pi-model-manager] ${error}`, "error");
		}
		if (migratedEndpointConfiguration) {
			ctx.ui.notify(t("[pi-model-manager] 已升级端点配置；迁移前快照保存在插件配置目录的 base-url-v5-*.json"), "info");
			migratedEndpointConfiguration = false;
		}
		if (migratedBaseUrlProviderIds.length > 0) {
			ctx.ui.notify(
				t("[pi-model-manager] 已规范化 {count} 个接入的 API 根地址（{providerIds}）", {
					count: migratedBaseUrlProviderIds.length,
					providerIds: joinLocalizedList(migratedBaseUrlProviderIds),
				}),
				"info",
			);
		}
		if (alignedThinkingModelIds.length > 0) {
			ctx.ui.notify(
				t("[pi-model-manager] 已把 {count} 个模型的 thinking 协议对齐到上游要求（{modelIds}）", {
					count: alignedThinkingModelIds.length,
					modelIds: joinLocalizedList(alignedThinkingModelIds),
				}),
				"info",
			);
		}
	});

	pi.on("before_provider_request", async (event, ctx) => requestPipeline.transform(event.payload, ctx));
	pi.on("session_shutdown", async () => {
		closeProviderSockets();
		await closeLocalProxyServer();
	});

	// ---- 3. 命令：/model-manager → TUI 面板 ----
	pi.registerCommand("model-manager", {
		description: t("模型接入与请求配置 / Model and provider settings"),
		handler: async (args, ctx) => {
			if (args.trim().toLowerCase() === "refresh") {
				await refreshModelConfiguration(pi, ctx);
				return;
			}
			if (ctx.mode !== "tui") {
				ctx.ui.notify(t("/model-manager 需要 TUI 交互模式"), "error");
				return;
			}
			await runDashboard(pi, ctx);
		},
	});
}
