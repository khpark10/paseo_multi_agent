// 설정 병합·되돌리기와 사다리 걸러내기 테스트. 실행: node --test kit/test/

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  APPEND_BEGIN,
  LEGACY_APPEND_HEADER,
  ORCHESTRATOR_MARKER,
  PLUGIN_ID,
  buildAppendBlock,
  buildProfiles,
  filterLadder,
  loadLadder,
  managedProfileIds,
  mergeConfig,
  unmergeConfig,
  versionAtLeast,
} from "../lib.mjs";

const ladder = loadLadder();
const kit = (l = ladder) => ({
  profiles: buildProfiles(l),
  managedIds: managedProfileIds(ladder),
  appendBlock: buildAppendBlock(),
  shownModels: { claude: ["claude-fable-5-2"], codex: ["gpt-6.2-sol"] },
  enablePlugins: true,
});

const friendConfig = () => ({
  version: 1,
  daemon: {
    listen: "0.0.0.0:7000",
    relay: { enabled: true },
    appendSystemPrompt: "항상 한국어로 답한다.",
    agentProfiles: [{ id: "my-reviewer", name: "내 리뷰어", provider: "claude" }],
  },
  plugins: { "someone-else": { enabled: true, path: "/x", source: "directory" } },
  agents: { providers: { claude: { shownModels: ["claude-sonnet-5-5"] }, codex: { order: 2 } } },
});

test("병합: 친구의 기존 설정은 그대로 두고 키트 항목만 더한다", () => {
  const before = friendConfig();
  const { config, changes } = mergeConfig(before, kit());

  assert.equal(config.daemon.listen, "0.0.0.0:7000");
  assert.deepEqual(config.daemon.relay, { enabled: true }, "relay 설정을 끄지 않는다");
  assert.deepEqual(config.plugins, before.plugins, "다른 플러그인 등록을 지우지 않는다");
  assert.equal(config.daemon.agentProfiles[0].id, "my-reviewer", "기존 프로필 유지");
  assert.equal(config.daemon.agentProfiles.length, 1 + ladder.orchestrators.length + ladder.workers.length);
  assert.ok(config.daemon.appendSystemPrompt.startsWith("항상 한국어로 답한다."), "기존 프롬프트 유지");
  assert.ok(config.daemon.appendSystemPrompt.includes(APPEND_BEGIN));
  assert.equal(config.pluginsEnabled, true);
  assert.equal(config.daemon.mcp.injectIntoAgents, true);
  assert.deepEqual(config.agents.providers.claude.shownModels, ["claude-sonnet-5-5", "claude-fable-5-2"]);
  assert.equal(config.agents.providers.codex.shownModels, undefined, "목록이 없던 프로바이더는 좁히지 않는다");
  assert.ok(changes.length > 0);
  assert.deepEqual(before, friendConfig(), "입력 객체를 바꾸지 않는다");
});

test("병합: 두 번 실행해도 결과가 같다", () => {
  const once = mergeConfig(friendConfig(), kit()).config;
  const twice = mergeConfig(once, kit());
  assert.deepEqual(twice.config, once);
  assert.deepEqual(
    twice.changes.filter((c) => !c.includes("그대로 유지")),
    [],
  );
});

test("병합: 설정 파일이 없던 PC 에서도 동작한다", () => {
  const { config } = mergeConfig(null, kit());
  assert.equal(config.version, 1);
  assert.equal(config.daemon.agentProfiles.length, ladder.orchestrators.length + ladder.workers.length);
  assert.equal(config.daemon.relay, undefined, "relay 같은 키를 새로 만들지 않는다");
});

test("병합: 이전 버전 키트의 긴 규칙 블록을 짧은 블록으로 바꾼다", () => {
  const legacy = { daemon: { appendSystemPrompt: `${LEGACY_APPEND_HEADER}\n1. 아주 긴 규칙...`, agentProfiles: [] } };
  const { config } = mergeConfig(legacy, kit());
  assert.ok(!config.daemon.appendSystemPrompt.includes(LEGACY_APPEND_HEADER));
  assert.equal(config.daemon.appendSystemPrompt, buildAppendBlock());
});

