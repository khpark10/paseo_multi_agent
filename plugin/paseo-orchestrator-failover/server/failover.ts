import type { PluginHookContext, PluginHookEvents, PluginHooks } from "@getpaseo/plugin/server";
import { ORCHESTRATOR_CHAIN, ORCHESTRATOR_MARKER, type OrchestratorTier } from "./chain";

declare const console: {
  log(...args: unknown[]): void;
  error(...args: unknown[]): void;
};

type TurnAfterEvent = PluginHookEvents["agent.turn.after"];
type CreateBeforeRequest = PluginHooks["agent.create.before"]["request"];
type CreateBeforeResult = PluginHooks["agent.create.before"]["result"];

const PLUGIN_ID = "paseo-orchestrator-failover";
export const REVIEW_OWNER = `${PLUGIN_ID}.reviewOwner`;
const META_STEP = `${PLUGIN_ID}.step`;
const META_HANDED_OFF_TO = `${PLUGIN_ID}.handedOffTo`;
const META_FROM_AGENT_ID = `${PLUGIN_ID}.fromAgentId`;

/** 인계 프롬프트에 쓸 원요청·진행 기록을 찾으려고 읽는 타임라인 항목 수. */
const TIMELINE_CONTEXT_LIMIT = 400;

const QUOTA_OR_RATE_LIMIT_RE =
  /rate[\s_-]*limit|quota|\b429\b|resource[\s_-]*exhausted|too many requests|usage limit|out of (?:credits|quota|usage)|limit reached|capacity[\s_-]*exhausted|model_capacity_exhausted|overloaded|billing|insufficient_quota/i;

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

/**
 * 새 에이전트 설정이 체인의 몇 번째 단계인지 찾는다.
 * provider 는 "codex" 일 수도, "codex/gpt-6.2-sol" 일 수도 있다.
 * 모델이 체인에 없으면(사람이 피커에서 모델을 바꾼 경우) 같은 프로바이더의 첫 단계로 본다.
 */
export function resolveStepForConfig(provider: string, model: string | undefined): number {
  const [providerId, modelFromProvider] = provider.split("/", 2);
  const modelId = model ?? modelFromProvider;
  const exact = ORCHESTRATOR_CHAIN.findIndex(
    (tier) => tier.providerId === providerId && tier.model === modelId,
  );
  if (exact !== -1) {
    return exact;
  }
  const sameProvider = ORCHESTRATOR_CHAIN.findIndex((tier) => tier.providerId === providerId);
  // 체인에 없는 프로바이더면 -1: 쿼터 소진 시 체인의 맨 처음(0단계)으로 넘어간다.
  return sameProvider;
}

/**
 * 오케스트레이터 프로필로 만든 에이전트에만 단계 표시를 남긴다.
 * 이 표시가 없는 에이전트(일반 채팅, 하위 작업자)는 페일오버 대상이 아니다.
 * 이 훅이 실패하면 에이전트 생성 자체가 막히므로 어떤 경우에도 예외를 밖으로 내보내지 않는다.
 */
export async function handleCreateBefore({
  request,
}: {
  request: CreateBeforeRequest;
}): Promise<CreateBeforeResult | void> {
  try {
    const metadata = request.metadata ?? {};
    if (typeof metadata[META_STEP] === "number") {
      return;
    }
    const systemPrompt = request.config.systemPrompt;
    if (typeof systemPrompt !== "string" || !systemPrompt.includes(ORCHESTRATOR_MARKER)) {
      return;
    }
    const step = resolveStepForConfig(String(request.config.provider), request.config.model);
    return { ...request, metadata: { ...metadata, [META_STEP]: step } };
  } catch (err) {
    console.error(`[${PLUGIN_ID}] agent.create.before 처리 실패(무시하고 생성 계속):`, err);
    return;
  }
}

