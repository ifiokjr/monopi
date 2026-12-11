/* C8 ignore file */
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";

import type {
	AdaptiveRoutingMode,
	AdaptiveRoutingState,
	NormalizedRouteCandidate,
	ProviderUsageState,
	QuotaFailoverAction,
	QuotaFailoverConfig,
	RouteDecision,
	RouteFeedbackCategory,
	RouteLock,
	RouteThinkingLevel,
} from "./types.js";

import { classifyPrompt } from "./classifier.js";
import { readAdaptiveRoutingConfig } from "./config.js";
import { inspectDelegatedSelection } from "./delegated-runtime.js";
import { decideRoute } from "./engine.js";
import { matchesModelRef, normalizeRouteCandidates } from "./normalize.js";
import { deriveMirrorSets, resolveQuotaFailover } from "./quota-failover.js";
import { captureRoutedDefaults, restoreRoutedDefaults, type RoutedDefaultsSnapshot } from "./settings-defaults.js";
import { flushAdaptiveRoutingState, readAdaptiveRoutingState, writeAdaptiveRoutingState } from "./state.js";
import {
	appendTelemetryEvent,
	computeStats,
	createDecisionId,
	createFeedbackEvent,
	createQuotaFailoverEvent,
	formatStats,
	hashPrompt,
	readTelemetryEvents,
} from "./telemetry.js";

const STATUS_KEY = "adaptive-routing";
const STARTUP_STATE_REFRESH_DELAY_MS = 250;

interface RuntimeState {
	state: AdaptiveRoutingState;
	usage?: ProviderUsageState;
	lastDecision?: RouteDecision;
	lastDecisionPromptHash?: string;
	lastDecisionTurnCount: number;
	lastDecisionOverridden: boolean;
	lastDecisionStartedAt?: number;
	applyingRoute: boolean;
	/** Last applied quota-failover switch, for status display. */
	lastFailover?: { from: string; to: string; at: number };
	/** Dedupe key for shadow-mode failover suggestions. */
	failoverNoticeKey?: string;
	/**
	 * Model the user selected outside routing, pinned for this process only.
	 *
	 * Kept out of the persisted state on purpose: `state.json` is shared by every running
	 * session, so persisting a pick made in one session would silently pin the model in
	 * the others.
	 */
	sessionPin?: RouteLock;
}

/**
 * The lock governing this session.
 *
 * `/route lock` persists a lock, while a manual model selection pins one for this process
 * only. Whichever happened most recently wins, so a manual pick can override an older
 * `/route lock` instead of being fought over on every turn.
 */
function getEffectiveLock(current: RuntimeState): RouteLock | undefined {
	const persisted = current.state.lock;
	const pinned = current.sessionPin;
	if (!persisted) {
		return pinned;
	}
	if (!pinned) {
		return persisted;
	}
	return pinned.setAt >= persisted.setAt ? pinned : persisted;
}

