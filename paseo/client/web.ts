import { createElement, useEffect, useRef, type ReactElement } from "react";
import { Platform } from "react-native";
import { originOf } from "./protocol";

// This plugin typechecks without the DOM library. Declare only what this module uses.
interface FrameWindow {
  postMessage(message: unknown, targetOrigin: string): void;
}
interface FrameElement {
  readonly contentWindow: FrameWindow | null;
  getClientRects(): { readonly length: number };
}
interface MessageEventLike {
  readonly source: unknown;
  readonly origin: string;
  readonly data: unknown;
}
declare const window: {
  addEventListener(type: "message", listener: (event: MessageEventLike) => void): void;
  addEventListener(type: "blur", listener: () => void): void;
  removeEventListener(type: "message", listener: (event: MessageEventLike) => void): void;
  removeEventListener(type: "blur", listener: () => void): void;
};
declare const document: { readonly activeElement: unknown };

/** True while the frame is laid out: a tab in the background or a workspace not shown is display: none. */
export function frameShown(frame: Pick<FrameElement, "getClientRects"> | null): boolean {
  return Boolean(frame && frame.getClientRects().length > 0);
}

/** True where an embedded view can run: Paseo on desktop and in the browser. */
export const canEmbed = Platform.OS === "web";

export interface EmbeddedViewProps {
  url: string;
  /** Messages from the frame, from its own origin only. */
  onMessage(data: unknown): void;
  /** Receives the function that posts to the frame, and null when the frame goes. */
  onPoster(post: ((message: unknown) => void) | null): void;
  /** Receives whether the frame is on screen, as a function, and null when the frame goes. */
  onShown?(shown: (() => boolean) | null): void;
  /** Called when the user clicks into the frame. */
  onUsed?(): void;
}

/**
 * The view in an iframe, with postMessage both ways. Web only: elsewhere it renders nothing, so
 * callers check `canEmbed` and show their own fallback.
 */
export function EmbeddedView({ url, onMessage, onPoster, onShown, onUsed }: EmbeddedViewProps): ReactElement | null {
  const frame = useRef<FrameElement | null>(null);
  const handlers = useRef({ onMessage, onPoster, onShown, onUsed });
  handlers.current = { onMessage, onPoster, onShown, onUsed };

  useEffect(() => {
    if (!canEmbed) return;
    // A click into the frame moves the focus there: the app window blurs with the frame active.
    const blur = () => {
      if (frame.current && document.activeElement === frame.current) handlers.current.onUsed?.();
    };
    window.addEventListener("blur", blur);
    handlers.current.onShown?.(() => frameShown(frame.current));
    return () => {
      window.removeEventListener("blur", blur);
      handlers.current.onShown?.(null);
    };
  }, []);

  useEffect(() => {
    if (!canEmbed) return;
    const origin = originOf(url);
    if (!origin) return;
    const listener = (event: MessageEventLike) => {
      const target = frame.current?.contentWindow;
      if (!target || event.source !== target || event.origin !== origin) return;
      handlers.current.onMessage(event.data);
    };
    window.addEventListener("message", listener);
    handlers.current.onPoster((message) => frame.current?.contentWindow?.postMessage(message, origin));
    return () => {
      window.removeEventListener("message", listener);
      handlers.current.onPoster(null);
    };
  }, [url]);

  if (!canEmbed || !originOf(url)) return null;
  return createElement("iframe", {
    ref: frame,
    src: url,
    title: "beads-graph",
    style: { border: 0, width: "100%", height: "100%", flex: 1 },
  });
}
