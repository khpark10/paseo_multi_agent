import type { PluginHookContext, PluginHookEvents } from "@getpaseo/plugin/server";

declare const console: {
  log(...args: unknown[]): void;
  error(...args: unknown[]): void;
};

type TurnAfterEvent = PluginHookEvents["agent.turn.after"];

interface OrchestratorTier {
  readonly providerId: string;
  readonly providerModel: string;
  readonly label: string;
  readonly modeId: string;
  readonly thinkingOptionId?: string;
}

const PLUGIN_ID = "paseo-orchestrator-failover";
const META_STEP = `${PLUGIN_ID}.step`;
const META_HANDED_OFF_TO = `${PLUGIN_ID}.handedOffTo`;
const META_FROM_AGENT_ID = `${PLUGIN_ID}.fromAgentId`;

const ORCHESTRATOR_CHAIN: readonly OrchestratorTier[] = [
  {
    providerId: "antigravity",
    providerModel: "antigravity/gemini-4-neon",
    label: "Neon",
    modeId: "full-access",
    thinkingOptionId: "high",
  },
  {
    providerId: "codex",
    providerModel: "codex/gpt-6.2-sol",
    label: "Codex Sol 6.2",
    modeId: "full-access",
    thinkingOptionId: "high",
  },
  {
    providerId: "codex",
    providerModel: "codex/gpt-6-sol",
    label: "Codex Sol 6",
    modeId: "full-access",
    thinkingOptionId: "high",
  },
  {
    providerId: "claude",
    providerModel: "claude/claude-opus-5-5",
    label: "Claude Opus 5.5",
    modeId: "bypassPermissions",
    thinkingOptionId: "high",
  },
];

const QUOTA_OR_RATE_LIMIT_RE =
  /rate[\s_-]*limit|quota|429|resource[\s_-]*exhausted|too many requests|usage limit|out of (?:credits|quota|usage)|limit reached|capacity[\s_-]*exhausted|model_capacity_exhausted|overloaded|billing|insufficient_quota/i;

const ERROR_TEXT_PREFIX_RE = /\[System Error\]|API Error:|RESOURCE_EXHAUSTED|RATE_LIMIT/i;

const inFlightAgents = new Set<string>();

function extractItemText(item: unknown): { kind: string; text: string } {
  if (!item || typeof item !== "object") {
    return { kind: "unknown", text: "" };
  }
  const rec = item as Record<string, unknown>;
  const kind = typeof rec.type === "string" ? rec.type : "unknown";
  if (typeof rec.text === "string") {
    return { kind, text: rec.text };
  }
  if (typeof rec.message === "string") {
    return { kind, text: rec.message };
  }
  if (typeof rec.error === "string") {
    return { kind, text: rec.error };
  }
  return { kind, text: "" };
}

function resolveCurrentStep(event: TurnAfterEvent): number | null {
  const rawStep = event.agent.metadata[META_STEP];
  if (typeof rawStep === "number" && Number.isInteger(rawStep) && rawStep >= 0) {
    return rawStep;
  }
  // Default top-level Antigravity (Neon) chat is step 0.
  if (event.agent.provider === "antigravity") {
    return 0;
  }
  return null;
}

