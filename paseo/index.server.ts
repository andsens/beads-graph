import type { PluginServerContext } from "@getpaseo/plugin/server";
import { hostname } from "node:os";
import { followSessions, sendMessage, startSession, watchAgents } from "./server/bridge";
import {
  bridgeSettings,
  sendMessageRpc,
  sessionsSubscription,
  startSessionRpc,
} from "./shared/contracts";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(bridgeSettings);
  const where = hostname();

  server.handle(sessionsSubscription, (_input, { paseo, push, signal }) => {
    const stop = followSessions(
      (events) => watchAgents(paseo, events),
      where,
      (sessions) => void push({ sessions }),
      (message, error) => console.error(`[beads-graph] ${message}:`, error),
    );
    signal.addEventListener("abort", () => void stop(), { once: true });
  });

  server.handle(startSessionRpc, async (input, { paseo }) => {
    const state = await settings.read();
    if (state.status !== "ready") throw new Error(`beads-graph settings: ${state.error}`);
    return { sessionId: await startSession(paseo, state.values, input) };
  });

  server.handle(sendMessageRpc, async ({ sessionId, text }, { paseo }) => {
    await sendMessage(paseo, sessionId, text);
    return {};
  });

  return () => {};
}