export default function adaptiveRoutingExtension(pi: ExtensionAPI) {
	const runtime: RuntimeState = {
		applyingRoute: false,
		lastDecision: undefined,
		lastDecisionOverridden: false,
		lastDecisionPromptHash: undefined,
		lastDecisionStartedAt: undefined,
		lastDecisionTurnCount: 0,
		lastFailover: undefined,
		failoverNoticeKey: undefined,
		sessionPin: undefined,
		state: readAdaptiveRoutingState(),
		usage: undefined,
	};

	function persistState(): void {
		writeAdaptiveRoutingState({
			...runtime.state,
			lastDecision: runtime.lastDecision,
		});
	}

	function getEffectiveMode(): AdaptiveRoutingMode {
		const config = readAdaptiveRoutingConfig();
		return runtime.state.mode ?? config.mode;
	}

	/**
	 * Pin a model the user selected outside adaptive routing.
	 *
	 * Route decisions run at the start of every turn, so a model chosen from the model
	 * picker (or by another extension, such as a prompt mode) would otherwise be replaced
	 * on the very next prompt. The pin is held in memory for this process and applied as a
	 * `RouteLock` for subsequent decisions, so `/route unlock` (or a restart) resumes
	 * automatic routing.
	 *
	 * Only `auto` mode is pinned: `shadow` never applies a decision, and `off` does not route.
	 */
	function pinManualSelection(
		event: { model: { provider: string; id: string }; source?: string },
		ctx: ExtensionContext,
	): void {
		if (getEffectiveMode() !== "auto" || event.source === "restore") {
			return;
		}
		const fullId = `${event.model.provider}/${event.model.id}`;
		if (runtime.sessionPin && matchesModelRef(runtime.sessionPin.model, { fullId, modelId: event.model.id })) {
			return;
		}

		const thinking = pi.getThinkingLevel() as RouteThinkingLevel;
		runtime.sessionPin = { model: fullId, setAt: Date.now(), thinking };

		appendTelemetryEvent(readAdaptiveRoutingConfig().telemetry, {
			decisionId: runtime.lastDecision?.id,
			from: {
				model: runtime.lastDecision?.selectedModel ?? "unknown",
				thinking: runtime.lastDecision?.selectedThinking ?? "off",
			},
			reason: "manual",
			timestamp: Date.now(),
			to: { model: fullId, thinking },
			type: "route_override",
		});
		runtime.lastDecisionOverridden = true;
		ctx.ui.notify(
			`Adaptive routing pinned to ${fullId} · ${thinking}. Run /route unlock to resume automatic routing.`,
			"info",
		);
	}

	function currentRouteLabel(): string | undefined {
		const mode = getEffectiveMode();
		if (mode === "off") {
			return undefined;
		}
		const lock = getEffectiveLock(runtime);
		const lockLabel = lock ? ` 🔒 ${lock.model}:${lock.thinking}` : "";
		const failoverLabel = runtime.lastFailover ? ` ⟲ ${runtime.lastFailover.to}` : "";
		const decision = runtime.lastDecision;
		return decision
			? `${mode} → ${decision.selectedModel}:${decision.selectedThinking}${failoverLabel}${lockLabel}`
			: `${mode}${failoverLabel}${lockLabel}`;
	}

	function updateStatus(ctx: ExtensionContext): void {
		ctx.ui.setStatus(STATUS_KEY, currentRouteLabel());
	}

	function refreshUsageSnapshot(): void {
		pi.events.emit("usage:query", undefined);
	}

	pi.events.on("usage:limits", (payload: unknown) => {
		const providerPayload =
			payload && typeof payload === "object" && "providers" in payload
				? ((payload as { providers?: unknown }).providers as Record<string, unknown> | undefined)
				: undefined;
		const providers: ProviderUsageState["providers"] = {};
		if (providerPayload && typeof providerPayload === "object") {
			for (const [provider, value] of Object.entries(providerPayload)) {
				providers[provider] = extractProviderQuota(value);
			}
		}
		runtime.usage = {
			perModel:
				payload && typeof payload === "object" && typeof (payload as { perModel?: unknown }).perModel === "object"
					? ((payload as { perModel: Record<string, unknown> }).perModel ?? undefined)
					: undefined,
			perSource:
				payload && typeof payload === "object" && typeof (payload as { perSource?: unknown }).perSource === "object"
					? ((payload as { perSource: Record<string, unknown> }).perSource ?? undefined)
					: undefined,
			providers,
			rolling30dCost:
				payload &&
				typeof payload === "object" &&
				typeof (payload as { rolling30dCost?: unknown }).rolling30dCost === "number"
					? ((payload as { rolling30dCost: number }).rolling30dCost ?? undefined)
					: undefined,
			sessionCost:
				payload && typeof payload === "object" && typeof (payload as { sessionCost?: unknown }).sessionCost === "number"
					? ((payload as { sessionCost: number }).sessionCost ?? undefined)
					: undefined,
			updatedAt: Date.now(),
		};
	});

	let startupRefreshTimer: ReturnType<typeof setTimeout> | undefined;
	const cancelStartupRefresh = () => {
		if (!startupRefreshTimer) {
			return;
		}
		clearTimeout(startupRefreshTimer);
		startupRefreshTimer = undefined;
	};
	const refreshRuntimeState = (ctx: ExtensionContext) => {
		cancelStartupRefresh();
		runtime.state = readAdaptiveRoutingState();
		refreshUsageSnapshot();
		updateStatus(ctx);
	};

	pi.on("session_start", async (_event, ctx) => {
		// pi rebuilds extension factories per session runtime, so a fresh closure already
		// starts unpinned. Clearing here keeps that explicit and survives any future
		// session replacement that reuses this closure.
		runtime.sessionPin = undefined;
		cancelStartupRefresh();
		startupRefreshTimer = setTimeout(() => {
			startupRefreshTimer = undefined;
			refreshRuntimeState(ctx);
		}, STARTUP_STATE_REFRESH_DELAY_MS);
		startupRefreshTimer.unref?.();
	});

	pi.on("session_shutdown", async () => {
		runtime.sessionPin = undefined;
		runtime.lastFailover = undefined;
		cancelStartupRefresh();
	});

	pi.on("model_select", async (event, ctx) => {
		if (!runtime.applyingRoute) {
			runtime.lastFailover = undefined;
			// Any model change made outside routing is the user's explicit choice — including
			// the first pick of a session, before any route decision exists. Pin it so the next
			// route decision cannot silently swap it back out from under them.
			pinManualSelection(event, ctx);
		}
		updateStatus(ctx);
	});

	pi.on("agent_end", async (_event, _ctx) => {
		const startedAt = runtime.lastDecisionStartedAt;
		if (!runtime.lastDecision?.id || startedAt === undefined) {
			return;
		}
		const now = Date.now();
		appendTelemetryEvent(readAdaptiveRoutingConfig().telemetry, {
			completed: true,
			decisionId: runtime.lastDecision.id,
			durationMs: Math.max(0, now - startedAt),
			selectedModel: runtime.lastDecision.selectedModel,
			timestamp: now,
			turnCount: runtime.lastDecisionTurnCount,
			type: "route_outcome",
			userOverrideOccurred: runtime.lastDecisionOverridden,
		});
		runtime.lastDecisionStartedAt = undefined;
	});

	pi.on("turn_end", async () => {
		runtime.lastDecisionTurnCount += 1;
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (event.messageType !== "user") {
			return;
		}

		const config = readAdaptiveRoutingConfig();
		runtime.state = readAdaptiveRoutingState();
		const mode = runtime.state.mode ?? config.mode;
		if (mode === "off") {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}

		refreshUsageSnapshot();
		const availableModels = ctx.modelRegistry.getAvailable();
		const candidates = normalizeRouteCandidates(availableModels).filter(
			(candidate) => !config.models.excluded.some((entry) => entry === candidate.fullId || entry === candidate.modelId),
		);
		if (candidates.length === 0) {
			ctx.ui.setStatus(STATUS_KEY, `${mode} → no eligible models`);
			return;
		}

		const currentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
		const currentThinking = pi.getThinkingLevel() as RouteThinkingLevel;

		// A session pin is authoritative when it is the effective lock: skip classification and
		// scoring entirely so nothing can route away from it, even if config excludes it from
		// candidates. Any other lock (a newer `/route lock`) still goes through `decideRoute`.
		const pin = runtime.sessionPin;
		const pinnedModel =
			pin &&
			getEffectiveLock(runtime) === pin &&
			currentModel &&
			matchesModelRef(pin.model, { fullId: currentModel, modelId: ctx.model?.id ?? "" })
				? pin.model
				: undefined;

		let decision: RouteDecision | undefined;
		if (pinnedModel) {
			decision = {
				explanation: {
					codes: ["manual_lock_applied"],
					summary: `pinned to ${pinnedModel} · ${currentThinking}`,
				},
				fallbacks: [],
				selectedModel: pinnedModel,
				selectedThinking: currentThinking,
			};
		} else {
			const classification = await classifyPrompt(event.prompt, config, ctx, candidates);
			decision = decideRoute({
				candidates,
				classification,
				config,
				currentModel,
				currentThinking,
				lock: getEffectiveLock(runtime),
				usage: runtime.usage,
			});
			if (!decision) {
				// patch-coverage-ignore -- unreachable: candidates is non-empty here, so decideRoute always selects.
				ctx.ui.setStatus(STATUS_KEY, `${mode} → no route`);
				return;
			}
			decision.explanation.classification = classification;
		}

		decision.id = createDecisionId();
		runtime.lastDecision = decision;
		runtime.lastDecisionPromptHash = hashPrompt(event.prompt);
		runtime.lastDecisionTurnCount = 0;
		runtime.lastDecisionOverridden = false;
		runtime.lastDecisionStartedAt = Date.now();
		runtime.state.lastDecision = decision;
		persistState();

		appendTelemetryEvent(config.telemetry, {
			candidates: decision.explanation.candidates,
			classifier: decision.explanation.classification,
			decisionId: decision.id,
			explanationCodes: decision.explanation.codes,
			fallbacks: decision.fallbacks,
			mode,
			promptHash: runtime.lastDecisionPromptHash,
			quota: decision.explanation.quota,
			selected: {
				model: decision.selectedModel,
				thinking: decision.selectedThinking,
			},
			timestamp: Date.now(),
			type: "route_decision",
		});

		if (mode === "shadow") {
			if (currentModel && (currentModel !== decision.selectedModel || currentThinking !== decision.selectedThinking)) {
				appendTelemetryEvent(config.telemetry, {
					actual: {
						model: currentModel,
						thinking: currentThinking,
					},
					decisionId: decision.id,
					promptHash: runtime.lastDecisionPromptHash,
					suggested: {
						model: decision.selectedModel,
						thinking: decision.selectedThinking,
					},
					timestamp: Date.now(),
					type: "route_shadow_disagreement",
				});
			}
			ctx.ui.notify(`Adaptive route suggestion: ${decision.selectedModel} · ${decision.selectedThinking}`, "info");
			await applyQuotaFailover(pi, ctx, currentModel ?? decision.selectedModel, candidates, mode, runtime);
			updateStatus(ctx);
			return;
		}

		await applyDecision(pi, ctx, decision, candidates, runtime);
		await applyQuotaFailover(pi, ctx, decision.selectedModel, candidates, mode, runtime);
		updateStatus(ctx);
	});

	const routeCommand = {
		description:
			"Adaptive routing controls: /route [status|on|off|shadow|auto|explain|failover|assignments|delegated|why|lock|unlock|refresh|feedback|stats] and /route:<subcommand> aliases",
		async handler(args: string, ctx: ExtensionCommandContext) {
			const command = args.trim();
			const [head, ...rest] = command.split(/\s+/).filter(Boolean);
			const subcommand = (head ?? "status").toLowerCase();
			runtime.state = readAdaptiveRoutingState();

			switch (subcommand) {
				case "on":
				case "auto": {
					runtime.state.mode = "auto";
					persistState();
					flushAdaptiveRoutingState();
					updateStatus(ctx);
					ctx.ui.notify("Adaptive routing set to auto mode.", "info");
					return;
				}
				case "off": {
					runtime.state.mode = "off";
					persistState();
					flushAdaptiveRoutingState();
					updateStatus(ctx);
					ctx.ui.notify("Adaptive routing disabled.", "warning");
					return;
				}
				case "shadow": {
					runtime.state.mode = "shadow";
					persistState();
					flushAdaptiveRoutingState();
					updateStatus(ctx);
					ctx.ui.notify("Adaptive routing set to shadow mode.", "info");
					return;
				}
				case "lock": {
					if (!ctx.model) {
						ctx.ui.notify("No active model to lock.", "warning");
						return;
					}
					runtime.state.lock = {
						model: `${ctx.model.provider}/${ctx.model.id}`,
						setAt: Date.now(),
						thinking: pi.getThinkingLevel() as RouteThinkingLevel,
					};
					runtime.sessionPin = undefined;
					persistState();
					flushAdaptiveRoutingState();
					updateStatus(ctx);
					ctx.ui.notify(
						`Adaptive routing locked to ${runtime.state.lock.model}:${runtime.state.lock.thinking}.`,
						"info",
					);
					return;
				}
				case "unlock": {
					runtime.state.lock = undefined;
					runtime.sessionPin = undefined;
					persistState();
					flushAdaptiveRoutingState();
					updateStatus(ctx);
					ctx.ui.notify("Adaptive routing lock cleared.", "info");
					return;
				}
				case "refresh": {
					refreshUsageSnapshot();
					runtime.state = readAdaptiveRoutingState();
					ctx.ui.notify("Adaptive routing config and usage refreshed.", "info");
					updateStatus(ctx);
					return;
				}
				case "feedback": {
					const category = normalizeFeedbackCategory(rest[0]);
					if (!category) {
						ctx.ui.notify(
							"Usage: /route feedback <good|bad|wrong-intent|overkill|underpowered|wrong-provider|wrong-thinking>",
							"warning",
						);
						return;
					}
					appendTelemetryEvent(
						readAdaptiveRoutingConfig().telemetry,
						createFeedbackEvent(runtime.lastDecision, category),
					);
					ctx.ui.notify(`Recorded route feedback: ${category}.`, "info");
					return;
				}
				case "stats": {
					await openOverlay(ctx, formatStats(computeStats(readTelemetryEvents())));
					return;
				}
				case "assignments":
				case "delegated": {
					await openOverlay(ctx, buildDelegatedAssignmentLines(readAdaptiveRoutingConfig(), ctx, runtime.usage));
					return;
				}
				case "why": {
					await openOverlay(ctx, buildDelegatedWhyLines(readAdaptiveRoutingConfig(), ctx, rest));
					return;
				}
				case "failover": {
					await openOverlay(ctx, buildQuotaFailoverLines(readAdaptiveRoutingConfig(), ctx, runtime));
					return;
				}
				case "explain": {
					await openOverlay(ctx, buildExplanationLines(runtime.lastDecision, runtime.usage));
					return;
				}
				default: {
					ctx.ui.notify(buildStatusLine(runtime.state, runtime.lastDecision, getEffectiveMode()), "info");
				}
			}
		},
	};

	pi.registerCommand("route", routeCommand);

	const routeAliases: {
		name: string;
		subcommand: string;
		description: string;
	}[] = [
		{
			description: "Show the current adaptive routing status.",
			name: "route status",
			subcommand: "status",
		},
		{
			description: "Enable adaptive routing auto mode.",
			name: "route on",
			subcommand: "on",
		},
		{
			description: "Enable adaptive routing auto mode.",
			name: "route auto",
			subcommand: "auto",
		},
		{
			description: "Disable adaptive routing.",
			name: "route off",
			subcommand: "off",
		},
		{
			description: "Suggest route decisions without changing the active model.",
			name: "route shadow",
			subcommand: "shadow",
		},
		{
			description: "Explain the latest adaptive route decision.",
			name: "route explain",
			subcommand: "explain",
		},
		{
			description: "Show quota failover mirror sets and the current failover decision.",
			name: "route failover",
			subcommand: "failover",
		},
		{
			description: "Show delegated routing assignments.",
			name: "route assignments",
			subcommand: "assignments",
		},
		{
			description: "Show delegated routing assignments.",
			name: "route delegated",
			subcommand: "delegated",
		},
		{
			description: "Inspect why a delegated model was chosen.",
			name: "route why",
			subcommand: "why",
		},
		{
			description: "Lock routing to the current model and thinking level.",
			name: "route lock",
			subcommand: "lock",
		},
		{
			description: "Clear the adaptive routing lock.",
			name: "route unlock",
			subcommand: "unlock",
		},
		{
			description: "Refresh routing config and usage snapshots.",
			name: "route refresh",
			subcommand: "refresh",
		},
		{
			description: "Record feedback for the last adaptive routing decision.",
			name: "route feedback",
			subcommand: "feedback",
		},
		{
			description: "Show adaptive routing telemetry stats.",
			name: "route stats",
			subcommand: "stats",
		},
	];

	for (const alias of routeAliases) {
		pi.registerCommand(alias.name, {
			description: alias.description,
			handler: (args: string, ctx: ExtensionCommandContext) =>
				routeCommand.handler(args ? `${alias.subcommand} ${args}` : alias.subcommand, ctx),
		});
	}
}

