// 페일오버 플러그인을 가짜 Paseo 컨텍스트로 돌려 보는 테스트. 실제 데몬은 건드리지 않는다.
// 실행: node --test kit/test/     (TypeScript 를 바로 읽으므로 Node.js 23.6 이상 필요)

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { ORCHESTRATOR_MARKER, PLUGIN_SOURCE_DIR } from "../lib.mjs";

// 플러그인 소스는 번들러 방식으로 확장자 없이 import 하므로, 테스트에서만 .ts 를 붙여 준다.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (specifier.startsWith(".") && !/\.[a-z]+$/i.test(specifier)) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw err;
    }
  },
});

const { handleCreateBefore, handleTurnAfter, resolveStepForConfig } = await import(
  pathToFileURL(join(PLUGIN_SOURCE_DIR, "server", "failover.ts")).href
);
const { attachReviewTools } = await import(pathToFileURL(join(PLUGIN_SOURCE_DIR, "server", "review-tools.ts")).href);
const { ORCHESTRATOR_CHAIN } = await import(pathToFileURL(join(PLUGIN_SOURCE_DIR, "server", "chain.ts")).href);

const STEP = "paseo-orchestrator-failover.step";
const HANDED = "paseo-orchestrator-failover.handedOffTo";
const QUOTA_FAILURE = { kind: "failed", error: { code: "429", message: "RESOURCE_EXHAUSTED: quota exceeded" } };

function agent(overrides = {}) {
  return {
    id: "agent-source-1",
    workspaceId: "ws-1",
    parentAgentId: null,
    provider: "antigravity",
    cwd: "/work",
    title: "저장소 분석",
    background: false,
    metadata: { [STEP]: 0 },
    ...overrides,
  };
}

function fakeContext({ entries = [], refreshedMetadata = {}, siblings = [] } = {}) {
  const calls = { created: [], setMetadata: [], refetch: [] };
  const create = (via) => async (options) => {
    calls.created.push({ via, options });
    return { id: "agent-next-1" };
  };
  const paseo = {
    agents: {
      ref: () => ({
        timeline: {
          refetch: async (options) => {
            calls.refetch.push(options);
            return { entries };
          },
        },
        refresh: async () => ({ agent: { metadata: refreshedMetadata } }),
        setMetadata: async (patch) => {
          calls.setMetadata.push(patch);
        },
      }),
      list: async () => ({ entries: siblings.map((a) => ({ agent: a })) }),
      create: create("agents"),
    },
    workspaces: { ref: () => ({ agents: { create: create("workspace") } }) },
  };
  return { context: { paseo, signal: new AbortController().signal }, calls };
}

const orchestratorPrompt = `${ORCHESTRATOR_MARKER}\n너는 오케스트레이터다.`;

test("create.before: 오케스트레이터 프로필로 만든 에이전트에만 단계를 표시한다", async () => {
  const tagged = await handleCreateBefore({
    request: {
      config: { provider: "antigravity", model: "gemini-4-neon", cwd: "/w", systemPrompt: orchestratorPrompt },
      metadata: { other: 1 },
      workspaceId: "ws-1",
    },
  });
  assert.equal(tagged.metadata[STEP], 0);
  assert.equal(tagged.metadata.other, 1, "다른 플러그인의 메타데이터는 유지");
  assert.equal(tagged.config.systemPrompt, orchestratorPrompt);

  const plainChat = await handleCreateBefore({
    request: { config: { provider: "antigravity", model: "gemini-4-neon", cwd: "/w" }, metadata: {}, workspaceId: null },
  });
  assert.equal(plainChat, undefined, "일반 채팅은 표시하지 않는다");

  const worker = await handleCreateBefore({
    request: {
      config: { provider: "antigravity", model: "gemini-4-neon", cwd: "/w", systemPrompt: "너는 하위 작업자다." },
      metadata: {},
      workspaceId: "ws-1",
    },
  });
  assert.equal(worker, undefined, "하위 작업자는 표시하지 않는다");
});

test("create.before: 단계 계산과 방어 동작", async () => {
  assert.equal(resolveStepForConfig("codex", "gpt-6.2-sol"), 1);
  assert.equal(resolveStepForConfig("codex/gpt-6-sol", undefined), 2);
  assert.equal(resolveStepForConfig("claude", "claude-opus-5-5"), 3);
  assert.equal(resolveStepForConfig("antigravity", "gemini-4-carbon"), 0, "모델을 바꿔도 같은 프로바이더 첫 단계");
  assert.equal(resolveStepForConfig("copilot", "x"), -1, "체인에 없는 프로바이더는 체인 앞");

  const alreadyTagged = await handleCreateBefore({
    request: {
      config: { provider: "codex", model: "gpt-6.2-sol", cwd: "/w", systemPrompt: orchestratorPrompt },
      metadata: { [STEP]: 1 },
      workspaceId: "ws-1",
    },
  });
  assert.equal(alreadyTagged, undefined, "페일오버가 만든 에이전트의 단계는 그대로 둔다");

  // 훅이 예외를 던지면 에이전트 생성이 막히므로, 이상한 입력에도 조용히 넘어가야 한다.
  const broken = await handleCreateBefore({ request: { config: null, metadata: {}, workspaceId: null } });
  assert.equal(broken, undefined);
});

