import {
  type PluginServerContext,
  execCommand,
  spawnProcess,
  terminateProcess,
} from "@getpaseo/plugin/server";
import { hostname } from "node:os";
import { followSessions, sendMessage, startSession, watchAgents } from "./server/bridge";
import { DEFAULT_BINARY } from "./server/default-binary";
import { repoFromRemote } from "./server/repo";
import { ViewServer } from "./server/view-server";
import {
  bridgeSettings,
  sendMessageRpc,
  sessionsSubscription,
  startSessionRpc,
} from "./shared/contracts";
import { repoOfRpc, viewUrlRpc } from "./shared/view";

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

  const view = new ViewServer(
    (command, args) => spawnProcess(command, args, { stdio: "pipe", env: process.env }),
    (child) => terminateProcess(child, "SIGTERM"),
    (message) => console.error(`[beads-graph] ${message}`),
    undefined,
    DEFAULT_BINARY,
  );

  server.handle(viewUrlRpc, async () => {
    const state = await settings.read();
    if (state.status !== "ready") throw new Error(`beads-graph settings: ${state.error}`);
    const override = state.values.viewUrl.trim();
    return { url: override || (await view.url(state.values)) };
  });

  server.handle(repoOfRpc, async ({ directory }) => {
    try {
      const { stdout } = await execCommand("git", ["-C", directory, "remote", "get-url", "origin"], {
        timeout: 5_000,
      });
      return { repo: repoFromRemote(stdout) };
    } catch {
      return { repo: null };
    }
  });

  return () => view.stop();
}