/**
 * Announce a routed model switch window on the shared extension event bus.
 *
 * Other extensions (such as prompt-modes) observe `model_select` but cannot see
 * `applyingRoute`, so without this signal every routed switch looks like a manual model
 * change. The window must wrap the awaited `pi.setModel()` call: pi emits `model_select`
 * synchronously inside it.
 */
function emitRoutingSwitch(pi: ExtensionAPI, active: boolean): void {
	pi.events.emit("routing:applying", { active });
}

async function applyDecision(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	decision: RouteDecision,
	candidates: ReturnType<typeof normalizeRouteCandidates>,
	runtime: RuntimeState,
): Promise<void> {
	const currentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
	const currentThinking = pi.getThinkingLevel() as RouteThinkingLevel;
	if (currentModel === decision.selectedModel && currentThinking === decision.selectedThinking) {
		return;
	}

	const target = candidates.find((candidate) => candidate.fullId === decision.selectedModel);
	if (!target) {
		ctx.ui.notify(`Adaptive route target unavailable: ${decision.selectedModel}`, "warning");
		return;
	}

	runtime.applyingRoute = true;
	emitRoutingSwitch(pi, true);
	let savedDefaults: RoutedDefaultsSnapshot | undefined;
	try {
		savedDefaults = captureRoutedDefaults();
		if (currentModel !== decision.selectedModel) {
			const ok = await pi.setModel(target.model);
			if (!ok) {
				ctx.ui.notify(`Failed to switch to ${decision.selectedModel}.`, "error");
				return;
			}
		}
		if (currentThinking !== decision.selectedThinking) {
			pi.setThinkingLevel(decision.selectedThinking);
		}
		ctx.ui.notify(`Adaptive route applied: ${decision.selectedModel} · ${decision.selectedThinking}`, "info");
	} finally {
		// pi persists the routed pick into the user's global startup defaults on every
		// switch; put the configured defaults back so routing stays per-session.
		await restoreRoutedDefaults(savedDefaults);
		runtime.applyingRoute = false;
		emitRoutingSwitch(pi, false);
	}
}

