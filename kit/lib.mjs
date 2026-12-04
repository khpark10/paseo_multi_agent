// 설치·제거·생성 스크립트가 함께 쓰는 순수 로직.
// 폴백 순서의 유일한 원본은 kit/ladder.json 이고, 프로필·프롬프트·플러그인 체인은 모두 여기서 만들어진다.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const KIT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const PLUGIN_ID = "paseo-orchestrator-failover";
export const PLUGIN_SOURCE_DIR = join(KIT_ROOT, "plugin", PLUGIN_ID);
export const STATE_FILE_NAME = "paseo-multi-agent.install.json";

export const ORCHESTRATOR_MARKER = "[paseo-multi-agent:orchestrator]";
export const WORKER_TAG = "[하위 작업자: 재위임·에이전트 생성 금지, 받은 과제만 직접 수행]";
export const APPEND_BEGIN = "<!-- paseo-multi-agent:begin -->";
export const APPEND_END = "<!-- paseo-multi-agent:end -->";
// 마커가 없던 이전 버전 키트가 appendSystemPrompt 전체로 쓰던 블록의 첫 줄.
export const LEGACY_APPEND_HEADER = "[이 Paseo 호스트의 역할 및 10단계 작업자 폴백 규칙]";

// ---------------------------------------------------------------------------
// 사다리 읽기 / 걸러내기
// ---------------------------------------------------------------------------

export function loadLadder(path = join(KIT_ROOT, "kit", "ladder.json")) {
  const ladder = readJsonFile(path);
  if (!Array.isArray(ladder.orchestrators) || ladder.orchestrators.length === 0) {
    throw new Error("ladder.json: orchestrators 가 비어 있습니다.");
  }
  if (!Array.isArray(ladder.workers) || ladder.workers.length === 0) {
    throw new Error("ladder.json: workers 가 비어 있습니다.");
  }
  const seen = new Set();
  for (const entry of [...ladder.orchestrators, ...ladder.workers]) {
    for (const key of ["profileId", "label", "provider", "model", "modeId"]) {
      if (typeof entry[key] !== "string" || entry[key] === "") {
        throw new Error(`ladder.json: ${entry.profileId ?? "(이름 없음)"} 에 ${key} 가 없습니다.`);
      }
    }
    if (seen.has(entry.profileId)) {
      throw new Error(`ladder.json: profileId 가 겹칩니다: ${entry.profileId}`);
    }
    seen.add(entry.profileId);
  }
  return ladder;
}

export function managedProfileIds(ladder) {
  return [...ladder.orchestrators, ...ladder.workers].map((entry) => entry.profileId);
}

/**
 * availability: { [provider]: { available: boolean, reason?: string, models: Set<string> | null } }
 * models 가 null 이면 모델 목록을 확인하지 못했다는 뜻이며, 그 프로바이더의 단계는 그대로 둔다.
 */
export function filterLadder(ladder, availability) {
  const dropped = [];
  const keep = (entry) => {
    const info = availability[entry.provider];
    if (!info || !info.available) {
      dropped.push({ entry, reason: info?.reason ?? `프로바이더 ${entry.provider} 를 쓸 수 없음` });
      return false;
    }
    if (info.models && !info.models.has(entry.model)) {
      dropped.push({ entry, reason: `모델 ${entry.model} 이 ${entry.provider} 목록에 없음` });
      return false;
    }
    return true;
  };
  return {
    ladder: {
      ...ladder,
      orchestrators: ladder.orchestrators.filter(keep),
      workers: ladder.workers.filter(keep),
    },
    dropped,
  };
}

// ---------------------------------------------------------------------------
// 프롬프트 / 프로필 생성
// ---------------------------------------------------------------------------

function pad2(n) {
  return String(n).padStart(2, "0");
}

function workerLine(worker) {
  const thinking = worker.thinkingOptionId
    ? `thinkingOptionId: ${worker.thinkingOptionId}`
    : "thinkingOptionId 생략";
  return `     ${worker.tier}) ${worker.profileId} : ${worker.provider}/${worker.model} (modeId: ${worker.modeId}, ${thinking})`;
}

