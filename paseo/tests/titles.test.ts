import { describe, expect, it } from "vitest";
import { issueTitles, withId } from "../server/titles";

describe("titles", () => {
  it("puts the ID after the title, or stands alone", () => {
    expect(withId("aim-fal.34", "Show where a placer is looking")).toBe("Show where a placer is looking (aim-fal.34)");
    expect(withId("aim-fal.34", " ")).toBe("aim-fal.34");
    expect(withId("aim-fal.34", undefined)).toBe("aim-fal.34");
  });

  it("reads the titles from the core's graph, and none when it can't", async () => {
    const graph = { nodes: [{ id: "a", title: "First" }, { id: "b", title: "Second" }], edges: [] };
    const ok = (async (url: URL) => {
      expect(url.toString()).toBe("http://127.0.0.1:4000/api/graph");
      return new Response(JSON.stringify(graph));
    }) as unknown as typeof fetch;
    const titleOf = await issueTitles("http://127.0.0.1:4000/", ok);
    expect(titleOf("b")).toBe("Second");
    expect(titleOf("c")).toBeUndefined();
    const down = (async () => {
      throw new Error("refused");
    }) as unknown as typeof fetch;
    expect((await issueTitles("http://127.0.0.1:4000/", down))("a")).toBeUndefined();
  });
});
