import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PerWorkspace } from "../client/header-buttons";
import { viewParams, viewTitle, viewUrl } from "../client/view-url";
import { repoFromRemote } from "../server/repo";
import { withMe } from "../shared/view";
import { ViewServer, listeningUrl, serveArgs } from "../server/view-server";

describe("viewUrl", () => {
  it("carries the view parameters and the theme", () => {
    expect(viewUrl("http://127.0.0.1:4000/", { scope: "idea", id: "aim-fal", focus: "aim-fal.5" }, "dark")).toBe(
      "http://127.0.0.1:4000/?scope=idea&id=aim-fal&focus=aim-fal.5&theme=dark",
    );
  });
  it("drops other params and empty values, and encodes", () => {
    expect(viewUrl("http://h/", { scope: "repo", repo: "andsens/beads-graph", other: "x", focus: " " }, "light")).toBe(
      "http://h/?scope=repo&repo=andsens%2Fbeads-graph&theme=light",
    );
  });
  it("replaces a configured URL's view parameters when the surface brings any", () => {
    expect(viewUrl("http://h/?me=claude&scope=repo#x", { focus: "a" }, "dark")).toBe("http://h/?me=claude&focus=a&theme=dark");
  });
  it("keeps a configured URL's view parameters as defaults when the surface brings none", () => {
    expect(viewUrl("http://h/?scope=idea&id=aim-fal", {}, "dark")).toBe("http://h/?scope=idea&id=aim-fal&theme=dark");
  });
  it("picks only the view parameters", () => {
    expect(viewParams({ scope: "everything", theme: "light", x: "y" })).toEqual({ scope: "everything" });
  });
  it("titles a screen", () => {
    expect(viewTitle({})).toBe("Beads graph");
    expect(viewTitle({ scope: "repo", repo: "o/n" })).toBe("o/n");
    expect(viewTitle({ scope: "idea", id: "aim-fal", focus: "aim-fal.5" })).toBe("aim-fal · aim-fal.5");
    expect(viewTitle({ focus: "aim-fal.5" })).toBe("Beads graph · aim-fal.5");
  });
});

describe("withMe", () => {
  it("sets me from the setting", () => {
    expect(withMe("http://127.0.0.1:4000/", " sam ")).toBe("http://127.0.0.1:4000/?me=sam");
  });
  it("leaves the URL alone without a name or when it has one", () => {
    expect(withMe("http://h/", "")).toBe("http://h/");
    expect(withMe("http://h/?me=claude", "sam")).toBe("http://h/?me=claude");
  });
});

describe("repoFromRemote", () => {
  it.each([
    ["git@github.com:andsens/beads-graph.git", "andsens/beads-graph"],
    ["https://github.com/andsens/beads-graph\n", "andsens/beads-graph"],
    ["https://github.com/andsens/beads-graph.git/", "andsens/beads-graph"],
    ["ssh://git@example.org:2222/group/sub/name.git", "sub/name"],
    ["https://github.com/andsens", null],
    ["/srv/git/repo", null],
    ["", null],
  ])("%s → %s", (remote, repo) => expect(repoFromRemote(remote)).toBe(repo));
});

describe("serve", () => {
  it("passes --db only when set", () => {
    expect(serveArgs({ binary: "beads-graph", db: "" })).toEqual(["serve"]);
    expect(serveArgs({ binary: "beads-graph", db: " /x/beads.db " })).toEqual(["serve", "--db", "/x/beads.db"]);
  });
  it("reads the listening line", () => {
    expect(listeningUrl("listening http://127.0.0.1:41234/")).toBe("http://127.0.0.1:41234/");
    expect(listeningUrl("hello")).toBeNull();
  });
});

/** A stand-in for beads-graph: a shell script that behaves as `script` says. */
function fakeBinary(script: string): string {
  const dir = mkdtempSync(join(tmpdir(), "beads-graph-fake-"));
  const path = join(dir, "beads-graph");
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
  return path;
}