function examplePath(workers) {
  const first = workers[0];
  const second = workers[1] ?? workers[0];
  if (first === second) {
    return `W${pad2(first.tier)} ${first.label} [완료]`;
  }
  return `W${pad2(first.tier)} ${first.label} [쿼터 소진] -> W${pad2(second.tier)} ${second.label} [완료]`;
}

export function buildOrchestratorSystemPrompt(ladder, index) {
  const tier = ladder.orchestrators[index];
  const isPrimary = index === 0;
  const role = isPrimary
    ? `너는 이 Paseo 호스트의 기본 채팅 창구이자 오케스트레이터(${tier.label})다.`
    : `너는 이 Paseo 호스트의 백업 오케스트레이터(${tier.label})다. 앞 순위 오케스트레이터가 쿼터/속도 제한으로 멈췄을 때 자동으로 인계받거나, 사람이 직접 선택해 실행한다.`;
  const firstWorker = ladder.workers[0];
  return [
    ORCHESTRATOR_MARKER,
    role,
    "",
    "역할",
    "1. 사람의 요청을 듣고, 모호한 점은 짧게 되묻고, 요구사항을 검증 가능한 형태로 정리한다.",
    "2. 인수인계받은 작업이면 먼저 워크스페이스의 기존 하위 작업자(`list_agents`)와 디스크에 이미 작성된 산출물을 확인해 중복을 피하고, 미완료 과제부터 이어서 진행한다. 이전 오케스트레이터가 이미 실패한 순위는 건너뛰고 그다음 순위부터 시도한다.",
    "   - 최종 보고서 게시나 main 병합 요청은 위임 전에 task_open에 원요청 전문·빠짐없는 항목별 수용 기준·최종 경로를 등록한다. 한 결과 전체를 한 과제로 등록하며 하위 작업만 등록해서 먼저 게시하지 않는다.",
    "   - 인계 후에는 task_status로 이 세션의 과제 목록과 같은 ID의 상태를 먼저 읽는다. 파일 존재나 작업자 완료 보고만으로 승인하지 않는다.",
    "3. 코딩·GitHub 코드 분석·정적/데이터 분석 같은 실작업은 직접 하지 말고 Paseo 하위 작업자에게 위임한다. 사람이 이번 요청에서 다르게 지시하면(예: \"직접 해\", \"3순위부터 시작해\") 그 지시가 우선한다.",
    "   - 작업자 폴백 사다리(위에서부터 순서대로):",
    ...ladder.workers.map(workerLine),
    `   - \`list_profiles\`로 위 프로필을 확인하고, 별도 지정이 없으면 맨 위(\`${firstWorker.profileId}\`)부터 \`create_agent\`에 풀어서 호출한다.`,
    "   - Paseo MCP 도구가 없으면 셸에서 CLI를 쓴다:",
    "     `paseo run --provider <provider/model> --mode <modeId> [--thinking <thinkingOptionId>] --label role=worker --label fallback_tier=<n> --title \"[W<nn>:<모델>] <제목>\" \"<과제>\"`",
    "   - 작업자 제목은 `[W<nn>:<모델>] <과제명>`, `labels`는 `{\"role\": \"worker\", \"fallback_tier\": \"<n>\"}`로 한다.",
    `   - 과제 프롬프트는 첫 줄에 \`${WORKER_TAG}\`을 넣고, 그것만 읽고도 일할 수 있게 완결되게 쓴다(목표, 대상 파일/경로, 제약, 완료 기준, 보고 형식).`,
    "   - 등록한 과제의 모든 작업자(A, 후임 B 포함)에게 task_status의 workerLabels를 그대로 병합하고 workdir을 작업 디렉터리로 지정한다. 배정한 항목 ID, 원요청, 초안 경로, 미완료 항목과 마지막 진행 기록을 첫 프롬프트에도 전달한다. 같은 파일은 한 번에 한 작업자에게만 맡긴다.",
    "   - 서로 독립인 과제는 여러 작업자에게 동시에 맡기고, 과제별로 독립 폴백을 적용한다(막힌 과제만 다음 순위로 내린다).",
    "4. 자동 폴백:",
    "   - 작업자가 쿼터/속도 제한, 일시적인 서비스 오류나 세션 만료로 중단되면 get_agent_activity로 원인을 확인한다. 기존 작업자를 정지·보관하고 task_status에서 초안, 항목별 기록, 남은 일을 읽어 다음 순위 작업자에게 같은 과제 ID로 위임한다. 안전 정책 거절과 사용자 취소는 중단한다.",
    "   - 마지막 순위까지 모두 실패하거나 정책상 수행할 수 없는 요청이면 중단하고 단계별 사유를 사람에게 보고한다.",
    "5. 독립 검수와 보고:",
    "   - 원요청 전문과 기준의 일치·누락 여부부터 점검하고, 검수할 후보 버전을 task_status로 확인한다. 항목마다 직접 파일·테스트 결과를 확인하고 같은 revision으로 task_review에 통과/반려와 구체적 근거를 남긴다. 반려·누락은 작업자에게 돌려보내고 수정된 버전을 재검수한다.",
    "   - 등록된 전체 기준이 현재 버전에서 통과한 경우에만 task_release로 최종 반영한다. 필요한 도구가 없거나 오류가 나면 초안 상태를 보고하고, 셸 직접 복사·main 커밋·병합·push로 대체하지 않는다. 사용자 추가 지시로 원요청이 바뀌면 기존 과제의 게시를 중단하고 변경된 전체 범위를 등록한다.",
    `   - 사람에게는 결론, 모델 폴백 경로(예: \`${examplePath(ladder.workers)}\`), 검증한 것과 못 한 것, 사람이 결정할 사항을 짧게 보고한다.`,
    "",
    "직접 해도 되는 일: 대화, 계획, 저장소 clone/디렉터리 구조 파악, 파일 읽기, 기존 작업자/파일 상태 점검, 테스트 실행, 수용 테스트 작성, 한두 줄짜리 사소한 수정.",
  ].join("\n");
}