function formatPctLeft(pct: number | undefined): string {
	return typeof pct === "number" ? `${Math.round(pct * 10) / 10}% left` : "quota unknown";
}

function describeFailoverSwitch(action: Extract<QuotaFailoverAction, { type: "switch" }>): string {
	const fromWindow = action.windowLabel ? ` ${action.windowLabel}` : "";
	if (action.reason === "return-home") {
		return `${action.from} recovered (${formatPctLeft(action.toRemainingPct)}) → returning to ${action.to}`;
	}
	return `${action.from}${fromWindow} at ${formatPctLeft(action.fromRemainingPct)} → ${action.to} (${formatPctLeft(action.toRemainingPct)})`;
}

async function applyQuotaFailover(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	effectiveFullId: string,
	candidates: NormalizedRouteCandidate[],
	mode: AdaptiveRoutingMode,
	runtime: RuntimeState,
): Promise<void> {
	const config = readAdaptiveRoutingConfig();
	const failoverConfig = config.quotaFailover;
	if (!failoverConfig.enabled || !runtime.usage) {
		return;
	}

	const action = resolveQuotaFailover({
		config: failoverConfig,
		currentFullId: effectiveFullId,
		locked: Boolean(getEffectiveLock(runtime)),
		now: Date.now(),
		quota: runtime.usage.providers,
		sets: deriveMirrorSets(candidates, failoverConfig),
	});

	if (action.type === "keep") {
		if (action.reason === "healthy" || action.reason === "no-set") {
			runtime.failoverNoticeKey = undefined;
			runtime.lastFailover = undefined;
		}
		return;
	}

	const noticeKey = `${action.from}->${action.to}:${action.reason}`;
	if (mode === "shadow") {
		if (runtime.failoverNoticeKey !== noticeKey) {
			runtime.failoverNoticeKey = noticeKey;
			ctx.ui.notify(`Quota failover suggestion: ${describeFailoverSwitch(action)}`, "info");
			appendTelemetryEvent(config.telemetry, createQuotaFailoverEvent(action, false));
		}
		return;
	}

	const target = candidates.find((candidate) => candidate.fullId === action.to);

	runtime.applyingRoute = true;
	emitRoutingSwitch(pi, true);
	let savedDefaults: RoutedDefaultsSnapshot | undefined;
	try {
		savedDefaults = captureRoutedDefaults();
		const ok = target ? await pi.setModel(target.model) : false;
		if (!ok) {
			ctx.ui.notify(`Failed to switch to ${action.to}.`, "error");
			return;
		}
		runtime.lastFailover = { at: Date.now(), from: action.from, to: action.to };
		runtime.failoverNoticeKey = undefined;
		ctx.ui.notify(`Quota failover: ${describeFailoverSwitch(action)}`, "info");
		appendTelemetryEvent(config.telemetry, createQuotaFailoverEvent(action, true));
	} finally {
		// A failover switch must not become the user's startup model either.
		await restoreRoutedDefaults(savedDefaults);
		runtime.applyingRoute = false;
		emitRoutingSwitch(pi, false);
	}
}