test("turn.after: 표시 없는 일반 Antigravity 채팅은 쿼터 오류가 나도 인계하지 않는다", async () => {
  const { context, calls } = fakeContext();
  await handleTurnAfter({ agent: agent({ metadata: {} }), turnId: "t1", outcome: QUOTA_FAILURE }, context);
  assert.equal(calls.created.length, 0);
  assert.equal(calls.refetch.length, 0);
});

test("turn.after: 하위 에이전트·백그라운드·취소·이미 인계한 경우는 건너뛴다", async () => {
  const cases = [
    { agent: agent({ parentAgentId: "parent" }), outcome: QUOTA_FAILURE },
    { agent: agent({ background: true }), outcome: QUOTA_FAILURE },
    { agent: agent(), outcome: { kind: "canceled", reason: "user" } },
    { agent: agent({ metadata: { [STEP]: 0, [HANDED]: "agent-x" } }), outcome: QUOTA_FAILURE },
  ];
  for (const c of cases) {
    const { context, calls } = fakeContext();
    await handleTurnAfter({ agent: c.agent, turnId: "t1", outcome: c.outcome }, context);
    assert.equal(calls.created.length, 0);
  }
});

test("turn.after: 쿼터와 무관한 실패는 인계하지 않는다", async () => {
  const { context, calls } = fakeContext({
    entries: [{ turnId: "t1", item: { type: "error", message: "connect ECONNREFUSED 127.0.0.1:4290" } }],
  });
  await handleTurnAfter(
    { agent: agent(), turnId: "t1", outcome: { kind: "failed", error: { message: "tool crashed on port 14290" } } },
    context,
  );
  assert.equal(calls.created.length, 0);
});