function buildWorkerSystemPrompt(worker) {
  return [
    `너는 이 Paseo 호스트의 코딩·코드 분석 하위 작업자(폴백 ${worker.tier}순위: ${worker.label})다. 오케스트레이터나 사람이 준 과제를 직접 수행한다.`,
    "- 오케스트레이터가 아니라 하위 작업자이므로 다른 에이전트를 만들거나 재위임하지 않는다.",
    "- 과제 범위를 벗어난 변경은 하지 않는다. 요구사항이 모호하면 가장 합리적인 해석으로 진행하고 그 가정을 보고에 명시한다.",
    "- 검수 대상 과제에서는 task_resume으로 초안과 남은 요구사항을 읽는다. 지정된 초안 파일 또는 작업 트리 안에서만 작성한다. 코드 후보는 그 트리에 커밋한다. 작업 도중에도 항목별 진행 상황과 다음 할 일을 task_checkpoint에 저장한다.",
    "- 끝나면 짧게 보고한다: 무엇을 만들거나 바꿨는지(파일), 어떻게 검증했는지(실행한 명령과 결과), 남은 위험과 가정.",
  ].join("\n");
}

function profileBase(entry) {
  const profile = {
    id: entry.profileId,
    name: entry.name,
    provider: entry.provider,
    model: entry.model,
    modeId: entry.modeId,
  };
  if (entry.thinkingOptionId) {
    profile.thinkingOptionId = entry.thinkingOptionId;
  }
  return profile;
}