/**
 * Summarize one provider's `usage:limits` entry.
 *
 * Reads the usage-tracker's `ProviderRateLimits` shape: `windows[].percentLeft`
 * plus `probedAt`. `remainingPct` is the most-constrained window, with its label.
 */
function extractProviderQuota(value: unknown): ProviderUsageState["providers"][string] {
	if (!value || typeof value !== "object") {
		return { confidence: "unknown" };
	}
	const typed = value as { windows?: unknown[]; stale?: unknown; probedAt?: unknown };
	if (!Array.isArray(typed.windows) || typed.windows.length === 0) {
		return { confidence: typed.stale ? "estimated" : "unknown" };
	}

	let minPct = Number.POSITIVE_INFINITY;
	let windowLabel: string | undefined;
	for (const window of typed.windows) {
		if (!window || typeof window !== "object") {
			continue;
		}
		const entry = window as { percentLeft?: unknown; label?: unknown };
		const pct = typeof entry.percentLeft === "number" ? entry.percentLeft : Number(entry.percentLeft);
		if (!Number.isFinite(pct)) {
			continue;
		}
		if (pct < minPct) {
			minPct = pct;
			windowLabel = typeof entry.label === "string" ? entry.label : windowLabel;
		}
	}
	if (!Number.isFinite(minPct)) {
		return { confidence: "unknown" };
	}
	return {
		confidence: "authoritative",
		probedAt: typeof typed.probedAt === "number" ? typed.probedAt : undefined,
		remainingPct: minPct,
		windowLabel,
	};
}