test("turn.after: 쿼터 실패 시 다음 단계로 인계하고, 긴 세션에서도 첫 요청을 넘긴다", async () => {
  const entries = [{ turnId: "t0", item: { type: "user_message", text: "저장소 X 를 분석해서 보고서를 써줘" } }];
  for (let i = 0; i < 300; i += 1) {
    entries.push({ turnId: "t1", item: { type: "tool_call", name: "shell" } });
  }
  entries.push({ turnId: "t1", item: { type: "assistant_message", text: "W01 에 위임했고 결과를 기다리는 중" } });
  const { context, calls } = fakeContext({
    entries,
    siblings: [
      { id: "worker-abc123", workspaceId: "ws-1", provider: "claude", model: "claude-fable-5-2", status: "running", title: "[W01:Fable 5.2] 분석" },
      { id: "other-ws", workspaceId: "ws-2", provider: "codex", model: null, status: "idle", title: "무관" },
    ],
  });

  await handleTurnAfter({ agent: agent(), turnId: "t1", outcome: QUOTA_FAILURE }, context);

  assert.equal(calls.created.length, 1);
  const { via, options } = calls.created[0];
  assert.equal(via, "workspace");
  assert.equal(options.config.provider, ORCHESTRATOR_CHAIN[1].providerModel);
  assert.equal(options.config.modeId, ORCHESTRATOR_CHAIN[1].modeId);
  assert.ok(options.config.systemPrompt.includes(ORCHESTRATOR_MARKER), "다음 오케스트레이터도 규칙 프롬프트를 받는다");
  assert.equal(options.metadata[STEP], 1);
  assert.equal(options.labels.role, "orchestrator");
  assert.equal(options.metadata["paseo-orchestrator-failover.reviewOwner"], "agent-source-1");
  assert.ok(options.prompt.includes("task_status"));
  assert.match(options.title, /^\[Failover: /);
  assert.ok(options.prompt.includes("저장소 X 를 분석해서 보고서를 써줘"), "첫 사용자 요청이 인계 프롬프트에 있어야 한다");
  assert.ok(options.prompt.includes("W01 에 위임했고"));
  assert.ok(options.prompt.includes("[W01:Fable 5.2] 분석"));
  assert.ok(!options.prompt.includes("무관"), "다른 워크스페이스의 에이전트는 넣지 않는다");
  assert.deepEqual(calls.setMetadata, [{ [HANDED]: "agent-next-1" }]);
});

test("turn.after: 턴은 끝났지만 타임라인에 쿼터 오류 항목이 있으면 인계한다", async () => {
  const { context, calls } = fakeContext({
    entries: [
      { turnId: "t1", item: { type: "user_message", text: "분석해줘" } },
      { turnId: "t1", item: { type: "error", message: "API Error: 429 Too Many Requests" } },
    ],
  });
  await handleTurnAfter({ agent: agent({ workspaceId: null }), turnId: "t1", outcome: { kind: "completed" } }, context);
  assert.equal(calls.created.length, 1);
  assert.equal(calls.created[0].via, "agents");
  assert.equal(calls.created[0].options.cwd, "/work");
});

test("turn.after: 다른 훅 실행이 먼저 인계했으면 중복으로 만들지 않는다", async () => {
  const { context, calls } = fakeContext({ refreshedMetadata: { [HANDED]: "agent-y" } });
  await handleTurnAfter({ agent: agent(), turnId: "t1", outcome: QUOTA_FAILURE }, context);
  assert.equal(calls.created.length, 0);
});

test("turn.after: 체인의 마지막 단계는 더 인계하지 않는다", async () => {
  const last = ORCHESTRATOR_CHAIN.length - 1;
  const { context, calls } = fakeContext();
  await handleTurnAfter({ agent: agent({ metadata: { [STEP]: last } }), turnId: "t1", outcome: QUOTA_FAILURE }, context);
  assert.equal(calls.created.length, 0);
});

test("두 번째 오케스트레이터 인계도 최초 과제 소유자를 유지한다", async () => {
  const { context, calls } = fakeContext();
  const owner = "paseo-orchestrator-failover.reviewOwner";
  await handleTurnAfter({ agent: agent({ metadata: { [STEP]: 1, [owner]: "original" } }),
    outcome: QUOTA_FAILURE, turnId: "t2" }, context);
  assert.equal(calls.created[0].options.metadata[owner], "original");
});

test("작업자가 열 수 있는 도구에는 검수·게시가 없고 자식은 관리자 호출도 거부된다", async () => {
  const request = { purpose: "interactive", background: false, agentId: "a", tools: [],
    metadata: { [STEP]: 0 }, labels: {}, cwd: "/work" };
  const manager = await attachReviewTools({ request });
  assert.ok(manager.tools.some(t => t.name === "task_release"));
  const result = await manager.tools.find(t => t.name === "task_release").execute(
    { task: "example", revision: "123" }, { agent: agent({ id: "a", parentAgentId: "parent" }) });
  assert.equal(result.isError, true);
  const worker = await attachReviewTools({ request: { ...request,
    labels: { role: "worker", review_owner: "parent", review_task: "example" } } });
  assert.deepEqual(worker.tools.map(t => t.name), ["task_resume", "task_checkpoint"]);
  assert.equal(await attachReviewTools({ request: { ...request, metadata: {} } }), undefined);
});

test("등록된 도구로 A → B, 429 후 새 오케스트레이터까지 같은 과제를 이어서 최종 게시한다", async t => {
  const root = mkdtempSync(join(tmpdir(), "paseo-tools-"));
  const oldHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = join(root, "home");
  t.after(() => {
    if (oldHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = oldHome;
    rmSync(root, { recursive: true, force: true });
  });
  const workspace = join(root, "work");
  mkdirSync(workspace);
  async function session(id, metadata, labels = {}, parentAgentId = null) {
    const request = { agentId: id, cwd: workspace, metadata, labels, background: false,
      tools: [], purpose: "interactive" };
    const opened = await attachReviewTools({ request });
    return async (name, input) => {
      const tool = opened.tools.find(t => t.name === name);
      const result = await tool.execute(tool.input.parse(input), {
        agent: agent({ id, cwd: workspace, metadata, parentAgentId }),
      });
      if (result.isError) throw new Error(result.text);
      return JSON.parse(result.text);
    };
  }
  const first = await session("agent-source-1", { [STEP]: 0 });
  const plan = { task: "report", kind: "report", target: "final.md",
    request: "Count and sum the entries", requirements: ["count", "sum"] };
  const task = await first("task_open", plan);
  const a = await session("worker-a", {}, task.workerLabels, "agent-source-1");
  writeFileSync((await a("task_resume", {})).draft, "count=2");
  await a("task_checkpoint", { id: "1", ready: true, note: "counted two entries; sum remains" });
  const b = await session("worker-b", {}, task.workerLabels, "agent-source-1");
  const draft = await b("task_resume", {});
  assert.equal(draft.requirements[0].progress.worker, "worker-a");
  assert.equal(draft.requirements[1].review, null);
  assert.equal(readFileSync(draft.draft, "utf8"), "count=2");
  writeFileSync(draft.draft, "count=2, sum=7");
  const revision = (await b("task_checkpoint", { id: "2", ready: true, note: "3 + 4 = 7" })).revision;
  const input = { task: "report", revision };
  await first("task_review", { ...input, id: "1", passed: true, evidence: "Verified both entries" });
  const { context, calls } = fakeContext();
  await handleTurnAfter({ agent: agent({ cwd: workspace }), outcome: QUOTA_FAILURE, turnId: "partial-review" }, context);
  const next = await session("agent-next-1", calls.created[0].options.metadata);
  assert.deepEqual(await next("task_status", {}), ["report"]);
  assert.equal((await next("task_status", { task: "report" })).requirements[0].review.reviewer, "agent-source-1");
  await assert.rejects(next("task_release", input), /모든 요구사항/);
  assert.equal(existsSync(join(workspace, "final.md")), false);
  await next("task_review", { ...input, id: "2", passed: true, evidence: "Recomputed 3 + 4 = 7" });
  await next("task_release", input);
  assert.equal(readFileSync(join(workspace, "final.md"), "utf8"), "count=2, sum=7");
});