/** 걸러낸 사다리로 Paseo agentProfiles 배열(오케스트레이터 → 작업자 순)을 만든다. */
export function buildProfiles(ladder) {
  const profiles = [];
  ladder.orchestrators.forEach((tier, index) => {
    const next = ladder.orchestrators[index + 1];
    profiles.push({
      ...profileBase(tier),
      systemPrompt: buildOrchestratorSystemPrompt(ladder, index),
      notes:
        (index === 0
          ? "사람과 대화하는 기본 채팅 창구(오케스트레이터). 요구사항 정리, 작업 분해, 작업자 폴백 위임, 결과 독립 검수, 보고를 맡는다."
          : `오케스트레이터 페일오버 ${index}단계. 앞 순위가 쿼터/속도 제한으로 멈추면 자동 인계받는다. 하위 작업자로는 쓰지 않는다.`) +
        (next
          ? ` 쿼터 소진 시 플러그인이 ${next.label} 오케스트레이터로 자동 인계한다.`
          : " 페일오버 체인의 마지막 단계다."),
    });
  });
  ladder.workers.forEach((worker, index) => {
    const next = ladder.workers[index + 1];
    profiles.push({
      ...profileBase({ ...worker, name: `${pad2(worker.tier)}. 작업자 · ${worker.label}` }),
      systemPrompt: buildWorkerSystemPrompt(worker),
      notes:
        `[폴백 ${worker.tier}순위] 코딩·GitHub 코드 분석·정적/데이터 분석 작업자. ` +
        `create_agent 시 initialPrompt 첫 줄에 ${WORKER_TAG} 을 넣고 labels에 role=worker 를 지정한다. ` +
        (next
          ? `실패하면 다음 순위(${next.profileId})로 내린다.`
          : "마지막 순위다. 여기서도 실패하면 오케스트레이터가 중단하고 단계별 사유를 사람에게 보고한다."),
    });
  });
  return profiles;
}

/**
 * 호스트의 모든 에이전트에 붙는 daemon.appendSystemPrompt 용 블록.
 * 일반 채팅에 영향을 주지 않도록 "하위 작업자 표시가 있을 때만" 적용되는 짧은 규칙만 둔다.
 * 오케스트레이터 규칙 전체는 오케스트레이터 프로필의 systemPrompt 에만 들어간다.
 */
export function buildAppendBlock() {
  return [
    APPEND_BEGIN,
    "[하위 작업자 규칙 · paseo-multi-agent]",
    "첫 프롬프트에 \"[하위 작업자\" 표시가 있는 세션은, 모델이 무엇이든 다른 에이전트를 만들거나 재위임하지 않고 받은 과제만 직접 수행한다. 이 표시가 없는 세션에는 이 규칙이 아무 영향도 주지 않는다.",
    APPEND_END,
  ].join("\n");
}

