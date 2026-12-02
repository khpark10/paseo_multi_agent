import type { PluginServerContext } from "@getpaseo/plugin/server";
import { handleTurnAfter } from "./server/failover";

declare const console: {
  log(...args: unknown[]): void;
  error(...args: unknown[]): void;
};

export default function contribute(server: PluginServerContext) {
  const remove = server.addHook("agent.turn.after", handleTurnAfter);
  console.log("[paseo-orchestrator-failover] Loaded agent.turn.after auto-failover hook.");
  return () => {
    remove();
  };
}