test("프로필: 오케스트레이터에만 표시가 들어가고 사다리 순서를 따른다", () => {
  const profiles = buildProfiles(ladder);
  const orchestrators = profiles.slice(0, ladder.orchestrators.length);
  const workers = profiles.slice(ladder.orchestrators.length);
  assert.ok(orchestrators.every((p) => p.systemPrompt.startsWith(ORCHESTRATOR_MARKER)));
  assert.ok(workers.every((p) => !p.systemPrompt.includes(ORCHESTRATOR_MARKER)));
  assert.deepEqual(workers.map((p) => p.id), ladder.workers.map((w) => w.profileId));
  const argon = workers.find((p) => p.id === "worker-07-argon");
  assert.equal("thinkingOptionId" in argon, false, "thinkingOptionId 가 없는 단계는 키를 만들지 않는다");
  // 오케스트레이터 프롬프트는 사다리의 모든 작업자를 순서대로 나열한다.
  const positions = ladder.workers.map((w) => orchestrators[0].systemPrompt.indexOf(w.profileId));
  assert.ok(positions.every((p) => p !== -1));
  assert.deepEqual([...positions].sort((a, b) => a - b), positions);
});

test("걸러내기: 구독이 없는 프로바이더와 목록에 없는 모델의 단계를 뺀다", () => {
  const { ladder: filtered, dropped } = filterLadder(ladder, {
    antigravity: { available: false, reason: "미로그인" },
    claude: { available: true, models: new Set(["claude-fable-5-2", "claude-opus-5-5"]) },
    codex: { available: true, models: null },
  });
  assert.ok(filtered.orchestrators.every((o) => o.provider !== "antigravity"));
  assert.equal(filtered.orchestrators[0].profileId, "codex-orchestrator");
  assert.ok(!filtered.workers.some((w) => w.model === "claude-fable-5-1"));
  assert.ok(filtered.workers.some((w) => w.model === "claude-fable-5-2"));
  assert.equal(filtered.workers.filter((w) => w.provider === "codex").length, 5, "목록을 못 읽은 프로바이더는 유지");
  assert.ok(dropped.length >= 4);

  // 걸러낸 사다리로 병합하면, 전에 설치돼 있던 사용 불가 프로필은 정리된다.
  const full = mergeConfig(null, kit()).config;
  const narrowed = mergeConfig(full, kit(filtered)).config;
  const ids = narrowed.daemon.agentProfiles.map((p) => p.id);
  assert.ok(!ids.includes("neon-orchestrator"));
  assert.ok(!ids.includes("worker-09-neon"));
  assert.ok(ids.includes("worker-01-fable-5-2"));
});

test("되돌리기: 키트 항목만 걷어내고 설치 전 값으로 복원한다", () => {
  const original = friendConfig();
  const { config: installed, shownModelsAdded } = mergeConfig(original, kit());
  installed.plugins[PLUGIN_ID] = { enabled: true, path: "/p", source: "directory" };
  const state = {
    pluginsEnabledBefore: null,
    injectIntoAgentsBefore: null,
    otherPluginsAtInstall: ["someone-else"],
    shownModelsAdded,
  };
  const { config } = unmergeConfig(installed, { managedIds: managedProfileIds(ladder), state });
  delete config.plugins[PLUGIN_ID]; // 실제로는 `paseo plugin remove` 가 지운다
  assert.deepEqual(config, original, "설치 전 설정과 완전히 같아야 한다");

  // 설치 뒤에 사용자가 다른 플러그인을 추가했다면 스위치를 끄지 않는다.
  installed.plugins["added-later"] = { enabled: true, path: "/y", source: "directory" };
  const kept = unmergeConfig(installed, { managedIds: managedProfileIds(ladder), state }).config;
  assert.equal(kept.pluginsEnabled, true);
});

test("되돌리기: 키트만 쓰던 PC 는 플러그인 스위치도 원래대로 끈다", () => {
  const installed = mergeConfig(null, kit()).config;
  const { config } = unmergeConfig(installed, {
    managedIds: managedProfileIds(ladder),
    state: { pluginsEnabledBefore: null, injectIntoAgentsBefore: null },
  });
  assert.equal(config.pluginsEnabled, undefined);
  assert.equal(config.daemon.mcp, undefined);
  assert.equal(config.daemon.agentProfiles, undefined);
  assert.equal(config.daemon.appendSystemPrompt, undefined);
});

test("버전 비교", () => {
  assert.equal(versionAtLeast("0.18.2", "0.18.2"), true);
  assert.equal(versionAtLeast("0.19.0", "0.18.2"), true);
  assert.equal(versionAtLeast("0.18.1", "0.18.2"), false);
  assert.equal(versionAtLeast("paseo 1.0.0\n", "0.18.2"), true);
  assert.equal(versionAtLeast("unknown", "0.18.2"), false);
});