function resolveCurrentStep(event: TurnAfterEvent): number | null {
  const rawStep = event.agent.metadata[META_STEP];
  if (typeof rawStep === "number" && Number.isInteger(rawStep) && rawStep >= -1) {
    return rawStep;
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

export function buildHandoffPrompt(params: {
  sourceAgentId: string;
  sourceProvider: string;
  reason: string;
  nextTier: OrchestratorTier;
  nextStep: number;
  firstUserPrompt: string | null;
  recentUserPrompts: string[];
  recentAssistantNotes: string[];
  siblingSummary: string[];
}): string {
  const lines: string[] = [
    `[자동 오케스트레이터 페일오버 인수인계 — Step ${params.nextStep}: ${params.nextTier.label}]`,
    `이전 메인 오케스트레이터(${params.sourceProvider}, agentId=${params.sourceAgentId})가 쿼터/속도 제한으로 중단되어 작업을 자동 인계받았다.`,
    `중단 사유: ${params.reason}`,
    "",
    "## 수행 지침",
    "1. task_status로 인계 체인에 저장된 과제 목록과 각 과제의 원요청·초안·남은 검수 항목을 먼저 읽어라. 아래 원래 사용자 요청과 현재 워크스페이스의 기존 하위 작업자·파일 산출물을 먼저 확인해 중복 작업을 피하고, 미완료된 부분부터 즉시 이어서 끝까지 진행하라.",
    "2. 위임·폴백·검수·보고는 네 시스템 프롬프트의 오케스트레이터 규칙(작업자 폴백 사다리)을 그대로 따른다. 이전 오케스트레이터가 이미 실패한 순위의 하위 과제는 그다음 순위부터 이어서 시도하라.",
    "3. 해당 후보 버전의 원요청 전체를 항목별로 task_review한 후 task_release가 성공해야 최종본이다. 이후, 사람에게 결론·검증 결과·모델 폴백 경로를 한국어로 짧게 보고하라.",
  ];

  if (params.firstUserPrompt) {
    lines.push("", "## 원래 사용자 요청 (세션의 첫 요청)", truncate(params.firstUserPrompt, 3000));
  }

  if (params.recentUserPrompts.length > 0) {
    lines.push("", "## 이후 사용자 요청 (오래된 것부터)");
    for (const [idx, prompt] of params.recentUserPrompts.entries()) {
      lines.push(`### 추가 요청 ${idx + 1}`, truncate(prompt, 1500));
    }
  }

  if (!params.firstUserPrompt && params.recentUserPrompts.length === 0) {
    lines.push(
      "",
      "## 원래 사용자 요청",
      `타임라인에서 사용자 요청을 찾지 못했다. 이전 세션(agentId=${params.sourceAgentId})의 기록과 워크스페이스 산출물에서 요청 내용을 먼저 파악하고, 확실하지 않으면 사람에게 물어라.`,
    );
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
  // 사람이 취소하지 않은, 최상위·비백그라운드 오케스트레이터만 다룬다.
  if (event.agent.parentAgentId !== null) return;
  if (event.agent.background) return;
  if (event.outcome.kind === "canceled") return;

  // 오케스트레이터 프로필(또는 이전 페일오버)로 만들어져 단계 표시가 있는 에이전트만 대상이다.
  const currentStep = resolveCurrentStep(event);
  if (currentStep === null) return;

  // 이미 인계했으면 다시 하지 않는다.
  if (typeof event.agent.metadata[META_HANDED_OFF_TO] === "string") {
    return;
  }

  if (inFlightAgents.has(event.agent.id)) {
    return;
  }

  const agentHandle = context.paseo.agents.ref(event.agent.id);

  // 턴 결과의 오류 메시지에서 쿼터/속도 제한을 찾는다.
  let failureReason: string | null = null;
  if (event.outcome.kind === "failed") {
    const msg = event.outcome.error.message ?? "";
    const code = event.outcome.error.code ?? "";
    const combined = `${code} ${msg}`.trim();
    if (QUOTA_OR_RATE_LIMIT_RE.test(combined)) {
      failureReason = combined;
    }
  }

  // 프로바이더가 타임라인에 남긴 오류 항목도 확인한다.
  let entries: Array<{ turnId?: string | null; item: unknown }> = [];
  try {
    const page = await agentHandle.timeline.refetch({
      direction: "tail",
      limit: TIMELINE_CONTEXT_LIMIT,
      wholeTurns: true,
    });
    entries = page.entries;

    if (!failureReason) {
      const turnEntries =
        event.turnId !== null
          ? entries.filter((entry) => entry.turnId === event.turnId)
          : entries.slice(-5);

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
    // 경쟁 상태로 중복 인계되지 않도록 최신 메타데이터를 다시 확인한다.
    const refreshed = await agentHandle.refresh();
    if (
      refreshed?.agent.metadata &&
      typeof refreshed.agent.metadata[META_HANDED_OFF_TO] === "string"
    ) {
      return;
    }

    const userPrompts: string[] = [];
    const assistantNotes: string[] = [];
    for (const entry of entries) {
      const { kind, text } = extractItemText(entry.item);
      if (!text.trim()) continue;
      if (kind === "user_message") {
        userPrompts.push(text.trim());
      } else if (kind === "assistant_message") {
        assistantNotes.push(text.trim());
      }
    }
    // 긴 세션에서도 맨 처음 요청은 반드시 넘기고, 그 뒤의 최근 요청 몇 개를 덧붙인다.
    const firstUserPrompt = userPrompts.length > 0 ? userPrompts[0] : null;
    const recentUserPrompts = userPrompts.slice(1).slice(-3);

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
      firstUserPrompt,
      recentUserPrompts,
      recentAssistantNotes: assistantNotes.slice(-3),
      siblingSummary: siblingSummary.slice(0, 20),
    });

    const nextTitle = `[Failover: ${nextTier.label}] ${stripFailoverPrefix(event.agent.title)}`;
    const nextConfig = {
      provider: nextTier.providerModel,
      modeId: nextTier.modeId,
      systemPrompt: nextTier.systemPrompt,
      ...(nextTier.thinkingOptionId ? { thinkingOptionId: nextTier.thinkingOptionId } : {}),
    };
    const nextLabels = {
      role: "orchestrator",
      "failover.from": event.agent.id,
      "failover.step": String(nextStep),
    };
    const nextMetadata = {
      [META_STEP]: nextStep,
      [META_FROM_AGENT_ID]: event.agent.id,
      [REVIEW_OWNER]: event.agent.metadata[REVIEW_OWNER] ?? event.agent.id,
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