function stripFailoverPrefix(title: string | null): string {
  const base = (title ?? "Orchestrator Task").trim();
  return base.replace(/^\[Failover:[^\]]+\]\s*/i, "") || "Orchestrator Task";
}

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen)}\n...(생략)...`;
}

function buildHandoffPrompt(params: {
  sourceAgentId: string;
  sourceProvider: string;
  reason: string;
  nextTier: OrchestratorTier;
  nextStep: number;
  userPrompts: string[];
  recentAssistantNotes: string[];
  siblingSummary: string[];
}): string {
  const lines: string[] = [
    `[자동 오케스트레이터 페일오버 인수인계 — Step ${params.nextStep}: ${params.nextTier.label}]`,
    `이전 메인 오케스트레이터(${params.sourceProvider}, agentId=${params.sourceAgentId})가 쿼터/속도 제한으로 중단되어 작업을 자동 인계받았다.`,
    `중단 사유: ${params.reason}`,
    "",
    "## 수행 지침",
    "1. 아래 원래 사용자 요청과 현재 워크스페이스의 기존 하위 작업자·파일 산출물을 먼저 확인해 중복 작업을 피하고, 미완료된 부분부터 즉시 이어서 끝까지 진행하라.",
    "2. 실작업(코딩·GitHub 코드 분석·정적/데이터 분석)은 직접 하지 말고 Paseo의 `list_profiles`에 등록된 10단계 작업자 폴백 사다리(`worker-01-fable-5-2` ~ `worker-10-sol-5-6`)로 위임하라.",
    "   - 이전 오케스트레이터가 특정 순위(예: W01·W02)에서 이미 실패한 하위 과제는 다음 순위부터 바로 이어서 시도하라.",
    "   - 작업자 생성 시 `initialPrompt` 첫 줄에 `[하위 작업자: 재위임·에이전트 생성 금지, 받은 과제만 직접 수행]`을 넣고 `labels: {\"role\": \"worker\", \"fallback_tier\": \"<1~10>\"}`를 지정하라.",
    "   - 7순위 Argon(`antigravity/gemini-pro-orchestrator-argon`)은 `thinkingOptionId`를 생략한다.",
    "3. 완료 후 산출물을 독립 검수하고, 사람에게 결론·검증 결과·모델 폴백 경로를 한국어로 짧게 보고하라.",
  ];

  if (params.userPrompts.length > 0) {
    lines.push("", "## 원래 사용자 요청 (최근 순서)");
    for (const [idx, prompt] of params.userPrompts.entries()) {
      lines.push(`### 요청 ${idx + 1}`, truncate(prompt, 1500));
    }
  }

  if (params.recentAssistantNotes.length > 0) {
    lines.push("", "## 이전 오케스트레이터 마지막 진행 기록");
    lines.push(truncate(params.recentAssistantNotes.join("\n---\n"), 2000));
  }

  if (params.siblingSummary.length > 0) {
    lines.push("", "## 같은 워크스페이스의 기존 에이전트 현황");
    for (const row of params.siblingSummary) {
      lines.push(`- ${row}`);
    }
  }

  return lines.join("\n");
}

