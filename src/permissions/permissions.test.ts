import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createEvaluator, loadPermissions, type PermissionRuleSet } from "./evaluator.js";

function rules(partial: Partial<PermissionRuleSet>): PermissionRuleSet {
  return { allow: [], deny: [], ask: [], ...partial };
}

describe("createEvaluator precedence", () => {
  it("defaults to ask when nothing matches", () => {
    const ev = createEvaluator(rules({}));
    expect(ev.check("Read", { file_path: "src/index.ts" })).toEqual({ verdict: "ask" });
  });

  it("allow lets a matching bare-name rule through", () => {
    const ev = createEvaluator(rules({ allow: ["Read"] }));
    expect(ev.check("Read", { file_path: "anything" }).verdict).toBe("allow");
  });

  it("deny beats allow for the same tool", () => {
    const ev = createEvaluator(rules({ allow: ["Bash"], deny: ["Bash"] }));
    const decision = ev.check("Bash", { command: "ls" });
    expect(decision.verdict).toBe("deny");
  });

  it("deny beats ask for the same tool", () => {
    const ev = createEvaluator(rules({ ask: ["Bash"], deny: ["Bash"] }));
    expect(ev.check("Bash", { command: "ls" }).verdict).toBe("deny");
  });

  it("ask beats allow for the same tool", () => {
    const ev = createEvaluator(rules({ allow: ["Bash"], ask: ["Bash"] }));
    expect(ev.check("Bash", { command: "ls" }).verdict).toBe("ask");
  });

  it("full precedence: deny > ask > allow, using distinct patterns that all match", () => {
    const ev = createEvaluator(
      rules({
        allow: ["Bash(git *)"],
        ask: ["Bash(git push*)"],
        deny: ["Bash(git push --force*)"],
      }),
    );
    expect(ev.check("Bash", { command: "git status" }).verdict).toBe("allow");
    expect(ev.check("Bash", { command: "git push" }).verdict).toBe("ask");
    expect(ev.check("Bash", { command: "git push --force" }).verdict).toBe("deny");
  });

  it("reports the matched rule text for logging", () => {
    // No "/" in the command here on purpose: a single "*" matches within one
    // segment (see the glob-matching tests below), so this stays unambiguous.
    const ev = createEvaluator(rules({ deny: ["Bash(rm -rf*)"] }));
    const decision = ev.check("Bash", { command: "rm -rf build" });
    expect(decision.verdict).toBe("deny");
    expect(decision.rule).toBe("Bash(rm -rf*)");
  });
});

describe("glob matching", () => {
  it("Bash(git *) allows git status but not rm -rf", () => {
    const ev = createEvaluator(rules({ allow: ["Bash(git *)"] }));
    expect(ev.check("Bash", { command: "git status" }).verdict).toBe("allow");
    // rm -rf doesn't match the "git *" pattern at all -> falls through to default "ask",
    // i.e. it is never allowed by this rule.
    expect(ev.check("Bash", { command: "rm -rf" }).verdict).not.toBe("allow");
  });

  it("single * does not cross path segments", () => {
    const ev = createEvaluator(rules({ allow: ["Read(src/*)"] }));
    expect(ev.check("Read", { file_path: "src/index.ts" }).verdict).toBe("allow");
    expect(ev.check("Read", { file_path: "src/nested/index.ts" }).verdict).not.toBe("allow");
  });

  it("double ** crosses path segments", () => {
    const ev = createEvaluator(rules({ allow: ["Read(src/**)"] }));
    expect(ev.check("Read", { file_path: "src/index.ts" }).verdict).toBe("allow");
    expect(ev.check("Read", { file_path: "src/nested/deep/index.ts" }).verdict).toBe("allow");
  });

  it("bare mcp tool name matches exactly, no pattern needed", () => {
    const ev = createEvaluator(rules({ allow: ["mcp__opencode__opencode_run"] }));
    expect(ev.check("mcp__opencode__opencode_run", { anything: true }).verdict).toBe("allow");
    expect(ev.check("mcp__opencode__opencode_status", {}).verdict).not.toBe("allow");
  });

  it("falls back to whole stringified input for non-file, non-shell tools", () => {
    const ev = createEvaluator(rules({ allow: ["mcp__server__tool(*hello*)"] }));
    expect(ev.check("mcp__server__tool", { greeting: "say hello world" }).verdict).toBe("allow");
    expect(ev.check("mcp__server__tool", { greeting: "goodbye" }).verdict).not.toBe("allow");
  });

  it("matches path field when file_path is absent", () => {
    const ev = createEvaluator(rules({ deny: ["Glob(secrets/**)"] }));
    expect(ev.check("Glob", { path: "secrets/creds.json" }).verdict).toBe("deny");
    expect(ev.check("Glob", { path: "public/readme.md" }).verdict).not.toBe("deny");
  });
});

