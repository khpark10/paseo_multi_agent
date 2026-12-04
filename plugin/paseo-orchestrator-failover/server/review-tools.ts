import { defineAgentTool, type AgentToolContext, type PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { z } from "zod";
import { ReviewTask, taskNames } from "./review-store";

import { REVIEW_OWNER } from "./failover";
const STEP = "paseo-orchestrator-failover.step";
const taskId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const itemId = z.string().regex(/^[1-9]\d*$/);
const nonempty = z.string().trim().min(1);

export async function attachReviewTools({ request }: { request: PluginSessionOpenRequest }) {
  if (request.purpose !== "interactive") return;
  const worker = request.labels.role === "worker";
  const manager = !worker && !request.background && typeof request.metadata[STEP] === "number";
  if (!manager && !(worker && request.labels.review_owner && request.labels.review_task)) return;
  const owner = worker ? request.labels.review_owner : String(request.metadata[REVIEW_OWNER] ?? request.agentId);
  const task = (id: string) => new ReviewTask(owner, id);
  function checked(ctx: AgentToolContext, action: () => unknown) {
    if (ctx.agent.id !== request.agentId || (manager && (ctx.agent.parentAgentId || ctx.agent.background))) {
      return { isError: true, text: "이 에이전트에는 해당 과제 권한이 없습니다." };
    }
    try {
      return { text: JSON.stringify(action()) };
    } catch (error) {
      return { isError: true, text: error instanceof Error ? error.message : String(error) };
    }
  }

  if (worker) {
    const assigned = task(request.labels.review_task);
    const tools = [
      defineAgentTool({
        name: "task_resume", description: "배정된 초안 경로, 원요청, 항목별 진행 기록과 남은 검수를 읽는다.",
        input: z.object({}), execute: (_, ctx) => checked(ctx, () => assigned.status()),
      }),
      defineAgentTool({
        name: "task_checkpoint", description: "지정된 요구사항에 작업 진행도와 다음 할 일을 기록한다.",
        input: z.object({ id: itemId, ready: z.boolean(), note: nonempty }),
        execute: (p, ctx) => checked(ctx, () => assigned.checkpoint(p.id, {
          ready: p.ready, note: p.note, worker: ctx.agent.id,
        })),
      }),
    ];
    return { ...request, tools: [...request.tools, ...tools], appendSystemPrompt: [
      ...(request.appendSystemPrompt ?? []),
      "먼저 task_resume을 호출한다. 반환된 초안 경로에서 작업하고 항목별로 task_checkpoint에 남은 일을 기록한다. 최종 파일과 main은 오케스트레이터의 task_release가 반영한다.",
    ] };
  }

  const tools = [
    defineAgentTool({
      name: "task_open", description: "위임 전에 원요청 전체와 모든 수용 기준을 고정하고 보고서 초안 또는 detached Git worktree를 준비한다. target은 최종 보고서 상대경로 또는 main 저장소 루트(. 허용).",
      input: z.object({ task: taskId, request: nonempty, requirements: z.array(nonempty).min(1),
        kind: z.enum(["report", "merge"]), target: nonempty }),
      execute: (p, ctx) => checked(ctx, () => ({
        ...task(p.task).open(ctx.agent.cwd, p), workerLabels: { role: "worker", review_owner: owner, review_task: p.task },
      })),
    }),
    defineAgentTool({
      name: "task_status", description: "ID 생략 시 이 인계 체인의 과제 목록. ID 지정 시 초안, 기준, 작업 기록, 현재 버전 및 검수 상태.",
      input: z.object({ task: taskId.optional() }),
      execute: (p, ctx) => checked(ctx, () => p.task ? { ...task(p.task).status(),
        workerLabels: { role: "worker", review_owner: owner, review_task: p.task } } : taskNames(owner)),
    }),
    defineAgentTool({
      name: "task_review", description: "원요청과 대조해 직접 확인한 한 항목의 통과 또는 반려 근거를 현재 후보 버전에 기록한다.",
      input: z.object({ task: taskId, id: itemId, revision: nonempty, passed: z.boolean(), evidence: nonempty }),
      execute: (p, ctx) => checked(ctx, () => task(p.task).review(p.id, {
        revision: p.revision, passed: p.passed, evidence: p.evidence, reviewer: ctx.agent.id,
      })),
    }),
    defineAgentTool({
      name: "task_release", description: "동일 버전의 모든 항목을 승인한 경우에만 최종 보고서를 게시하거나 로컬 main을 fast-forward한다.",
      input: z.object({ task: taskId, revision: nonempty }),
      execute: (p, ctx) => checked(ctx, () => task(p.task).release(p.revision)),
    }),
  ];
  return { ...request, tools: [...request.tools, ...tools] };
}
