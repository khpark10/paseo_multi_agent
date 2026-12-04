import type { PluginServerContext } from "@getpaseo/plugin/server";
import { handleCreateBefore, handleTurnAfter } from "./server/failover";

import { attachReviewTools } from "./server/review-tools";

declare const console: {
  log(...args: unknown[]): void;
  error(...args: unknown[]): void;
};

export default function contribute(server: PluginServerContext) {
  // 오케스트레이터 프로필로 만든 에이전트에 단계 표시를 남긴다.
  const removeCreate = server.addHook("agent.create.before", handleCreateBefore);
  // 표시가 있는 오케스트레이터가 쿼터/속도 제한으로 멈추면 다음 단계로 인계한다.
  const removeTools = server.addHook("agent.open.before", attachReviewTools);
  const removeTurn = server.addHook("agent.turn.after", handleTurnAfter);
  console.log("[paseo-orchestrator-failover] Loaded create.before tagging and turn.after auto-failover hooks.");
  return () => {
    removeTools();
    removeCreate();
    removeTurn();
  };
}
