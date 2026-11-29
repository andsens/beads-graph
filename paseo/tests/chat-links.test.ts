import { afterEach, describe, expect, it, vi } from "vitest";
import { graphLinkParams, interceptChatLinks, sameView } from "../client/chat-links";

describe("graphLinkParams", () => {
  it("takes the view parameters of a loopback link at /", () => {
    expect(graphLinkParams("http://127.0.0.1:8730/?focus=aim-fal.5")).toEqual({ focus: "aim-fal.5" });
    expect(graphLinkParams("http://localhost:4000/?scope=idea&id=aim-fal&focus=aim-fal.5&theme=dark")).toEqual({
      scope: "idea",
      id: "aim-fal",
      focus: "aim-fal.5",
    });
    expect(graphLinkParams("http://[::1]:4000/?scope=repo&repo=andsens%2Fbeads-graph")).toEqual({
      scope: "repo",
      repo: "andsens/beads-graph",
    });
  });
  it("leaves other links alone", () => {
    expect(graphLinkParams("https://example.com/?focus=aim-fal.5")).toBeNull();
    expect(graphLinkParams("http://127.0.0.1:8730/api/graph?focus=aim-fal.5")).toBeNull();
    expect(graphLinkParams("http://127.0.0.1:8730/")).toBeNull();
    expect(graphLinkParams("http://127.0.0.1:8730/?focus=%20")).toBeNull();
    expect(graphLinkParams("paseo://h/x/agent/y?focus=a")).toBeNull();
    expect(graphLinkParams("src/main.ts")).toBeNull();
  });
});

describe("sameView", () => {
  it("compares origins", () => {
    expect(sameView("http://127.0.0.1:8730/?focus=a", "http://127.0.0.1:8730/")).toBe(true);
    expect(sameView("http://127.0.0.1:8730/?focus=a", "http://127.0.0.1:4000/?scope=idea")).toBe(false);
    expect(sameView("http://localhost:8730/?focus=a", "http://127.0.0.1:8730/")).toBe(false);
  });
});

describe("interceptChatLinks", () => {
  type Listener = (event: unknown) => void;
  const listeners = new Set<Listener>();
  (globalThis as { window?: unknown }).window = {
    addEventListener: (_type: string, l: Listener, capture: boolean) => capture && listeners.add(l),
    removeEventListener: (_type: string, l: Listener) => listeners.delete(l),
  };
  afterEach(() => listeners.clear());

  function click(href: string | null, button = 0) {
    const anchor = { getAttribute: () => href };
    const event = {
      button,
      target: { closest: (selector: string) => (selector === "a[href]" && href !== null ? anchor : null) },
      preventDefault: vi.fn(),
      stopImmediatePropagation: vi.fn(),
    };
    for (const l of listeners) l(event);
    return event;
  }
  function setup(base = "http://127.0.0.1:8730/", graphOpen = false) {
    const handlers = {
      viewBase: vi.fn(async () => base),
      flyOpenGraph: vi.fn((_nodeId: string) => graphOpen),
      openScreen: vi.fn(),
      openExternal: vi.fn(),
    };
    const stop = interceptChatLinks(handlers);
    return { handlers, stop };
  }

  it("opens a link to this view in the screen, before the app sees the click", async () => {
    const { handlers } = setup();
    const event = click("http://127.0.0.1:8730/?focus=aim-fal.5");
    expect(event.preventDefault).toHaveBeenCalled();
    expect(event.stopImmediatePropagation).toHaveBeenCalled();
    await vi.waitFor(() => expect(handlers.openScreen).toHaveBeenCalledWith({ focus: "aim-fal.5" }));
    expect(handlers.openExternal).not.toHaveBeenCalled();
  });
  it("flies a graph already open instead of opening the screen", async () => {
    const { handlers } = setup("http://127.0.0.1:8730/", true);
    click("http://127.0.0.1:8730/?scope=idea&id=aim-fal&focus=aim-fal.5");
    await vi.waitFor(() => expect(handlers.flyOpenGraph).toHaveBeenCalledWith("aim-fal.5"));
    expect(handlers.openScreen).not.toHaveBeenCalled();
    expect(handlers.openExternal).not.toHaveBeenCalled();
  });
  it("opens the screen for a link without focus, even with a graph open", async () => {
    const { handlers } = setup("http://127.0.0.1:8730/", true);
    click("http://127.0.0.1:8730/?scope=idea&id=aim-fal");
    await vi.waitFor(() => expect(handlers.openScreen).toHaveBeenCalledWith({ scope: "idea", id: "aim-fal" }));
    expect(handlers.flyOpenGraph).not.toHaveBeenCalled();
  });
  it("sends a link to another view to the browser", async () => {
    const { handlers } = setup("http://127.0.0.1:4000/");
    click("http://127.0.0.1:8730/?focus=aim-fal.5");
    await vi.waitFor(() => expect(handlers.openExternal).toHaveBeenCalledWith("http://127.0.0.1:8730/?focus=aim-fal.5"));
    expect(handlers.openScreen).not.toHaveBeenCalled();
    expect(handlers.flyOpenGraph).not.toHaveBeenCalled();
  });
  it("sends the link to the browser when the view has no address", async () => {
    const { handlers } = setup();
    handlers.viewBase.mockRejectedValueOnce(new Error("ENOENT"));
    click("http://127.0.0.1:8730/?focus=a");
    await vi.waitFor(() => expect(handlers.openExternal).toHaveBeenCalled());
  });
  it("leaves other clicks to the app", () => {
    const { handlers } = setup();
    for (const event of [click("https://example.com/"), click(null), click("http://127.0.0.1:8730/?focus=a", 1)]) {
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(event.stopImmediatePropagation).not.toHaveBeenCalled();
    }
    expect(handlers.viewBase).not.toHaveBeenCalled();
  });
  it("stops listening on cleanup", () => {
    const { stop } = setup();
    stop();
    expect(listeners.size).toBe(0);
  });
});