export async function handleTurnAfter(
  event: TurnAfterEvent,
  context: PluginHookContext,
): Promise<void> {
  // Only handle top-level, non-background orchestrators that were not canceled by the user.
  if (event.agent.parentAgentId !== null) return;
  if (event.agent.background) return;
  if (event.outcome.kind === "canceled") return;

  const currentStep = resolveCurrentStep(event);
  if (currentStep === null) return;

  // Already handed off?
  if (typeof event.agent.metadata[META_HANDED_OFF_TO] === "string") {
    return;
  }

  if (inFlightAgents.has(event.agent.id)) {
    return;
  }

  const agentHandle = context.paseo.agents.ref(event.agent.id);

  // Detect rate-limit / quota exhaustion from outcome error or latest turn error items.
  let failureReason: string | null = null;
  if (event.outcome.kind === "failed") {
    const msg = event.outcome.error.message ?? "";
    const code = event.outcome.error.code ?? "";
    const combined = `${code} ${msg}`.trim();
    if (QUOTA_OR_RATE_LIMIT_RE.test(combined)) {
      failureReason = combined;
    }
  }

  // Also inspect the latest turn's timeline for provider-reported error items.
  let recentEntries: Array<{ turnId?: string; item: unknown }> = [];
  try {
    const page = await agentHandle.timeline.refetch({
      direction: "tail",
      limit: 12,
      wholeTurns: true,
    });
    recentEntries = page.entries;

    if (!failureReason) {
      const turnEntries =
        event.turnId !== null
          ? page.entries.filter((entry) => entry.turnId === event.turnId)
          : page.entries.slice(-5);

      for (const entry of turnEntries) {
        const { kind, text } = extractItemText(entry.item);
        if (!text) continue;
        const isErrorItem = kind === "error" || ERROR_TEXT_PREFIX_RE.test(text);
        if (isErrorItem && QUOTA_OR_RATE_LIMIT_RE.test(text)) {
          failureReason = truncate(text.trim(), 300);
          break;
        }
      }
    }
  } catch (err) {
    console.error(`[${PLUGIN_ID}] Failed to refetch timeline for ${event.agent.id}:`, err);
  }

  if (!failureReason) {
    return;
  }

  const nextStep = currentStep + 1;
  if (nextStep >= ORCHESTRATOR_CHAIN.length) {
    console.error(
      `[${PLUGIN_ID}] Orchestrator ${event.agent.id} hit quota/rate limit, but failover chain is exhausted (step ${currentStep}). Reason: ${failureReason}`,
    );
    return;
  }

  const nextTier = ORCHESTRATOR_CHAIN[nextStep];
  inFlightAgents.add(event.agent.id);

  try {
    // Re-check fresh agent metadata to prevent race duplicates.
    const refreshed = await agentHandle.refresh();
    if (
      refreshed?.agent.metadata &&
      typeof refreshed.agent.metadata[META_HANDED_OFF_TO] === "string"
    ) {
      return;
    }

    const userPrompts: string[] = [];
    const recentAssistantNotes: string[] = [];
    for (const entry of recentEntries) {
      const { kind, text } = extractItemText(entry.item);
      if (!text.trim()) continue;
      if (kind === "user_message") {
        userPrompts.push(text.trim());
      } else if (kind === "assistant_message") {
        recentAssistantNotes.push(text.trim());
      }
    }

    const siblingSummary: string[] = [];
    if (event.agent.workspaceId) {
      try {
        const listed = await context.paseo.agents.list({
          filter: { includeArchived: false },
          page: { limit: 50 },
        });
        for (const entry of listed.entries) {
          const sibling = entry.agent;
          if (sibling.workspaceId !== event.agent.workspaceId) continue;
          if (sibling.id === event.agent.id) continue;
          siblingSummary.push(
            `${sibling.id.slice(0, 7)} | ${sibling.provider}${sibling.model ? "/" + sibling.model : ""} | ${sibling.status} | ${sibling.title ?? "(untitled)"}`,
          );
        }
      } catch (err) {
        console.error(`[${PLUGIN_ID}] Failed to list workspace agents:`, err);
      }
    }

    const handoffPrompt = buildHandoffPrompt({
      sourceAgentId: event.agent.id,
      sourceProvider: event.agent.provider,
      reason: failureReason,
      nextTier,
      nextStep,
      userPrompts: userPrompts.slice(-3),
      recentAssistantNotes: recentAssistantNotes.slice(-3),
      siblingSummary: siblingSummary.slice(0, 20),
    });

    const nextTitle = `[Failover: ${nextTier.label}] ${stripFailoverPrefix(event.agent.title)}`;
    const nextConfig = {
      provider: nextTier.providerModel,
      modeId: nextTier.modeId,
      ...(nextTier.thinkingOptionId
        ? { thinkingOptionId: nextTier.thinkingOptionId }
        : {}),
    };
    const nextLabels = {
      role: "orchestrator",
      "failover.from": event.agent.id,
      "failover.step": String(nextStep),
    };
    const nextMetadata = {
      [META_STEP]: nextStep,
      [META_FROM_AGENT_ID]: event.agent.id,
    };

    const nextAgent = event.agent.workspaceId
      ? await context.paseo.workspaces.ref(event.agent.workspaceId).agents.create({
          config: nextConfig,
          title: nextTitle,
          prompt: handoffPrompt,
          labels: nextLabels,
          metadata: nextMetadata,
        })
      : await context.paseo.agents.create({
          config: nextConfig,
          cwd: event.agent.cwd,
          title: nextTitle,
          prompt: handoffPrompt,
          labels: nextLabels,
          metadata: nextMetadata,
        });

    await agentHandle.setMetadata({
      [META_HANDED_OFF_TO]: nextAgent.id,
    });

    console.log(
      `[${PLUGIN_ID}] Auto-failover triggered: ${event.agent.id} (${event.agent.provider}) -> ${nextAgent.id} (${nextTier.providerModel}) | reason=${failureReason}`,
    );
  } catch (err) {
    console.error(
      `[${PLUGIN_ID}] Failed to hand off ${event.agent.id} to ${nextTier.providerModel}:`,
      err,
    );
  } finally {
    inFlightAgents.delete(event.agent.id);
  }
}