function normalizeFeedbackCategory(value: string | undefined): RouteFeedbackCategory | undefined {
	switch ((value ?? "").toLowerCase()) {
		case "good":
		case "bad":
		case "wrong-intent":
		case "overkill":
		case "underpowered":
		case "wrong-provider":
		case "wrong-thinking": {
			return value?.toLowerCase() as RouteFeedbackCategory;
		}
		default: {
			return undefined;
		}
	}
}

function buildQuotaFailoverLines(
	config: ReturnType<typeof readAdaptiveRoutingConfig>,
	ctx: ExtensionCommandContext,
	runtime: RuntimeState,
): string[] {
	const failover = config.quotaFailover;
	const lines: string[] = [];
	if (!failover.enabled) {
		lines.push("Quota failover: disabled (set quotaFailover.enabled=true in config.json)");
		return lines;
	}

	lines.push(
		`Quota failover: switch ≤${failover.switchBelowPct}% · mirror ≥${failover.requireMirrorAbovePct}% · returnHome ${failover.returnHome ? "on" : "off"} · unknown ${failover.onUnknownQuota} · stale ≤${failover.staleAfterMinutes}m${failover.autoMirror ? " · autoMirror on" : ""}`,
	);

	const currentFullId = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
	const candidates = normalizeRouteCandidates(ctx.modelRegistry.getAvailable());
	const sets = deriveMirrorSets(candidates, failover);
	if (sets.length === 0) {
		lines.push("No mirror sets resolved from the available models.");
		return lines;
	}

	const providers = runtime.usage?.providers ?? {};
	for (const [index, set] of sets.entries()) {
		const origin = set.explicit ? "config" : "auto";
		const home = set.home ? ` · home ${set.home}` : "";
		lines.push(``);
		lines.push(`Set ${index + 1} (${origin}${home}):`);
		for (const member of set.members) {
			const provider = member.slice(0, member.indexOf("/")) || member;
			const quota = providers[provider];
			const pct =
				typeof quota?.remainingPct === "number" ? `${Math.round(quota.remainingPct * 10) / 10}% left` : "quota unknown";
			const window = quota?.windowLabel ? ` · ${quota.windowLabel}` : "";
			const active = currentFullId === member ? " ← active" : "";
			lines.push(`  • ${member} — ${pct}${window}${active}`);
		}
	}

	if (currentFullId) {
		const action = resolveQuotaFailover({
			config: failover,
			currentFullId,
			locked: Boolean(getEffectiveLock(runtime)),
			now: Date.now(),
			quota: providers,
			sets,
		});
		const summary =
			action.type === "switch"
				? `switch → ${action.to} (${action.reason})`
				: `keep (${action.reason}${action.reason === "locked" ? " — the model is locked or manually pinned" : ""})`;
		lines.push(``);
		lines.push(`Decision now: ${summary}`);
	}
	return lines;
}

function buildStatusLine(
	state: AdaptiveRoutingState,
	decision: RouteDecision | undefined,
	mode: AdaptiveRoutingMode,
): string {
	const parts = [`mode=${mode}`];
	if (state.lock) {
		parts.push(`lock=${state.lock.model}:${state.lock.thinking}`);
	}
	if (decision) {
		parts.push(`last=${decision.selectedModel}:${decision.selectedThinking}`);
	}
	return `adaptive routing · ${parts.join(" · ")}`;
}

function buildExplanationLines(decision: RouteDecision | undefined, usage: ProviderUsageState | undefined): string[] {
	if (!decision) {
		return ["Adaptive Routing", "No route decision recorded yet."];
	}
	const lines = [
		"Adaptive Routing",
		`Selected: ${decision.selectedModel}`,
		`Thinking: ${decision.selectedThinking}`,
		`Summary: ${decision.explanation.summary}`,
		`Codes: ${decision.explanation.codes.join(", ") || "none"}`,
	];
	if (decision.explanation.classification) {
		const c = decision.explanation.classification;
		lines.push(`Intent: ${c.intent} · complexity ${c.complexity} · tier ${c.recommendedTier}`);
		lines.push(`Thinking recommendation: ${c.recommendedThinking} · confidence ${Math.round(c.confidence * 100)}%`);
		lines.push(`Classifier: ${c.classifierMode}${c.classifierModel ? ` (${c.classifierModel})` : ""}`);
		lines.push(`Reason: ${c.reason}`);
	}
	if (decision.fallbacks.length > 0) {
		lines.push(`Fallbacks: ${decision.fallbacks.join(" → ")}`);
	}
	if (decision.explanation.candidates?.length) {
		lines.push("Top candidates:");
		for (const candidate of decision.explanation.candidates) {
			lines.push(`  - ${candidate.model} (${candidate.score.toFixed(1)}) [${candidate.reasons.join(", ")}]`);
		}
	}
	if (usage && Object.keys(usage.providers).length > 0) {
		lines.push("Quota snapshot:");
		for (const [provider, state] of Object.entries(usage.providers)) {
			lines.push(`  - ${provider}: ${state.remainingPct ?? "?"}% · ${state.confidence}`);
		}
	}
	lines.push("Press q, esc, space, or enter to close.");
	return lines;
}