function server(timeoutMs = 5_000) {
  const spawned: number[] = [];
  const view = new ViewServer(
    (command, args) => {
      const child = spawn(command, args, { stdio: "pipe" });
      spawned.push(child.pid!);
      return child;
    },
    async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const closed = new Promise((resolve) => child.once("close", resolve));
      child.kill("SIGTERM");
      await closed;
    },
    () => {},
    timeoutMs,
  );
  return { view, spawned };
}

describe("ViewServer", () => {
  it("starts once and shares the URL", async () => {
    const binary = fakeBinary('echo "listening http://127.0.0.1:5555/"; exec sleep 30');
    const { view, spawned } = server();
    const config = { binary, db: "" };
    expect(await view.url(config)).toBe("http://127.0.0.1:5555/");
    expect(await view.url(config)).toBe("http://127.0.0.1:5555/");
    expect(spawned).toHaveLength(1);
    await view.stop();
  });

  it("passes --db and restarts when the config changes", async () => {
    const binary = fakeBinary('echo "listening http://127.0.0.1:5555/$2$3"; exec sleep 30');
    const { view, spawned } = server();
    expect(await view.url({ binary, db: "" })).toBe("http://127.0.0.1:5555/");
    expect(await view.url({ binary, db: "x" })).toBe("http://127.0.0.1:5555/--dbx");
    expect(spawned).toHaveLength(2);
    await view.stop();
  });

  it("reports an exit with its stderr, and starts again on the next call", async () => {
    const binary = fakeBinary('echo "beads-graph: no workspace" >&2; exit 1');
    const { view, spawned } = server();
    await expect(view.url({ binary, db: "" })).rejects.toThrow(/exited \(1\).*no workspace/);
    await expect(view.url({ binary, db: "" })).rejects.toThrow(/no workspace/);
    expect(spawned).toHaveLength(2);
  });

  it("reports a missing binary", async () => {
    const { view } = server();
    await expect(view.url({ binary: "/nonexistent/beads-graph", db: "" })).rejects.toThrow(/ENOENT/);
  });

  it("gives up on a core that never says where it listens", async () => {
    const binary = fakeBinary("exec sleep 30");
    const { view } = server(200);
    await expect(view.url({ binary, db: "" })).rejects.toThrow(/no "listening" line/);
  });

  it("rejects an unexpected first line", async () => {
    const binary = fakeBinary('echo "hello"; exec sleep 30');
    const { view } = server();
    await expect(view.url({ binary, db: "" })).rejects.toThrow(/unexpected first line/);
  });
});

describe("PerWorkspace", () => {
  it("adds and removes one button per workspace", () => {
    const live = new Set<string>();
    const buttons = new PerWorkspace((id) => {
      live.add(id);
      return () => live.delete(id);
    });
    buttons.replace(["a", "b"]);
    buttons.upsert("b");
    buttons.upsert("c");
    expect([...live].sort()).toEqual(["a", "b", "c"]);
    buttons.replace(["c", "d"]);
    expect([...live].sort()).toEqual(["c", "d"]);
    buttons.remove("c");
    buttons.clear();
    expect(live.size).toBe(0);
  });
});

describe("ViewServer default binary", () => {
  it("starts the default binary when the setting is empty", async () => {
    const binary = fakeBinary('echo "listening http://127.0.0.1:5556/"; exec sleep 30');
    const spawned: string[] = [];
    const view = new ViewServer(
      (command, args) => {
        spawned.push(command);
        return spawn(command, args, { stdio: "pipe" });
      },
      async (child) => {
        const closed = new Promise((resolve) => child.once("close", resolve));
        child.kill("SIGTERM");
        await closed;
      },
      () => {},
      5_000,
      binary,
    );
    expect(await view.url({ binary: " ", db: "" })).toBe("http://127.0.0.1:5556/");
    expect(spawned).toEqual([binary]);
    await view.stop();
  });
});