describe("intersect can only narrow, never widen", () => {
  it("denies a tool absent from the intersected list even if base rules allow it", () => {
    const base = createEvaluator(rules({ allow: ["Read", "Edit", "Bash"] }));
    const child = base.intersect(["Read"]);
    expect(child.check("Read", {}).verdict).toBe("allow");
    expect(child.check("Edit", {}).verdict).toBe("deny");
    expect(child.check("Bash", { command: "ls" }).verdict).toBe("deny");
  });

  it("omitting the list (undefined) inherits the parent's grant unchanged", () => {
    const base = createEvaluator(rules({ allow: ["Read", "Edit"] }));
    const narrowed = base.intersect(["Read"]);
    const inherited = narrowed.intersect(undefined);
    expect(inherited.check("Read", {}).verdict).toBe("allow");
    expect(inherited.check("Edit", {}).verdict).toBe("deny"); // still narrowed from the earlier intersect
  });

  it("chained intersects only ever shrink the granted set", () => {
    const base = createEvaluator(rules({ allow: ["Read", "Edit", "Bash", "Write"] }));
    const gen1 = base.intersect(["Read", "Edit", "Bash"]);
    const gen2 = gen1.intersect(["Read", "Bash", "Write"]); // "Write" wasn't granted to gen1
    // gen2 must be the intersection of {Read,Edit,Bash} and {Read,Bash,Write} = {Read,Bash}
    expect(gen2.check("Read", {}).verdict).toBe("allow");
    expect(gen2.check("Bash", { command: "ls" }).verdict).toBe("allow");
    expect(gen2.check("Edit", {}).verdict).toBe("deny");
    expect(gen2.check("Write", {}).verdict).toBe("deny"); // never granted to gen1, so gen2 can't gain it
  });

  it("property test: for random grant lists, a child's allow set is always a subset of the parent's", () => {
    const allTools = ["Read", "Edit", "Bash", "Write", "Glob", "Grep", "mcp__x__y"];
    const base = createEvaluator(rules({ allow: allTools }));

    for (let trial = 0; trial < 25; trial++) {
      const parentGrant = allTools.filter(() => Math.random() > 0.5);
      const childRequest = allTools.filter(() => Math.random() > 0.5);
      const parent = base.intersect(parentGrant);
      const child = parent.intersect(childRequest);

      for (const tool of allTools) {
        const childAllowed = child.check(tool, { command: "x", file_path: "x" }).verdict === "allow";
        const parentAllowed = parent.check(tool, { command: "x", file_path: "x" }).verdict === "allow";
        // The child can never be allowed where the parent was not.
        if (childAllowed) expect(parentAllowed).toBe(true);
      }
    }
  });
});

describe("loadPermissions: merges Claude Code settings, later wins", () => {
  let dir: string;
  let home: string;
  let project: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "braid-perm-"));
    home = join(dir, "home");
    project = join(dir, "project");
    await mkdir(join(home, ".claude"), { recursive: true });
    await mkdir(join(project, ".claude"), { recursive: true });
  });

  afterEach(async () => {
    // Best-effort cleanup; leaving temp dirs behind is harmless but tidy is nicer.
    await rm(dir, { recursive: true, force: true });
  });

  it("returns ask-by-default when no settings files exist", async () => {
    const ev = await loadPermissions(project, home);
    expect(ev.check("Read", {}).verdict).toBe("ask");
  });

  it("reads user-level settings.json", async () => {
    await writeFile(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ permissions: { allow: ["Read"] } }),
    );
    const ev = await loadPermissions(project, home);
    expect(ev.check("Read", {}).verdict).toBe("allow");
  });

  it("tolerates JSONC comments and trailing commas", async () => {
    await writeFile(
      join(home, ".claude", "settings.json"),
      `{
        // allow reading anything
        "permissions": {
          "allow": ["Read"],
        }
      }`,
    );
    const ev = await loadPermissions(project, home);
    expect(ev.check("Read", {}).verdict).toBe("allow");
  });

  it("project settings.local.json overrides user settings.json for the same rule", async () => {
    await writeFile(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ permissions: { deny: ["Bash(git push*)"] } }),
    );
    await writeFile(
      join(project, ".claude", "settings.local.json"),
      JSON.stringify({ permissions: { allow: ["Bash(git push*)"] } }),
    );
    const ev = await loadPermissions(project, home);
    expect(ev.check("Bash", { command: "git push" }).verdict).toBe("allow");
  });

  it("missing settings.local.json is normal, not an error", async () => {
    await writeFile(
      join(project, ".claude", "settings.json"),
      JSON.stringify({ permissions: { allow: ["Edit"] } }),
    );
    const ev = await loadPermissions(project, home);
    expect(ev.check("Edit", {}).verdict).toBe("allow");
  });

  it("rules accumulate across sources when they don't conflict", async () => {
    await writeFile(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ permissions: { allow: ["Read"] } }),
    );
    await writeFile(
      join(project, ".claude", "settings.json"),
      JSON.stringify({ permissions: { allow: ["Edit"] } }),
    );
    const ev = await loadPermissions(project, home);
    expect(ev.check("Read", {}).verdict).toBe("allow");
    expect(ev.check("Edit", {}).verdict).toBe("allow");
  });
});
