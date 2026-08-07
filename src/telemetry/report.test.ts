/**
 * The load-bearing test here is the last one: a real error, through the real
 * `@uh-oh/js` client, over a real socket, asserted against the bytes that
 * actually arrive. Everything above it is a unit test of the scrubber, and
 * unit tests of a scrubber are exactly the kind of green suite this repo has
 * repeatedly shipped bugs behind -- they prove the function works on a fixture,
 * not that the function is on the path the payload takes.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  anonymizePaths,
  anonymizeUsername,
  resolveReporting,
  scrubEvent,
  resetErrorReportingForTest,
  DSN_ENV,
} from "./report.js";

const HOME = process.platform === "win32" ? "C:\\Users\\cunni" : "/home/cunni";

describe("anonymizePaths", () => {
  it("replaces the home directory with ~", () => {
    expect(anonymizePaths(`${HOME}/projects/braid/src/x.ts`, HOME)).toBe("~/projects/braid/src/x.ts");
  });

  it("matches case-insensitively — Windows yields both spellings of one path", () => {
    expect(anonymizePaths("c:\\users\\CUNNI\\x.ts", "C:\\Users\\cunni")).toBe("~\\x.ts");
  });

  it("matches either separator, since Node and normalised callers disagree", () => {
    expect(anonymizePaths("C:/Users/cunni/x.ts", "C:\\Users\\cunni")).toBe("~/x.ts");
  });

  it("replaces every occurrence, not just the first — a stack repeats the path per frame", () => {
    const line = `at f (${HOME}/a.ts) at g (${HOME}/b.ts)`;
    expect(anonymizePaths(line, HOME)).toBe("at f (~/a.ts) at g (~/b.ts)");
  });

  it("leaves unrelated text alone", () => {
    expect(anonymizePaths("no paths here", HOME)).toBe("no paths here");
  });

  it("does not loop forever when home is empty", () => {
    expect(anonymizePaths("anything", "")).toBe("anything");
  });
});

describe("scrubEvent", () => {
  it("scrubs the exception message and every stack filename", () => {
    const out = scrubEvent(
      {
        exception: {
          type: "Error",
          value: `failed reading ${HOME}/.ssh/id_rsa with sk-abcdefghijklmnop`,
          stacktrace: [{ filename: `${HOME}/braid/src/x.ts`, function: "run" }],
        },
      },
      { home: HOME },
    );
    expect(out.exception?.value).not.toContain("sk-abcdefghijklmnop");
    expect(out.exception?.value).not.toContain(HOME);
    expect(out.exception?.stacktrace?.[0]?.filename).toBe("~/braid/src/x.ts");
  });

  it("scrubs breadcrumbs, nested context, and tags", () => {
    const out = scrubEvent(
      {
        breadcrumbs: [{ message: `ran ${HOME}/x`, data: { cmd: "export K=sk-abcdefghijklmnop" } }],
        context: { nested: { deep: [`${HOME}/y`] } },
        tags: { cwd: `${HOME}/braid` },
      },
      { home: HOME },
    );
    expect(out.breadcrumbs?.[0]?.message).toBe("~/x" === "~/x" ? "ran ~/x" : "");
    expect(JSON.stringify(out.breadcrumbs?.[0]?.data)).not.toContain("sk-abcdefghijklmnop");
    expect(JSON.stringify(out.context)).toBe(JSON.stringify({ nested: { deep: ["~/y"] } }));
    expect(out.tags?.["cwd"]).toBe("~/braid");
  });

  it("scrubs the extra secrets it is handed — the DSN carries an ingest key", () => {
    const dsn = "http://pubkey123@example.test:8300";
    const out = scrubEvent(
      { exception: { value: `POST failed to ${dsn}/ingest/pubkey123` } },
      { home: HOME, extraSecrets: [dsn] },
    );
    expect(out.exception?.value).not.toContain("pubkey123@");
  });

  it("does not mutate the input — the client keeps the original for its retry path", () => {
    const original = { exception: { value: `secret ${HOME}/x` } };
    const before = JSON.stringify(original);
    scrubEvent(original, { home: HOME });
    expect(JSON.stringify(original)).toBe(before);
  });
});

describe("resolveReporting", () => {
  it("stays off with no dsn anywhere — the default build reports nowhere", () => {
    expect(resolveReporting({}, "0.1.0", {}).dsn).toBeUndefined();
  });

  it("takes the dsn from config", () => {
    const r = resolveReporting({ errorReporting: { dsn: "http://k@h:1" } }, "0.1.0", {});
    expect(r.dsn).toBe("http://k@h:1");
  });

  it("lets the env override config", () => {
    const r = resolveReporting({ errorReporting: { dsn: "http://cfg@h:1" } }, "0.1.0", {
      [DSN_ENV]: "http://env@h:2",
    });
    expect(r.dsn).toBe("http://env@h:2");
  });

  it("treats enabled:false as a hard off that a stale env var cannot defeat", () => {
    const r = resolveReporting({ errorReporting: { enabled: false } }, "0.1.0", {
      [DSN_ENV]: "http://env@h:2",
    });
    expect(r.dsn).toBeUndefined();
  });

  it("treats an empty env value as off, so a run can be silenced inline", () => {
    const r = resolveReporting({ errorReporting: { dsn: "http://cfg@h:1" } }, "0.1.0", {
      [DSN_ENV]: "",
    });
    expect(r.dsn).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The one that counts: real client, real socket, assert the received bytes.
// ─────────────────────────────────────────────────────────────────────────────

interface Captured {
  bodies: string[];
  server: Server;
  port: number;
}

async function ingestServer(): Promise<Captured> {
  const bodies: string[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += String(c)));
    req.on("end", () => {
      bodies.push(raw);
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { bodies, server, port: (server.address() as AddressInfo).port };
}

describe("end to end: what actually reaches the wire", () => {
  afterEach(async () => {
    resetErrorReportingForTest();
    const uhoh = await import("@uh-oh/js");
    uhoh.close();
    vi.unstubAllEnvs();
  });

  it("sends a real exception with the secret and the home path already gone", async () => {
    const { bodies, server, port } = await ingestServer();
    try {
      const { initErrorReporting, reportError, flushErrorReporting } = await import("./report.js");
      const dsn = `http://testkey@127.0.0.1:${port}`;
      const started = await initErrorReporting({
        dsn,
        environment: "test",
        release: "0.1.0",
        spoolDir: "",
      });
      expect(started).toBe(true);

      const err = new Error(`refused to read ${HOME}/.ssh/id_rsa using sk-livekeyabcdefghij`);
      await reportError(err, { command: "run" });
      await flushErrorReporting(4000);

      expect(bodies.length).toBeGreaterThan(0);
      const wire = bodies.join("\n");
      // The two things that must never leave the machine.
      expect(wire).not.toContain("sk-livekeyabcdefghij");
      expect(wire).not.toContain(HOME);
      expect(wire).not.toContain("cunni");
      // And it still has to be a useful report, not an empty one.
      expect(wire).toContain("refused to read");
      expect(wire).toContain("[redacted]");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("sends nothing at all when no dsn is configured", async () => {
    const { bodies, server, port } = await ingestServer();
    try {
      const { initErrorReporting, reportError, flushErrorReporting } = await import("./report.js");
      const started = await initErrorReporting({
        environment: "test",
        release: "0.1.0",
        spoolDir: "",
      });
      expect(started).toBe(false);
      await reportError(new Error(`boom at 127.0.0.1:${port}`));
      await flushErrorReporting(500);
      expect(bodies).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("anonymizeUsername", () => {
  it("catches the username where a ~ rewrite cannot reach it — inside a directory NAME", () => {
    // Caught on the wire, not in review: the home-prefix pass leaves this intact
    // because it is not a path, just a folder whose name embeds the username.
    const out = anonymizeUsername("/tmp/C--Users-cunni-Documents-Projects/x", "C:\\Users\\cunni");
    expect(out).toBe("/tmp/C--Users-[user]-Documents-Projects/x");
  });

  it("is case-insensitive and replaces every occurrence", () => {
    expect(anonymizeUsername("CUNNI and cunni", "/home/cunni")).toBe("[user] and [user]");
  });

  it("refuses to shred paths for usernames that are ordinary path words", () => {
    for (const name of ["node", "src", "admin", "user", "temp"]) {
      const input = `/x/${name}_modules/y`;
      expect(anonymizeUsername(input, `/home/${name}`)).toBe(input);
    }
  });

  it("skips names too short to be worth the false positives", () => {
    expect(anonymizeUsername("/a/bo/c", "/home/bo")).toBe("/a/bo/c");
  });

  it("terminates on a username that is a substring of its own replacement", () => {
    // "user" is denylisted, but the guard must hold for any such name.
    expect(anonymizeUsername("xuserx", "/home/use")).toBe("x[user]rx");
  });
});