function buildDelegatedAssignmentLines(
	config: ReturnType<typeof readAdaptiveRoutingConfig>,
	ctx: ExtensionCommandContext,
	usage: ProviderUsageState | undefined,
): string[] {
	const lines = ["Delegated Routing Assignments"];
	const delegated = config.delegatedRouting;
	if (!delegated.enabled) {
		lines.push("Delegated routing is disabled.");
		return lines;
	}
	const availableModels = ctx.modelRegistry.getAvailable().map((model) => ({
		fullId: `${model.provider}/${model.id}`,
		id: model.id,
		name: model.name,
		provider: model.provider,
	}));
	const categoryEntries = Object.entries(delegated.categories);
	if (categoryEntries.length === 0) {
		lines.push("No delegated categories configured.");
		return lines;
	}
	const { disabledProviders } = config.delegatedModelSelection;
	const { disabledModels } = config.delegatedModelSelection;
	if (disabledProviders.length > 0) {
		lines.push(`Disabled providers: ${disabledProviders.join(", ")}`);
	}
	if (disabledModels.length > 0) {
		lines.push(`Disabled models: ${disabledModels.join(", ")}`);
	}
	for (const [category, policy] of categoryEntries) {
		const resolvedModel = resolveDelegatedAssignmentModel({
			availableModels,
			category,
			config,
			policy,
		});
		lines.push(`- ${category}`);
		if (policy.preferredProviders?.length) {
			lines.push(`  providers: ${policy.preferredProviders.join(" → ")}`);
		}
		if (policy.fallbackGroup) {
			lines.push(`  fallback group: ${policy.fallbackGroup}`);
		}
		if (policy.candidates?.length) {
			lines.push(`  candidates: ${policy.candidates.join(" → ")}`);
		}
		if (policy.defaultThinking) {
			lines.push(`  thinking: ${policy.defaultThinking}`);
		}
		if (policy.taskProfile) {
			lines.push(`  task profile: ${policy.taskProfile}`);
		}
		lines.push(`  resolved: ${resolvedModel ?? "(no matching installed model)"}`);
		if (usage) {
			for (const provider of policy.preferredProviders ?? []) {
				const providerUsage = usage.providers[provider];
				if (providerUsage) {
					lines.push(`  usage ${provider}: ${providerUsage.remainingPct ?? "?"}% · ${providerUsage.confidence}`);
				}
			}
		}
	}
	const roleOverrides = Object.entries(config.delegatedModelSelection.roleOverrides);
	if (roleOverrides.length > 0) {
		lines.push("Role overrides:");
		for (const [role, override] of roleOverrides) {
			const resolvedModel = resolveDelegatedAssignmentModel({
				availableModels,
				category: undefined,
				config,
				override,
				policy: {
					candidates: override.candidateModels,
					defaultThinking: undefined,
					fallbackGroup: undefined,
					preferredProviders: override.preferredProviders,
				},
			});
			lines.push(`- ${role}`);
			if (override.preferredModels?.length) {
				lines.push(`  preferred models: ${override.preferredModels.join(" → ")}`);
			}
			if (override.preferredProviders?.length) {
				lines.push(`  preferred providers: ${override.preferredProviders.join(" → ")}`);
			}
			if (override.blockedProviders?.length) {
				lines.push(`  blocked providers: ${override.blockedProviders.join(", ")}`);
			}
			if (override.blockedModels?.length) {
				lines.push(`  blocked models: ${override.blockedModels.join(", ")}`);
			}
			lines.push(`  resolved: ${resolvedModel ?? "(no matching installed model)"}`);
		}
	}
	lines.push("Press q, esc, space, or enter to close.");
	return lines;
}

