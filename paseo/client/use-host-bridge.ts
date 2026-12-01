import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { useEffect, useMemo, useRef } from "react";
import { answerRpc, autoArchiveRpc, changeIconRpc, modelsRpc, reorderRpc, sendMessageRpc, sessionsSubscription, startSessionRpc } from "../shared/contracts";
import { type HostBridge, createHostBridge } from "./bridge";
import type { Capability, ThemeMode } from "./protocol";

export interface HostBridgeConfig {
  /** Shows an agent in Paseo; without it, the view gets no open control. */
  openAgent?: (agentId: string) => void;
  /** Where a start opens its agent; null hides the start control. */
  startIn: { workspaceId?: string; cwd?: string } | null;
  theme: ThemeMode;
  onError?: (error: unknown) => void;
}

/**
 * The bridge for one embedded view: sessions from the plugin server, starts and messages through
 * its RPCs. Wire `onMessage` and `onPoster` to `EmbeddedView`.
 */
export function useHostBridge(config: HostBridgeConfig) {
  const startSession = useRpc(startSessionRpc);
  const sendMessage = useRpc(sendMessageRpc);
  const reorder = useRpc(reorderRpc);
  const autoArchive = useRpc(autoArchiveRpc);
  const answer = useRpc(answerRpc);
  const changeIcon = useRpc(changeIconRpc);
  const models = useRpc(modelsRpc);
  const latest = useRef(config);
  latest.current = config;
  const poster = useRef<((message: unknown) => void) | null>(null);

  const capabilities = useMemo(() => {
    const list: Capability[] = ["sessions", "send-message", "answer", "change-icon"];
    if (config.openAgent) list.push("open-session");
    if (config.startIn) list.push("start-session", "reorder", "auto-archive");
    return list;
  }, [config.openAgent !== undefined, config.startIn !== null]);

  const bridge = useRef<HostBridge | null>(null);
  if (!bridge.current) {
    bridge.current = createHostBridge({
      post: (message) => poster.current?.(message),
      capabilities,
      openSession: (agentId) => latest.current.openAgent?.(agentId),
      startSession: async (nodeId, pick) => {
        const where = latest.current.startIn;
        if (!where) return;
        // The new agent shows up through `sessions`; the user stays in the view.
        await startSession({ nodeId, ...where, ...pick });
      },
      sendMessage: (sessionId, text) => sendMessage({ sessionId, text }),
      answer: (input) => answer(input),
      changeIcon: (nodeId, text) => changeIcon({ nodeId, text }),
      reorder: async (scope, options) => {
        const where = latest.current.startIn;
        if (!where) return;
        // The placer shows up in Paseo; the view moves its nodes as they are placed.
        await reorder({ scope, ...options, ...where });
      },
      autoArchive: async (scope) => {
        const where = latest.current.startIn;
        if (!where) return;
        // The agent shows up in Paseo; what it archives leaves the view as it goes.
        await autoArchive({ scope, ...where });
      },
      onError: (error) => latest.current.onError?.(error),
    });
  }
  const current = bridge.current;

  useEffect(() => current.setCapabilities(capabilities), [current, capabilities]);
  useEffect(() => current.theme(config.theme), [current, config.theme]);
  // aim-fal.87: the models a start can pick from, fetched once a start is offered; without them the
  // view starts on its suggestion or the settings' provider.
  const canStart = config.startIn !== null;
  useEffect(() => {
    if (!canStart) return;
    let live = true;
    models({}).then(
      (catalog) => live && current.setModels(catalog),
      (error: unknown) => live && latest.current.onError?.(error),
    );
    return () => {
      live = false;
    };
  }, [current, canStart]);

  const subscription = useSubscription(sessionsSubscription, {}, ({ sessions, placers }) => {
    current.setSessions(sessions);
    current.setPlacers(placers ?? []);
  });

  return {
    bridge: current,
    subscription,
    onMessage: (data: unknown) => current.receive(data),
    onPoster: (post: ((message: unknown) => void) | null) => {
      poster.current = post;
    },
  };
}