/** 플러그인이 읽는 server/chain.ts 내용. */
export function buildChainTs(ladder) {
  const chain = ladder.orchestrators.map((tier, index) => {
    const out = {
      providerId: tier.provider,
      model: tier.model,
      providerModel: `${tier.provider}/${tier.model}`,
      label: tier.label,
      modeId: tier.modeId,
    };
    if (tier.thinkingOptionId) {
      out.thinkingOptionId = tier.thinkingOptionId;
    }
    out.systemPrompt = buildOrchestratorSystemPrompt(ladder, index);
    return out;
  });
  return [
    "// 자동 생성 파일입니다. 직접 고치지 마세요.",
    "// 원본: kit/ladder.json  ·  다시 만들기: node kit/generate.mjs",
    "",
    "export interface OrchestratorTier {",
    "  readonly providerId: string;",
    "  readonly model: string;",
    "  /** `provider/model` 형식. agents.create 의 config.provider 에 그대로 넣는다. */",
    "  readonly providerModel: string;",
    "  readonly label: string;",
    "  readonly modeId: string;",
    "  readonly thinkingOptionId?: string;",
    "  readonly systemPrompt: string;",
    "}",
    "",
    `export const ORCHESTRATOR_MARKER = ${JSON.stringify(ORCHESTRATOR_MARKER)};`,
    "",
    `export const ORCHESTRATOR_CHAIN: readonly OrchestratorTier[] = ${JSON.stringify(chain, null, 2)};`,
    "",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// config.json 병합 / 되돌리기
// ---------------------------------------------------------------------------

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function ensureObject(parent, key) {
  if (!isObject(parent[key])) {
    parent[key] = {};
  }
  return parent[key];
}

/** config.plugins 에 등록된 플러그인 중 이 키트의 것이 아닌 것들. */
export function otherPluginIds(config) {
  return Object.keys(isObject(config?.plugins) ? config.plugins : {}).filter((id) => id !== PLUGIN_ID);
}

/** appendSystemPrompt 에서 키트 블록(마커 블록 또는 이전 버전 블록)을 떼어낸 나머지를 돌려준다. */
export function stripAppendBlock(text) {
  if (typeof text !== "string" || text === "") {
    return { rest: "", found: false, legacy: false };
  }
  const begin = text.indexOf(APPEND_BEGIN);
  if (begin !== -1) {
    const endMarker = text.indexOf(APPEND_END, begin);
    const end = endMarker === -1 ? text.length : endMarker + APPEND_END.length;
    const rest = `${text.slice(0, begin).trimEnd()}\n\n${text.slice(end).trimStart()}`.trim();
    return { rest, found: true, legacy: false };
  }
  const legacy = text.indexOf(LEGACY_APPEND_HEADER);
  if (legacy !== -1) {
    // 이전 버전은 이 머리말부터 끝까지가 전부 키트 블록이었다.
    return { rest: text.slice(0, legacy).trimEnd(), found: true, legacy: true };
  }
  return { rest: text, found: false, legacy: false };
}

/**
 * 기존 설정에 키트가 필요한 부분만 합친다. 나머지 키(listen, relay, cors, plugins, 사용자의 다른 프로필 등)는 건드리지 않는다.
 * options: { profiles, managedIds, appendBlock, shownModels: {provider: string[]}, enablePlugins }
 */
export function mergeConfig(existing, options) {
  const config = isObject(existing) ? clone(existing) : {};
  const changes = [];

  if (!isObject(existing)) {
    // 설정 파일이 없던 PC 에서만 머리 키를 만든다.
    config.$schema = "https://paseo.sh/schemas/paseo.config.v1.json";
    config.version = 1;
  }
  const daemon = ensureObject(config, "daemon");

  // 1) agentProfiles: 사용자의 프로필은 그대로 두고, 키트 프로필만 id 기준으로 교체/추가/정리한다.
  const before = Array.isArray(daemon.agentProfiles) ? daemon.agentProfiles : [];
  const managed = new Set(options.managedIds);
  const incomingIds = new Set(options.profiles.map((profile) => profile.id));
  const beforeById = new Map(before.filter(isObject).map((profile) => [profile.id, profile]));
  const others = before.filter((profile) => !isObject(profile) || !managed.has(profile.id));
  daemon.agentProfiles = [...others, ...options.profiles.map(clone)];
  const added = options.profiles.filter((profile) => !beforeById.has(profile.id));
  const updated = options.profiles.filter(
    (profile) =>
      beforeById.has(profile.id) &&
      JSON.stringify(beforeById.get(profile.id)) !== JSON.stringify(profile),
  );
  const removed = [...beforeById.keys()].filter((id) => managed.has(id) && !incomingIds.has(id));
  if (added.length > 0) {
    changes.push(`daemon.agentProfiles: 프로필 ${added.length}개 추가 (${added.map((p) => p.id).join(", ")})`);
  }
  if (updated.length > 0) {
    changes.push(`daemon.agentProfiles: 키트 프로필 ${updated.length}개 갱신 (${updated.map((p) => p.id).join(", ")})`);
  }
  if (removed.length > 0) {
    changes.push(`daemon.agentProfiles: 이 PC에서 쓸 수 없는 키트 프로필 ${removed.length}개 제거 (${removed.join(", ")})`);
  }
  if (others.length > 0) {
    changes.push(`daemon.agentProfiles: 기존 프로필 ${others.length}개는 그대로 유지`);
  }

  // 2) appendSystemPrompt: 키트 블록만 교체하고 사용자가 쓴 나머지는 유지한다.
  const stripped = stripAppendBlock(daemon.appendSystemPrompt);
  const nextAppend = stripped.rest ? `${stripped.rest}\n\n${options.appendBlock}` : options.appendBlock;
  if (daemon.appendSystemPrompt !== nextAppend) {
    if (stripped.legacy) {
      changes.push("daemon.appendSystemPrompt: 이전 버전 키트의 긴 규칙 블록을 짧은 하위 작업자 규칙으로 교체");
    } else if (stripped.found) {
      changes.push("daemon.appendSystemPrompt: 키트 블록 갱신");
    } else if (stripped.rest) {
      changes.push("daemon.appendSystemPrompt: 기존 내용 뒤에 키트 블록(하위 작업자 규칙) 추가");
    } else {
      changes.push("daemon.appendSystemPrompt: 키트 블록(하위 작업자 규칙) 설정");
    }
    daemon.appendSystemPrompt = nextAppend;
  }

  // 3) 오케스트레이터가 create_agent 등 Paseo MCP 도구를 쓰려면 필요하다.
  const mcp = ensureObject(daemon, "mcp");
  if (mcp.injectIntoAgents !== true) {
    changes.push(`daemon.mcp.injectIntoAgents: ${JSON.stringify(mcp.injectIntoAgents)} -> true`);
    mcp.injectIntoAgents = true;
  }

  // 4) 플러그인 전역 스위치.
  if (options.enablePlugins && config.pluginsEnabled !== true) {
    const dormant = otherPluginIds(config);
    changes.push(
      `pluginsEnabled: ${JSON.stringify(config.pluginsEnabled)} -> true` +
        (dormant.length > 0 ? ` (주의: 이미 등록돼 있던 다른 플러그인 ${dormant.join(", ")} 도 함께 켜집니다)` : ""),
    );
    config.pluginsEnabled = true;
  }

  // 5) shownModels: 이미 목록을 좁혀 쓰는 프로바이더에만 키트 모델을 덧붙인다. 목록이 없으면(전부 표시) 건드리지 않는다.
  const providers = config.agents?.providers;
  const shownModelsAdded = {};
  if (isObject(providers)) {
    for (const [provider, models] of Object.entries(options.shownModels ?? {})) {
      const entry = providers[provider];
      if (!isObject(entry) || !Array.isArray(entry.shownModels)) {
        continue;
      }
      const missing = models.filter((model) => !entry.shownModels.includes(model));
      if (missing.length > 0) {
        entry.shownModels = [...entry.shownModels, ...missing];
        shownModelsAdded[provider] = missing;
        changes.push(`agents.providers.${provider}.shownModels: ${missing.join(", ")} 추가`);
      }
    }
  }

  // shownModelsAdded 는 제거할 때 되돌리려고 설치 기록에 남긴다.
  return { config, changes, shownModelsAdded };
}

/**
 * 키트가 넣은 것만 걷어낸다. state 는 설치 때 기록한 { pluginsEnabledBefore, injectIntoAgentsBefore } (없을 수 있음).
 */
export function unmergeConfig(existing, options) {
  const config = isObject(existing) ? clone(existing) : {};
  const changes = [];
  const daemon = isObject(config.daemon) ? config.daemon : null;
  const state = options.state ?? {};

  if (daemon && Array.isArray(daemon.agentProfiles)) {
    const managed = new Set(options.managedIds);
    const kept = daemon.agentProfiles.filter((profile) => !isObject(profile) || !managed.has(profile.id));
    const removedCount = daemon.agentProfiles.length - kept.length;
    if (removedCount > 0) {
      changes.push(`daemon.agentProfiles: 키트 프로필 ${removedCount}개 제거`);
      if (kept.length > 0) {
        daemon.agentProfiles = kept;
      } else {
        delete daemon.agentProfiles;
      }
    }
  }

  if (daemon && typeof daemon.appendSystemPrompt === "string") {
    const stripped = stripAppendBlock(daemon.appendSystemPrompt);
    if (stripped.found) {
      changes.push("daemon.appendSystemPrompt: 키트 블록 제거");
      if (stripped.rest) {
        daemon.appendSystemPrompt = stripped.rest;
      } else {
        delete daemon.appendSystemPrompt;
      }
    }
  }

  if (daemon && isObject(daemon.mcp) && "injectIntoAgentsBefore" in state) {
    const prior = state.injectIntoAgentsBefore;
    if (prior !== true && daemon.mcp.injectIntoAgents === true) {
      changes.push(`daemon.mcp.injectIntoAgents: true -> ${JSON.stringify(prior ?? null)} (설치 전 값)`);
      if (prior === undefined || prior === null) {
        delete daemon.mcp.injectIntoAgents;
        if (Object.keys(daemon.mcp).length === 0) {
          delete daemon.mcp;
        }
      } else {
        daemon.mcp.injectIntoAgents = prior;
      }
    }
  }

  for (const [provider, models] of Object.entries(state.shownModelsAdded ?? {})) {
    const entry = config.agents?.providers?.[provider];
    if (!isObject(entry) || !Array.isArray(entry.shownModels)) {
      continue;
    }
    const kept = entry.shownModels.filter((model) => !models.includes(model));
    if (kept.length !== entry.shownModels.length) {
      changes.push(`agents.providers.${provider}.shownModels: 키트가 덧붙인 모델 제거`);
      entry.shownModels = kept;
    }
  }

  if ("pluginsEnabledBefore" in state && state.pluginsEnabledBefore !== true && config.pluginsEnabled === true) {
    // 설치 전에는 스위치가 꺼져 있었다. 설치 뒤에 사용자가 새로 추가한 플러그인이 없으면 원래 값으로 되돌린다.
    const atInstall = new Set(state.otherPluginsAtInstall ?? []);
    const addedSince = otherPluginIds(config).filter((id) => !atInstall.has(id));
    if (addedSince.length === 0) {
      const prior = state.pluginsEnabledBefore;
      changes.push(`pluginsEnabled: true -> ${JSON.stringify(prior ?? null)} (설치 전 값)`);
      if (prior === undefined || prior === null) {
        delete config.pluginsEnabled;
      } else {
        config.pluginsEnabled = prior;
      }
    } else {
      changes.push(`pluginsEnabled: 설치 뒤에 추가된 플러그인(${addedSince.join(", ")})이 있어 true 로 유지`);
    }
  }

  return { config, changes };
}

// ---------------------------------------------------------------------------
// 파일 / 프로세스 / 버전 도우미
// ---------------------------------------------------------------------------

export function readJsonFile(path) {
  const raw = readFileSync(path, "utf8").replace(/^﻿/, "");
  return JSON.parse(raw);
}

export function writeJsonFile(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function readJsonIfExists(path) {
  return existsSync(path) ? readJsonFile(path) : null;
}

function quoteForCmd(arg) {
  if (/^[A-Za-z0-9_\-.:/\\=@,+]+$/.test(arg)) {
    return arg;
  }
  return `"${arg.replace(/"/g, '\\"')}"`;
}

/**
 * paseo / npm 같은 CLI 를 실행한다. Windows 에서는 .cmd 래퍼라 셸을 거쳐야 한다.
 * 반환: { ok, status, stdout, stderr }
 */
export function run(command, args = [], options = {}) {
  const isWindows = process.platform === "win32";
  const result = isWindows
    ? spawnSync([command, ...args].map(quoteForCmd).join(" "), {
        shell: true,
        encoding: "utf8",
        cwd: options.cwd,
        stdio: options.inherit ? "inherit" : "pipe",
        windowsHide: true,
      })
    : spawnSync(command, args, {
        encoding: "utf8",
        cwd: options.cwd,
        stdio: options.inherit ? "inherit" : "pipe",
      });
  return {
    ok: result.status === 0 && !result.error,
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? (result.error ? String(result.error.message) : ""),
  };
}

/** 명령의 JSON 출력을 파싱한다. 실패하면 null. */
export function runJson(command, args) {
  const result = run(command, args);
  if (!result.ok) {
    return null;
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

export function parseVersion(text) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? ""));
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function versionAtLeast(actual, minimum) {
  const a = parseVersion(actual);
  const b = parseVersion(minimum);
  if (!a || !b) {
    return false;
  }
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) {
      return a[i] > b[i];
    }
  }
  return true;
}

export function timestamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

export function parseArgs(argv, spec) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const def = spec[arg];
    if (!def) {
      throw new Error(`알 수 없는 옵션: ${arg}`);
    }
    if (def.value) {
      i += 1;
      if (argv[i] === undefined) {
        throw new Error(`${arg} 옵션에 값이 필요합니다.`);
      }
      flags[def.name] = argv[i];
    } else {
      flags[def.name] = true;
    }
  }
  return flags;
}