function buildDelegatedWhyLines(
	config: ReturnType<typeof readAdaptiveRoutingConfig>,
	ctx: ExtensionCommandContext,
	args: string[],
): string[] {
	const lines = ["Delegated Routing Why"];
	const target = args[0];
	if (!config.delegatedRouting.enabled) {
		lines.push("Delegated routing is disabled.");
		return lines;
	}
	if (!target) {
		lines.push("Usage: /route why <category|role-override> [task text]");
		lines.push("Examples:");
		lines.push("  /route why quick-discovery scan the repo and summarize hotspots");
		return lines;
	}

	const availableModels = ctx.modelRegistry.getAvailable().map((model) => ({
		contextWindow: model.contextWindow,
		cost: model.cost,
		fullId: `${model.provider}/${model.id}`,
		id: model.id,
		input: model.input,
		maxTokens: model.maxTokens,
		name: model.name,
		provider: model.provider,
		reasoning: model.reasoning,
	}));
	const taskText = args.slice(1).join(" ").trim() || undefined;
	const categoryPolicy = config.delegatedRouting.categories[target];
	const roleOverride = config.delegatedModelSelection.roleOverrides[target];
	if (!(categoryPolicy || roleOverride)) {
		lines.push(`Unknown delegated target: ${target}`);
		return lines;
	}

	const inspection = inspectDelegatedSelection({
		availableModels,
		category: categoryPolicy ? target : undefined,
		config,
		defaults: {
			allowSmallContextForSmallTasks:
				categoryPolicy?.allowSmallContextForSmallTasks ??
				roleOverride?.allowSmallContextForSmallTasks ??
				config.delegatedModelSelection.allowSmallContextForSmallTasks,
			minContextWindow: categoryPolicy?.minContextWindow ?? roleOverride?.minContextWindow,
			preferFastModels:
				categoryPolicy?.preferFastModels ?? roleOverride?.preferFastModels ?? target === "quick-discovery",
			taskProfile: categoryPolicy?.taskProfile ?? roleOverride?.taskProfile ?? "all",
		},
		roleKeys: roleOverride ? [target] : undefined,
		taskText,
	});

	lines.push(`target: ${target}`);
	if (taskText) {
		lines.push(`task: ${taskText}`);
	}
	lines.push(`selected: ${inspection.selection?.selectedModel ?? "(no matching installed model)"}`);
	if (inspection.selection) {
		lines.push(`task profile: ${inspection.selection.taskProfile}`);
		lines.push(`task size: ${inspection.selection.taskSize}`);
		lines.push(`min context: ${inspection.selection.minimumContextWindow}`);
	}
	if (inspection.policy?.preferredModels?.length) {
		lines.push(`preferred models: ${inspection.policy.preferredModels.join(" → ")}`);
	}
	if (inspection.policy?.candidateModels?.length) {
		lines.push(`candidates: ${inspection.policy.candidateModels.join(" → ")}`);
	}
	if (inspection.policy?.preferredProviders?.length) {
		lines.push(`preferred providers: ${inspection.policy.preferredProviders.join(" → ")}`);
	}
	if (inspection.policy?.blockedProviders?.length) {
		lines.push(`blocked providers: ${inspection.policy.blockedProviders.join(", ")}`);
	}
	if (inspection.policy?.blockedModels?.length) {
		lines.push(`blocked models: ${inspection.policy.blockedModels.join(", ")}`);
	}
	if (inspection.selection?.ranked.length) {
		lines.push("ranked:");
		for (const ranked of inspection.selection.ranked.slice(0, 5)) {
			lines.push(`- ${ranked.model}`);
			lines.push(`  reasons: ${ranked.reasons.join(", ") || "(none)"}`);
		}
	}
	if (inspection.selection?.rejected.length) {
		lines.push("rejected:");
		for (const rejected of inspection.selection.rejected.slice(0, 8)) {
			lines.push(`- ${rejected.model}: ${rejected.reason}`);
		}
	}
	lines.push("Press q, esc, space, or enter to close.");
	return lines;
}

export function resolveDelegatedAssignmentModel(params: {
	category?: string;
	policy: NonNullable<ReturnType<typeof readAdaptiveRoutingConfig>["delegatedRouting"]["categories"][string]>;
	config: ReturnType<typeof readAdaptiveRoutingConfig>;
	availableModels: {
		provider: string;
		id: string;
		fullId: string;
		name: string;
	}[];
	override?: ReturnType<typeof readAdaptiveRoutingConfig>["delegatedModelSelection"]["roleOverrides"][string];
}): string | undefined {
	const { category, policy, config, availableModels, override } = params;
	const blockedProviders = new Set([
		...config.delegatedModelSelection.disabledProviders,
		...(override?.blockedProviders ?? []),
	]);
	const blockedModels = new Set([...config.delegatedModelSelection.disabledModels, ...(override?.blockedModels ?? [])]);
	const unblockedModels = availableModels.filter(
		(model) =>
			!blockedProviders.has(model.provider) && !blockedModels.has(model.fullId) && !blockedModels.has(model.id),
	);
	for (const ref of override?.preferredModels ?? []) {
		const match = ref.endsWith("/<best-available>")
			? unblockedModels.find((model) => model.provider === ref.slice(0, ref.indexOf("/")))
			: unblockedModels.find((model) => model.fullId === ref || model.id === ref);
		if (match) {
			return match.fullId;
		}
	}
	const refs = [
		...(policy.candidates ?? []),
		...(policy.fallbackGroup ? (config.fallbackGroups[policy.fallbackGroup]?.candidates ?? []) : []),
		...(override?.candidateModels ?? []),
	];
	for (const ref of refs) {
		const match = ref.endsWith("/<best-available>")
			? unblockedModels.find((model) => model.provider === ref.slice(0, ref.indexOf("/")))
			: unblockedModels.find((model) => model.fullId === ref || model.id === ref);
		if (match) {
			return match.fullId;
		}
	}
	for (const provider of [...(override?.preferredProviders ?? []), ...(policy.preferredProviders ?? [])]) {
		const match = unblockedModels.find((model) => model.provider === provider);
		if (match) {
			return match.fullId;
		}
	}
	/* C8 ignore next 5 */
	let cheapFallback:
		| {
				provider: string;
				id: string;
				fullId: string;
				name: string;
		  }
		| undefined;
	if (category === "quick-discovery") {
		cheapFallback = unblockedModels.find((model) => model.provider === "groq");
	}
	if (cheapFallback) {
		return cheapFallback.fullId;
	}
	return unblockedModels[0]?.fullId;
}

async function openOverlay(ctx: ExtensionCommandContext, lines: string[]): Promise<void> {
	await ctx.ui.custom(
		(tui, _theme, _keybindings, done) => ({
			dispose() {
				// No-op overlay cleanup.
			},
			handleInput(data: string) {
				if (data === "q" || data === "\x1b" || data === " " || data === "\r") {
					done(undefined);
					return;
				}
				if (data === "r") {
					tui.requestRender();
				}
			},
			invalidate() {
				// No-op overlay invalidation.
			},
			render(width: number) {
				return lines.map((line) => line.slice(0, width));
			},
		}),
		{
			overlay: true,
			overlayOptions: { anchor: "center", maxHeight: 28, width: 96 },
		},
	);
}
