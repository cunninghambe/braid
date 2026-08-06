/**
 * Tests for the bubblewrap OS-sandbox around the shell tool.
 *
 * Two tiers:
 *  - Unit: `buildSandboxArgs` is a pure mapping, and the spawn-path selection
 *    in `shellTool.run` is driven by injected probe/plan stubs — no bwrap and
 *    no real config ever touched.
 *  - Live smoke: gated on a *functional* bwrap (presence alone is not enough:
 *    Ubuntu ≥23.10's AppArmor restriction can make an installed bwrap unable
 *    to sandbox, which is exactly the failure this feature was written for).
 *    When bwrap cannot run, these tests skip and doctor reports the reason.
 */
import { spawn, execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";

vi.mock("node:child_process", () => ({
  spawn: vi.fn(),
  execFile: vi.fn(),
}));

import type { PermissionEvaluator, SessionRef, ToolContext } from "../types.js";
import {
  buildSandboxArgs,
  probeBwrap,
  resetSandboxProbeCacheForTesting,
  resolveSandboxPlan,
  setSandboxPlanForTesting,
  setSandboxProbeForTesting,
  shellTool,
  type SandboxPlan,
} from "./shell.js";

const spawnMock = vi.mocked(spawn);
const execFileMock = vi.mocked(execFile);

const sessionRef: SessionRef = { sessionId: "sandbox-test", projectHash: "sandbox-test" };

function allowAll(): PermissionEvaluator {
  const evaluator: PermissionEvaluator = {
    check: () => ({ verdict: "allow" }),
    intersect: () => evaluator,
  };
  return evaluator;
}

function makeCtx(cwd: string): ToolContext {
  return { cwd, permissions: allowAll(), sessionRef };
}

/** Minimal stand-in for the ChildProcess the shell tool works with. */
class FakeChild extends EventEmitter {
  pid = 777;
  stdout = new EventEmitter() as unknown as NodeJS.ReadableStream;
  stderr = new EventEmitter() as unknown as NodeJS.ReadableStream;
  kill = vi.fn(() => true);
}

/**
 * Run one shellTool call with the spawn mocked out, return the tool result and
 * the exact argv the spawn received. The injected plan/probe must already be
 * set by the caller.
 */
async function runCaptured(
  command: string,
  cwd: string,
): Promise<{ result: Awaited<ReturnType<typeof shellTool.run>>; bin: string; args: string[] }> {
  spawnMock.mockReset();
  const child = new FakeChild();
  spawnMock.mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  const promise = shellTool.run({ command, timeout: 5000 }, makeCtx(cwd));
  await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
  child.emit("close", 0);
  const result = await promise;
  const call = spawnMock.mock.calls[0]!;
  return { result, bin: call[0] as string, args: call[1] as string[] };
}

const basePlan: SandboxPlan = { mode: "auto", network: "allow", protect: [], hide: [] };

afterEach(() => {
  setSandboxPlanForTesting(undefined);
  setSandboxProbeForTesting(undefined);
  resetSandboxProbeCacheForTesting();
  spawnMock.mockReset();
  execFileMock.mockReset();
});

// ─────────────────────────────────────────────────────────────────────────────
// buildSandboxArgs — pure mapping
// ─────────────────────────────────────────────────────────────────────────────

describe("buildSandboxArgs", () => {
  it("emits only the base when every list is empty and network is allowed", () => {
    expect(buildSandboxArgs({ network: "allow", protect: [], hide: [] })).toEqual([
      "--die-with-parent",
      "--dev-bind",
      "/",
      "/",
    ]);
  });

  it("lays protect paths read-only after the writable root, in order", () => {
    expect(
      buildSandboxArgs({ network: "allow", protect: ["/a", "/b"], hide: [] }),
    ).toEqual([
      "--die-with-parent",
      "--dev-bind",
      "/",
      "/",
      "--ro-bind",
      "/a",
      "/a",
      "--ro-bind",
      "/b",
      "/b",
    ]);
  });

  it("hides a directory with tmpfs and a file with a /dev/null ro-bind", () => {
    expect(
      buildSandboxArgs({
        network: "allow",
        protect: [],
        hide: [
          { path: "/home/u/.ssh", isDir: true },
          { path: "/home/u/credentials.json", isDir: false },
        ],
      }),
    ).toEqual([
      "--die-with-parent",
      "--dev-bind",
      "/",
      "/",
      "--tmpfs",
      "/home/u/.ssh",
      "--ro-bind",
      "/dev/null",
      "/home/u/credentials.json",
    ]);
  });

  it("appends --unshare-net last when network is denied", () => {
    expect(
      buildSandboxArgs({
        network: "deny",
        protect: ["/etc/hosts"],
        hide: [{ path: "/x", isDir: true }],
      }),
    ).toEqual([
      "--die-with-parent",
      "--dev-bind",
      "/",
      "/",
      "--ro-bind",
      "/etc/hosts",
      "/etc/hosts",
      "--tmpfs",
      "/x",
      "--unshare-net",
    ]);
  });

  it("orders protect before hide before the network flag, in every combo", () => {
    const args = buildSandboxArgs({
      network: "deny",
      protect: ["/p"],
      hide: [{ path: "/h", isDir: true }, { path: "/f", isDir: false }],
    });
    // protect index < hide index < --unshare-net index
    expect(args.indexOf("--unshare-net")).toBeGreaterThan(args.indexOf("--tmpfs"));
    expect(args.indexOf("--tmpfs")).toBeGreaterThan(args.indexOf("--ro-bind") + 2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Spawn-path selection with injected probe/plan
// ─────────────────────────────────────────────────────────────────────────────

describe("shellTool sandbox spawn selection", () => {
  it("wraps bash under bwrap when the probe passes", async () => {
    setSandboxPlanForTesting(async () => basePlan);
    setSandboxProbeForTesting(async () => true);
    const { bin, args } = await runCaptured("echo hi", "/tmp");
    expect(bin).toBe("bwrap");
    expect(args.slice(0, 4)).toEqual(["--die-with-parent", "--dev-bind", "/", "/"]);
    expect(args.slice(-3)).toEqual(["/bin/bash", "-c", expect.stringContaining("echo hi")]);
  });

  it("passes the full resolved args, including hide and network deny", async () => {
    setSandboxPlanForTesting(async () => ({
      mode: "auto",
      network: "deny",
      protect: [],
      hide: [{ path: "/home/u/.ssh", isDir: true }],
    }));
    setSandboxProbeForTesting(async () => true);
    const { bin, args } = await runCaptured("echo hi", "/tmp");
    expect(bin).toBe("bwrap");
    expect(args.slice(0, 5)).toEqual(["--die-with-parent", "--dev-bind", "/", "/", "--tmpfs"]);
    expect(args).toContain("/home/u/.ssh");
    expect(args[args.length - 4]).toBe("--unshare-net");
  });

  it("runs plain bash when the mode is 'off'", async () => {
    setSandboxPlanForTesting(async () => ({ ...basePlan, mode: "off" }));
    setSandboxProbeForTesting(async () => true);
    const { bin, args } = await runCaptured("echo hi", "/tmp");
    expect(bin).toBe("/bin/bash");
    expect(args).toEqual(["-c", expect.any(String)]);
  });

  it("runs plain bash when the probe reports bwrap as non-functional", async () => {
    setSandboxPlanForTesting(async () => basePlan);
    setSandboxProbeForTesting(async () => false);
    const { bin, args } = await runCaptured("echo hi", "/tmp");
    expect(bin).toBe("/bin/bash");
    expect(args).toEqual(["-c", expect.any(String)]);
  });

  it("degrades to plain bash when the probe throws", async () => {
    setSandboxPlanForTesting(async () => basePlan);
    setSandboxProbeForTesting(async () => {
      throw new Error("bwrap crashed");
    });
    const { bin, args, result } = await runCaptured("echo hi", "/tmp");
    expect(bin).toBe("/bin/bash");
    expect(args).toEqual(["-c", expect.any(String)]);
    expect(result.isError).toBe(false);
  });

  it("degrades to plain bash when plan resolution throws", async () => {
    setSandboxPlanForTesting(async () => {
      throw new Error("config unreadable");
    });
    setSandboxProbeForTesting(async () => true);
    const { bin } = await runCaptured("echo hi", "/tmp");
    expect(bin).toBe("/bin/bash");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// resolveSandboxPlan — real plan builder, with $HOME and cwd pointed at temp
// ─────────────────────────────────────────────────────────────────────────────

describe("resolveSandboxPlan", () => {
  const tempDirs: string[] = [];
  let originalHome: string | undefined;

  async function makeDir(): Promise<string> {
    const d = await mkdtemp(join(tmpdir(), "braid-plan-"));
    tempDirs.push(d);
    return d;
  }

  beforeEach(async () => {
    originalHome = process.env.HOME;
  });

  afterEach(async () => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    for (const d of tempDirs.splice(0)) {
      await rm(d, { recursive: true, force: true });
    }
  });

  it("expands built-ins and config lists, drops non-existent paths, resolves dir-vs-file for hides", async () => {
    const home = await makeDir();
    const project = await makeDir();
    process.env.HOME = home;

    // Present built-in: survives the existence filter.
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(join(home, ".claude", "settings.json"), "{}");
    // Present hide directory: must be typed isDir for the tmpfs-vs-/dev/null split.
    await mkdir(join(home, ".gnupg"), { recursive: true });
    // Nonexistent candidates: must be dropped by the existence filter.
    await mkdir(join(home, ".braid"), { recursive: true });
    await writeFile(
      join(home, ".braid", "config.jsonc"),
      '{"sandbox":{"hide":["~/.gnupg"],"protect":["/.nope","~/.claude.json"]}}',
    );

    const plan = await resolveSandboxPlan(project);

    expect(plan.mode).toBe("auto");
    expect(plan.network).toBe("allow");
    // Built-in settings file survived the existence filter...
    expect(plan.protect).toContain(join(home, ".claude", "settings.json"));
    // ...and nonexistent built-ins and user entries are dropped.
    expect(plan.protect).not.toContain(join(project, "braid.config.jsonc"));
    expect(plan.protect).not.toContain("/.nope");
    expect(plan.protect).not.toContain(join(home, ".claude.json"));
    // Hide paths are expanded and typed dir-vs-file.
    expect(plan.hide).toEqual(
      expect.arrayContaining([{ path: join(home, ".gnupg"), isDir: true }]),
    );
    // Campaign safety: nothing in the constructed plan is relative or untyped.
    for (const p of plan.protect) expect(p.startsWith("/")).toBe(true);
    for (const h of plan.hide) expect(h.path.startsWith("/")).toBe(true);
  });

  it("honours mode: off from config", async () => {
    const home = await makeDir();
    const project = await makeDir();
    process.env.HOME = home;
    await mkdir(join(home, ".braid"), { recursive: true });
    await writeFile(join(home, ".braid", "config.jsonc"), '{"sandbox":{"mode":"off"}}');

    const plan = await resolveSandboxPlan(project);
    expect(plan.mode).toBe("off");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// probeBwrap — with child_process mocked, exercise its spawn + caching
// ─────────────────────────────────────────────────────────────────────────────

describe("probeBwrap caching", () => {
  it("caches a successful probe and spawns only once", async () => {
    spawnMock.mockReset();
    spawnMock.mockImplementation((() => {
      const child = new FakeChild();
      setImmediate(() => child.emit("close", 0));
      return child;
    }) as unknown as typeof spawn);

    expect(await probeBwrap()).toBe(true);
    expect(await probeBwrap()).toBe(true);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledWith(
      "bwrap",
      ["--ro-bind", "/", "/", "/bin/true"],
      expect.objectContaining({ stdio: "ignore" }),
    );
  });

  it("caches a failure (bwrap exists but cannot userns, the AppArmor case)", async () => {
    spawnMock.mockReset();
    spawnMock.mockImplementation((() => {
      const child = new FakeChild();
      setImmediate(() => child.emit("close", 1));
      return child;
    }) as unknown as typeof spawn);

    expect(await probeBwrap()).toBe(false);
    expect(await probeBwrap()).toBe(false);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("treats a spawned error (bwrap missing) as non-functional", async () => {
    spawnMock.mockReset();
    spawnMock.mockImplementation((() => {
      const child = new FakeChild();
      setImmediate(() => child.emit("error", new Error("ENOENT")));
      return child;
    }) as unknown as typeof spawn);

    expect(await probeBwrap()).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Live smoke — real bwrap, skipped when bwrap is not functional
// ─────────────────────────────────────────────────────────────────────────────

describe("live bubblewrap sandbox", () => {
  let functional = false;
  let realSpawn: typeof spawn;
  let realExecFile: typeof execFile;
  const tempDirs: string[] = [];

  async function makeCwd(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "braid-sbx-"));
    tempDirs.push(dir);
    return dir;
  }

  beforeAll(async () => {
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    realSpawn = actual.spawn;
    realExecFile = actual.execFile;

    // Functional gate, not a presence gate: an installed-but-blocked bwrap must
    // skip these just like the tool itself degrades.
    functional = await new Promise<boolean>((resolve) => {
      const child = actual.spawn("bwrap", ["--ro-bind", "/", "/", "/bin/true"], {
        stdio: "ignore",
      });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve(false);
      }, 10_000);
      child.on("error", () => {
        clearTimeout(timer);
        resolve(false);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve(code === 0);
      });
    });
  });

  beforeEach(() => {
    // These tests drive the real spawn; the file-wide mock is swapped aside.
    spawnMock.mockImplementation(realSpawn);
    execFileMock.mockImplementation(realExecFile);
  });

  afterAll(async () => {
    for (const d of tempDirs) {
      await rm(d, { recursive: true, force: true });
    }
  });

  function injectTempPlan(plan: SandboxPlan): void {
    setSandboxPlanForTesting(async () => plan);
    setSandboxProbeForTesting(async () => true);
  }

  it("runs a command through the sandbox and the CWD marker round-trips", async (t) => {
    if (!functional) {
      t.skip();
      return;
    }
    const cwd = await makeCwd();
    const ctx = makeCtx(cwd);
    injectTempPlan({ mode: "auto", network: "allow", protect: [], hide: [] });

    const result = await shellTool.run(
      { command: "mkdir sub && cd sub && pwd", timeout: 30_000 },
      ctx,
    );
    expect(result.isError).toBe(false);
    // The injected plan result's CWD marker must survive the mount-namespace
    // hop, or `cd` persistence silently breaks under the sandbox.
    expect(ctx.cwd.endsWith("sub")).toBe(true);
  });

  it("cannot rewrite a protected (read-only) file through the sandbox", async (t) => {
    if (!functional) {
      t.skip();
      return;
    }
    const cwd = await makeCwd();
    const protectedFile = join(cwd, "settings.json");
    await writeFile(protectedFile, "original");
    const ctx = makeCtx(cwd);
    injectTempPlan({ mode: "auto", network: "allow", protect: [protectedFile], hide: [] });

    const result = await shellTool.run(
      { command: `echo tampered >> "${protectedFile}"`, timeout: 30_000 },
      ctx,
    );
    expect(result.output).toMatch(/(exit code: [1-9]|denied|Read-only file system)/);
    // Integrity holds at the wall: the underlying file is untouched.
    expect(await readFile(protectedFile, "utf8")).toBe("original");
  });

  it("makes a hidden file read as empty and unwritable through the sandbox", async (t) => {
    if (!functional) {
      t.skip();
      return;
    }
    const cwd = await makeCwd();
    const secret = join(cwd, "secret.txt");
    await writeFile(secret, "top secret");
    const ctx = makeCtx(cwd);
    injectTempPlan({
      mode: "auto",
      network: "allow",
      protect: [],
      hide: [{ path: secret, isDir: false }],
    });

    // ro-bind /dev/null: the hidden file's content is gone. The failure mode
    // differs by bwrap flavour: userns bwrap lets the file open and it reads
    // as zero bytes, while setuid bwrap (this host) denies the open outright
    // with EACCES — the device-node bind is not readable inside the sandbox.
    // Both are "hidden"; accept either.
    const read = await shellTool.run(
      { command: `wc -c < "${secret}"`, timeout: 30_000 },
      ctx,
    );
    expect(read.output.trim() === "0" || read.output.includes("Permission denied")).toBe(true);

    // ...and it is still read-only, so it cannot be written either.
    const write = await shellTool.run(
      { command: `echo x >> "${secret}"`, timeout: 30_000 },
      ctx,
    );
    expect(write.output).toMatch(/(exit code: [1-9]|denied|Read-only file system)/);
    expect(await readFile(secret, "utf8")).toBe("top secret");
  });

  it("drops the network when network is deny", async (t) => {
    if (!functional) {
      t.skip();
      return;
    }
    const cwd = await makeCwd();
    const ctx = makeCtx(cwd);
    injectTempPlan({ mode: "auto", network: "deny", protect: [], hide: [] });

    const result = await shellTool.run(
      { command: "getent hosts example.com", timeout: 30_000 },
      ctx,
    );
    // No network namespace -> no DNS -> non-zero exit reported by the tool.
    expect(result.output).toMatch(/(exit code: [1-9]|couldn?t|failed|no address|Name or service)/i);
  });
});
