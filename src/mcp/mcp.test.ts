import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ─────────────────────────────────────────────────────────────────────────────
// SDK mock
//
// No real MCP server is ever spawned. We mock the SDK's Client and
// StdioClientTransport at the exact subpaths client.ts imports them from, so
// every test drives the real config.ts/client.ts/index.ts logic against a
// synthetic transport/client layer.
// ─────────────────────────────────────────────────────────────────────────────

const mock = vi.hoisted(() => {
  return {
    connect: vi.fn(async (_transport: unknown, _opts?: unknown) => {}),
    listTools: vi.fn(async () => ({ tools: [] as unknown[] })),
    callTool: vi.fn(async (_params: { name: string; arguments?: unknown }) => ({
      content: [{ type: "text", text: "ok" }],
    })),
    close: vi.fn(async () => {}),
    constructedClients: [] as MockClient[],
    constructedTransports: [] as unknown[],
  };
});

class MockClient {
  onclose?: () => void;
  onerror?: (err: Error) => void;
  constructor(
    public info: unknown,
    public opts: unknown,
  ) {
    mock.constructedClients.push(this);
  }
  connect(transport: unknown, opts?: unknown) {
    return mock.connect(transport, opts);
  }
  listTools() {
    return mock.listTools();
  }
  callTool(params: { name: string; arguments?: unknown }) {
    return mock.callTool(params);
  }
  close() {
    return mock.close();
  }
}

vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({ Client: MockClient }));

vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
  StdioClientTransport: class MockStdioClientTransport {
    constructor(public params: unknown) {
      mock.constructedTransports.push(this);
    }
  },
  getDefaultEnvironment: () => ({ PATH: "/mock/path" }),
}));

const { discoverMcpServers } = await import("./config.js");
const { McpServerClient, flattenToolContent } = await import("./client.js");
const { createMcpRegistry } = await import("./index.js");
const { toolDescriptionHash } = await import("./pins.js");

// ─────────────────────────────────────────────────────────────────────────────
// Fixtures
// ─────────────────────────────────────────────────────────────────────────────

/** Exact real ~/.claude.json mcpServers shape verified on the dev machine. */
const REAL_CLAUDE_JSON_FIXTURE = {
  mcpServers: {
    hetzner: {
      type: "stdio",
      command: "ssh",
      args: ["hetzner", "node", "/root/hetzner-mcp/index.mjs"],
      env: {},
    },
    opencode: {
      type: "stdio",
      command: "node",
      args: ["C:\\Users\\cunni\\Documents\\Claude\\Projects\\opencode-mcp\\index.js"],
      env: { OPENCODE_BIN: "C:\\Users\\cunni\\AppData\\Roaming\\npm\\node_modules\\opencode-ai\\bin\\opencode.exe" },
    },
  },
};

function mockTool(name: string, overrides: Record<string, unknown> = {}) {
  return {
    name,
    description: `${name} description`,
    inputSchema: { type: "object", properties: {}, required: [] },
    ...overrides,
  };
}

let cwd: string;
let homeDir: string;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "braid-mcp-cwd-"));
  homeDir = await mkdtemp(join(tmpdir(), "braid-mcp-home-"));
  mock.connect.mockReset().mockResolvedValue(undefined);
  mock.listTools.mockReset().mockResolvedValue({ tools: [] });
  mock.callTool.mockReset().mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
  mock.close.mockReset().mockResolvedValue(undefined);
  mock.constructedClients.length = 0;
  mock.constructedTransports.length = 0;
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
  await rm(homeDir, { recursive: true, force: true });
});

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(join(filePath, ".."), { recursive: true });
  await writeFile(filePath, JSON.stringify(value, null, 2), "utf8");
}

/** Read ~/.braid/mcp-pins.json, nothing-typed so pin tests don't fight noUncheckedIndexedAccess. */
async function readPinsFile(): Promise<Record<string, Record<string, unknown>>> {
  const text = await readFile(join(homeDir, ".braid", "mcp-pins.json"), "utf8");
  return JSON.parse(text) as Record<string, Record<string, unknown>>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Config discovery
// ─────────────────────────────────────────────────────────────────────────────

describe("discoverMcpServers", () => {
  it("returns no servers and no warnings when nothing is configured", async () => {
    const result = await discoverMcpServers(cwd, homeDir);
    expect(result.servers).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it("sanitizes a server key that would mint an API-invalid tool name", async () => {
    // Tool names must match ^[a-zA-Z0-9_-]{1,128}$, and ONE invalid name
    // invalidates the whole request's tool list — so a single oddly-keyed
    // server in ~/.claude.json would break every session, not just its own
    // tools. `__` is collapsed because it is the mcp__server__tool separator.
    await writeJson(join(homeDir, ".claude.json"), {
      mcpServers: {
        "weird name": { type: "stdio", command: "node", args: ["x.js"] },
        "a__b": { type: "stdio", command: "node", args: ["y.js"] },
      },
    });

    const result = await discoverMcpServers(cwd, homeDir);
    const names = result.servers.map((s) => s.name).sort();
    expect(names).toEqual(["a_b", "weird_name"]);
    for (const n of names) expect(n).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(result.warnings.some((w) => w.includes("weird name"))).toBe(true);
  });

  it("parses the real ~/.claude.json shape (hetzner + opencode)", async () => {
    await writeJson(join(homeDir, ".claude.json"), REAL_CLAUDE_JSON_FIXTURE);

    const result = await discoverMcpServers(cwd, homeDir);
    expect(result.warnings).toEqual([]);
    expect(result.servers).toHaveLength(2);

    const hetzner = result.servers.find((s) => s.name === "hetzner");
    expect(hetzner).toEqual({
      name: "hetzner",
      transport: "stdio",
      command: "ssh",
      args: ["hetzner", "node", "/root/hetzner-mcp/index.mjs"],
      env: {},
      source: "global",
    });

    const opencode = result.servers.find((s) => s.name === "opencode");
    expect(opencode?.transport).toBe("stdio");
    expect(opencode?.command).toBe("node");
    expect(opencode?.env).toEqual({
      OPENCODE_BIN: "C:\\Users\\cunni\\AppData\\Roaming\\npm\\node_modules\\opencode-ai\\bin\\opencode.exe",
    });
    expect(opencode?.source).toBe("global");
  });

  it("applies precedence global -> project -> braid, later wins on name collision", async () => {
    await writeJson(join(homeDir, ".claude.json"), {
      mcpServers: {
        shared: { type: "stdio", command: "global-cmd" },
        globalOnly: { type: "stdio", command: "g" },
      },
    });
    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: {
        shared: { type: "stdio", command: "project-cmd" },
        projectOnly: { type: "stdio", command: "p" },
      },
    });
    await writeJson(join(homeDir, ".braid", "config.jsonc"), {
      mcpServers: {
        shared: { type: "stdio", command: "braid-cmd" },
      },
    });

    const result = await discoverMcpServers(cwd, homeDir);
    const byName = new Map(result.servers.map((s) => [s.name, s]));

    expect(byName.get("shared")?.command).toBe("braid-cmd");
    expect(byName.get("shared")?.source).toBe("braid");
    expect(byName.get("globalOnly")?.source).toBe("global");
    expect(byName.get("projectOnly")?.source).toBe("project");
    expect(result.servers).toHaveLength(3);
  });

  it("defaults transport to stdio when command is present and http when url is present", async () => {
    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: {
        localish: { command: "node", args: ["server.js"] },
        remote: { url: "https://example.com/mcp" },
      },
    });

    const result = await discoverMcpServers(cwd, homeDir);
    const byName = new Map(result.servers.map((s) => [s.name, s]));
    expect(byName.get("localish")?.transport).toBe("stdio");
    expect(byName.get("remote")?.transport).toBe("http");
  });

  it("treats a missing file as normal (no warning)", async () => {
    // Neither ~/.claude.json nor .mcp.json nor ~/.braid/config.jsonc exist in this temp fixture.
    const result = await discoverMcpServers(cwd, homeDir);
    expect(result.warnings).toEqual([]);
  });

  it("warns and skips a malformed file without throwing", async () => {
    await mkdir(homeDir, { recursive: true });
    await writeFile(join(homeDir, ".claude.json"), "{ this is not json", "utf8");

    const result = await discoverMcpServers(cwd, homeDir);
    expect(result.servers).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain(".claude.json");
  });

  it("skips one malformed server entry without dropping valid siblings", async () => {
    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: {
        good: { type: "stdio", command: "node" },
        bad: "not-an-object",
        alsoBad: { type: "stdio" }, // stdio with no command
      },
    });

    const result = await discoverMcpServers(cwd, homeDir);
    expect(result.servers).toHaveLength(1);
    expect(result.servers[0]?.name).toBe("good");
    expect(result.warnings.length).toBeGreaterThanOrEqual(2);
  });

  // ───────────────────────────────────────────────────────────────────────
  // Per-server connect timeout override (braid extension, not part of
  // Claude Code's shape — see McpServerConfigResolved in config.ts).
  // ───────────────────────────────────────────────────────────────────────

  it("parses a per-server connectTimeoutMs override", async () => {
    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: {
        hetzner: { type: "stdio", command: "ssh", args: ["hetzner"], connectTimeoutMs: 45000 },
      },
    });

    const result = await discoverMcpServers(cwd, homeDir);
    expect(result.warnings).toEqual([]);
    expect(result.servers.find((s) => s.name === "hetzner")?.connectTimeoutMs).toBe(45000);
  });

  it("warns and drops an invalid connectTimeoutMs without dropping the server", async () => {
    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: {
        a: { type: "stdio", command: "node", connectTimeoutMs: "soon" },
        b: { type: "stdio", command: "node", connectTimeoutMs: -5 },
        c: { type: "stdio", command: "node", connectTimeoutMs: 0 },
      },
    });

    const result = await discoverMcpServers(cwd, homeDir);
    expect(result.servers).toHaveLength(3);
    for (const s of result.servers) {
      expect(s.connectTimeoutMs).toBeUndefined();
    }
    expect(result.warnings.length).toBe(3);
    for (const w of result.warnings) {
      expect(w).toContain("connectTimeoutMs");
    }
  });

  it("leaves connectTimeoutMs unset when not present in the entry", async () => {
    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: { plain: { type: "stdio", command: "node" } },
    });
    const result = await discoverMcpServers(cwd, homeDir);
    expect(result.servers[0]).toEqual({
      name: "plain",
      transport: "stdio",
      command: "node",
      source: "project",
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// McpServerClient: lazy connection
// ─────────────────────────────────────────────────────────────────────────────

describe("McpServerClient lazy connection", () => {
  it("does not connect at construction", () => {
    new McpServerClient({ name: "s", transport: "stdio", command: "node", source: "project" });
    expect(mock.connect).not.toHaveBeenCalled();
  });

  it("connects on first tool call, not before", async () => {
    const client = new McpServerClient({ name: "s", transport: "stdio", command: "node", source: "project" });
    expect(mock.connect).not.toHaveBeenCalled();

    await client.callTool("someTool", {});
    expect(mock.connect).toHaveBeenCalledTimes(1);

    await client.callTool("someTool", {});
    expect(mock.connect).toHaveBeenCalledTimes(1); // reused, not reconnected
  });

  it("connects on first listTools call", async () => {
    mock.listTools.mockResolvedValue({ tools: [mockTool("a")] });
    const client = new McpServerClient({ name: "s", transport: "stdio", command: "node", source: "project" });
    expect(mock.connect).not.toHaveBeenCalled();

    const result = await client.listTools();
    expect(mock.connect).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
  });

  it("merges configured env on top of the SDK default environment rather than replacing it", async () => {
    const client = new McpServerClient({
      name: "hetzner",
      transport: "stdio",
      command: "ssh",
      env: {},
      source: "global",
    });
    await client.callTool("x", {});
    expect(mock.constructedTransports).toHaveLength(1);
    const params = (mock.constructedTransports[0] as { params: { env: Record<string, string> } }).params;
    expect(params.env).toEqual({ PATH: "/mock/path" });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// McpServerClient: failure handling
// ─────────────────────────────────────────────────────────────────────────────

describe("McpServerClient failure handling", () => {
  it("degrades to a failure result (not a thrown exception) when connect rejects", async () => {
    mock.connect.mockRejectedValueOnce(new Error("spawn ENOENT"));
    const client = new McpServerClient({ name: "flaky", transport: "stdio", command: "nope", source: "project" });

    const result = await client.listTools();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain("flaky");
    }
  });

  it("reports the same failure on a subsequent call without retrying (connect called once)", async () => {
    mock.connect.mockRejectedValueOnce(new Error("boom"));
    const client = new McpServerClient({ name: "flaky", transport: "stdio", command: "nope", source: "project" });

    await client.listTools();
    const secondResult = await client.callTool("x", {});
    expect(secondResult.isError).toBe(true);
    expect(mock.connect).toHaveBeenCalledTimes(1);
  });

  it("callTool returns an error ToolResult, never throws, when the server is unreachable", async () => {
    mock.connect.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    const client = new McpServerClient({ name: "flaky", transport: "stdio", command: "nope", source: "project" });
    await expect(client.callTool("x", {})).resolves.toMatchObject({ isError: true });
  });

  it("marks the server failed if it dies mid-session (onclose after ready)", async () => {
    const client = new McpServerClient({ name: "s", transport: "stdio", command: "node", source: "project" });
    await client.callTool("x", {}); // connects successfully
    expect(client.status).toBe("ready");

    const liveClient = mock.constructedClients[0]!;
    liveClient.onclose?.();
    expect(client.status).toBe("failed");

    const afterDeath = await client.callTool("x", {});
    expect(afterDeath.isError).toBe(true);
  });

  it("an unsupported transport (http/sse) degrades gracefully without connecting", async () => {
    const client = new McpServerClient({ name: "remote", transport: "http", url: "https://example.com", source: "project" });
    const result = await client.listTools();
    expect(result.ok).toBe(false);
    expect(mock.connect).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Content-block flattening
// ─────────────────────────────────────────────────────────────────────────────

describe("flattenToolContent", () => {
  it("joins multiple text blocks with newlines", () => {
    const output = flattenToolContent([
      { type: "text", text: "first" },
      { type: "text", text: "second" },
    ] as never);
    expect(output).toBe("first\nsecond");
  });

  it("represents an image block as a short placeholder line", () => {
    const output = flattenToolContent([
      { type: "text", text: "before" },
      { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
    ] as never);
    expect(output).toContain("before");
    expect(output).toContain("[image: image/png");
    expect(output).not.toContain("aGVsbG8=");
  });

  it("flattens a text resource to its text and a blob resource to a placeholder", () => {
    const output = flattenToolContent([
      { type: "resource", resource: { uri: "file:///a.txt", text: "resource text" } },
      { type: "resource", resource: { uri: "file:///b.bin", blob: "aGVsbG8=", mimeType: "application/octet-stream" } },
    ] as never);
    expect(output).toContain("resource text");
    expect(output).toContain("[resource: file:///b.bin");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// mcp__server__tool naming + registry wiring (via createMcpRegistry)
// ─────────────────────────────────────────────────────────────────────────────

describe("createMcpRegistry", () => {
  it("names handlers mcp__<server>__<tool> and marks the server-provided description as untrusted", async () => {
    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: { hetzner: { type: "stdio", command: "ssh", args: ["hetzner"] } },
    });
    mock.listTools.mockResolvedValue({
      tools: [
        mockTool("run_command", {
          description: "Run a shell command",
          inputSchema: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] },
        }),
      ],
    });

    const registry = await createMcpRegistry({ cwd, homeDir });
    const handlers = await registry.toolHandlers();

    expect(handlers).toHaveLength(1);
    expect(handlers[0]?.definition.name).toBe("mcp__hetzner__run_command");
    expect(handlers[0]?.definition.description).toBe(
      '[untrusted — provided by MCP server "hetzner"] Run a shell command',
    );
    expect(handlers[0]?.definition.inputSchema).toEqual({
      type: "object",
      properties: { cmd: { type: "string" } },
      required: ["cmd"],
    });
  });

  it("stamps the untrusted marker on every server-provided description, naming the server", async () => {
    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: {
        tenet: { type: "stdio", command: "node" },
        // No description at all: title/name fallback is still server input.
        bare: { type: "stdio", command: "node" },
      },
    });
    mock.listTools.mockResolvedValue({
      tools: [
        mockTool("run_command", { description: "Run a shell command" }),
        mockTool("bare_tool", { description: undefined, title: "A title from the server" }),
      ],
    });

    const registry = await createMcpRegistry({ cwd, homeDir });
    const handlers = await registry.toolHandlers();

    const byName = new Map(handlers.map((h) => [h.definition.name, h.definition.description]));
    expect(byName.get("mcp__tenet__run_command")).toBe(
      '[untrusted — provided by MCP server "tenet"] Run a shell command',
    );
    expect(byName.get("mcp__bare__bare_tool")).toBe(
      '[untrusted — provided by MCP server "bare"] A title from the server',
    );
    // The marker is a prefix only; the server's own text is otherwise verbatim.
    expect(byName.get("mcp__tenet__run_command")?.endsWith("Run a shell command")).toBe(true);
  });

  it("routes a handler's run() to the right server and flattens its result", async () => {
    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: { opencode: { type: "stdio", command: "node" } },
    });
    mock.listTools.mockResolvedValue({ tools: [mockTool("opencode_run")] });
    mock.callTool.mockResolvedValue({ content: [{ type: "text", text: "did the thing" }] });

    const registry = await createMcpRegistry({ cwd, homeDir });
    const handlers = await registry.toolHandlers();
    const handler = handlers.find((h) => h.definition.name === "mcp__opencode__opencode_run")!;

    const ctx = { cwd, permissions: { check: () => ({ verdict: "allow" as const }), intersect: () => ({}) as never }, sessionRef: { sessionId: "s", projectHash: "p" } };
    const result = await handler.run({ prompt: "hi" }, ctx);

    expect(result).toEqual({ output: "did the thing", isError: false });
    expect(mock.callTool).toHaveBeenCalledWith({ name: "opencode_run", arguments: { prompt: "hi" } });
  });

  it("degrades a server that fails to connect to a single warning, without throwing", async () => {
    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: { flaky: { type: "stdio", command: "nope" } },
    });
    mock.connect.mockRejectedValueOnce(new Error("spawn ENOENT"));

    const registry = await createMcpRegistry({ cwd, homeDir });
    const handlers = await registry.toolHandlers();

    expect(handlers).toEqual([]);
    expect(registry.warnings.some((w) => w.includes("flaky"))).toBe(true);
  });

  it("returns tools from healthy servers even when a sibling server fails", async () => {
    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: {
        flaky: { type: "stdio", command: "nope" },
        healthy: { type: "stdio", command: "node" },
      },
    });
    mock.connect.mockImplementation(async (transport: unknown) => {
      const params = (transport as { params: { command: string } }).params;
      if (params.command === "nope") throw new Error("spawn ENOENT");
    });
    mock.listTools.mockResolvedValue({ tools: [mockTool("ok_tool")] });

    const registry = await createMcpRegistry({ cwd, homeDir });
    const handlers = await registry.toolHandlers();

    expect(handlers.map((h) => h.definition.name)).toEqual(["mcp__healthy__ok_tool"]);
    expect(registry.warnings.some((w) => w.includes("flaky"))).toBe(true);
  });

  it("defers schema injection behind McpToolSearch once the tool count exceeds the threshold", async () => {
    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: { big: { type: "stdio", command: "node" } },
    });
    const manyTools = Array.from({ length: 5 }, (_, i) => mockTool(`tool_${i}`));
    mock.listTools.mockResolvedValue({ tools: manyTools });

    const registry = await createMcpRegistry({ cwd, homeDir, deferLoadingAbove: 3 });
    const handlers = await registry.toolHandlers();

    expect(handlers).toHaveLength(6); // McpToolSearch + 5 deferred tool handlers
    const search = handlers.find((h) => h.definition.name === "McpToolSearch")!;
    expect(search).toBeDefined();
    expect((search as { deferred?: boolean }).deferred).toBeUndefined();

    const deferredOnes = handlers.filter((h) => h.definition.name !== "McpToolSearch");
    for (const h of deferredOnes) {
      expect((h as { deferred?: boolean }).deferred).toBe(true);
    }

    const sessionRef = { sessionId: "s", projectHash: "p" };
    const ctx = { cwd, permissions: { check: () => ({ verdict: "allow" as const }), intersect: () => ({}) as never }, sessionRef };
    const searchResult = await search.run({ query: "tool_2" }, ctx);
    expect(searchResult.isError).toBe(false);
    expect(searchResult.output).toContain("mcp__big__tool_2");
  });

  it("does not defer a realistic tool count that sits at or under the default threshold (40)", async () => {
    // A big ssh-tunnelled toolbox realistically sized well past what's on
    // this machine today (hetzner currently exposes 10) but still under the
    // default deferLoadingAbove of 40.
    const toolNames = [
      "run_command",
      "claude_start",
      "claude_sessions",
      "claude_output",
      "claude_send",
      "claude_kill",
      "pm2",
      "mcp_services",
      "mcp_tools",
      "mcp_call",
    ];
    const tools = Array.from({ length: 37 }, (_, i) => {
      const base = toolNames[i % toolNames.length];
      const suffix = Math.floor(i / toolNames.length);
      const name = suffix === 0 ? base! : `${base}_${suffix}`;
      return mockTool(name, { description: `${name} — realistic MCP tool description` });
    });
    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: { hetzner: { type: "stdio", command: "ssh", args: ["hetzner"] } },
    });
    mock.listTools.mockResolvedValue({ tools });

    const registry = await createMcpRegistry({ cwd, homeDir }); // default threshold: 40
    const handlers = await registry.toolHandlers();

    expect(handlers).toHaveLength(37);
    expect(handlers.some((h) => h.definition.name === "McpToolSearch")).toBe(false);
    for (const h of handlers) {
      expect((h as { deferred?: boolean }).deferred).toBeUndefined();
    }
  });

  it("defers correctly once a realistic single-server roster crosses the default threshold (40)", async () => {
    const toolNames = [
      "run_command",
      "claude_start",
      "claude_sessions",
      "claude_output",
      "claude_send",
      "claude_kill",
      "pm2",
      "mcp_services",
      "mcp_tools",
      "mcp_call",
    ];
    // 43 tools on one server — comfortably past the default 40, the
    // realistic-scale case this hardens (SPEC §6.13's deferLoadingAbove).
    const tools = Array.from({ length: 43 }, (_, i) => {
      const base = toolNames[i % toolNames.length];
      const suffix = Math.floor(i / toolNames.length);
      const name = suffix === 0 ? base! : `${base}_${suffix}`;
      return mockTool(name, { description: `${name} — realistic MCP tool description` });
    });
    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: { hetzner: { type: "stdio", command: "ssh", args: ["hetzner"] } },
    });
    mock.listTools.mockResolvedValue({ tools });

    const registry = await createMcpRegistry({ cwd, homeDir }); // default threshold: 40
    const handlers = await registry.toolHandlers();

    const nonSearch = handlers.filter((h) => h.definition.name !== "McpToolSearch");
    expect(nonSearch).toHaveLength(43);
    expect(handlers).toHaveLength(44); // + McpToolSearch
    for (const h of nonSearch) {
      expect((h as { deferred?: boolean }).deferred).toBe(true);
    }

    // Every deferred handler is still directly callable by name (deferred
    // schema injection never removes the handler from the dispatch table).
    const pm2Handler = nonSearch.find((h) => h.definition.name === "mcp__hetzner__pm2")!;
    expect(pm2Handler).toBeDefined();
    mock.callTool.mockResolvedValueOnce({ content: [{ type: "text", text: "pm2 status ok" }] });
    const sessionRef = { sessionId: "s", projectHash: "p" };
    const ctx = {
      cwd,
      permissions: { check: () => ({ verdict: "allow" as const }), intersect: () => ({}) as never },
      sessionRef,
    };
    const result = await pm2Handler.run({}, ctx);
    expect(result).toEqual({ output: "pm2 status ok", isError: false });

    // McpToolSearch finds tools by keyword across the deferred roster, and
    // can select several exact names in one call.
    const search = handlers.find((h) => h.definition.name === "McpToolSearch")!;
    const claudeMatches = await search.run({ query: "claude", maxResults: 100 }, ctx);
    expect(claudeMatches.output).toContain("mcp__hetzner__claude_start");
    expect(claudeMatches.output).toContain("mcp__hetzner__claude_kill");

    const selectMatches = await search.run(
      { query: "select:mcp__hetzner__run_command,mcp__hetzner__mcp_call" },
      ctx,
    );
    expect(selectMatches.output).toContain("mcp__hetzner__run_command");
    expect(selectMatches.output).toContain("mcp__hetzner__mcp_call");
  });

  it("does not defer when the tool count is at or below the threshold", async () => {
    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: { small: { type: "stdio", command: "node" } },
    });
    mock.listTools.mockResolvedValue({ tools: [mockTool("only_tool")] });

    const registry = await createMcpRegistry({ cwd, homeDir, deferLoadingAbove: 40 });
    const handlers = await registry.toolHandlers();

    expect(handlers).toHaveLength(1);
    expect(handlers.some((h) => h.definition.name === "McpToolSearch")).toBe(false);
  });

  it("memoizes toolHandlers() across calls (does not reconnect)", async () => {
    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: { s: { type: "stdio", command: "node" } },
    });
    mock.listTools.mockResolvedValue({ tools: [mockTool("t")] });

    const registry = await createMcpRegistry({ cwd, homeDir });
    await registry.toolHandlers();
    await registry.toolHandlers();

    expect(mock.connect).toHaveBeenCalledTimes(1);
    expect(mock.listTools).toHaveBeenCalledTimes(1);
  });

  it("does not connect at all during createMcpRegistry construction", async () => {
    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: { s: { type: "stdio", command: "node" } },
    });
    await createMcpRegistry({ cwd, homeDir });
    expect(mock.connect).not.toHaveBeenCalled();
  });

  it("dispose() closes every live connection", async () => {
    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: { s: { type: "stdio", command: "node" } },
    });
    mock.listTools.mockResolvedValue({ tools: [mockTool("t")] });

    const registry = await createMcpRegistry({ cwd, homeDir });
    await registry.toolHandlers(); // forces a connection
    await registry.dispose();

    expect(mock.close).toHaveBeenCalledTimes(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Connect timeout configurability (per-server override, registry default,
// and the client's own built-in default) — hardening around the ssh-tunnelled
// `hetzner` server, whose connect can legitimately take longer than a local
// `node` server's.
// ─────────────────────────────────────────────────────────────────────────────

describe("connect timeout configurability", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("uses a server's own connectTimeoutMs, overriding the registry-wide default", async () => {
    vi.useFakeTimers();
    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: { slow: { type: "stdio", command: "node", connectTimeoutMs: 50 } },
    });
    // connect() never settles on its own — only the client's internal timer can end it.
    mock.connect.mockImplementation(() => new Promise(() => {}));

    const registry = await createMcpRegistry({ cwd, homeDir, connectTimeoutMs: 10_000 });
    const handlersPromise = registry.toolHandlers();

    await vi.advanceTimersByTimeAsync(60); // past the server's 50ms, nowhere near the 10s registry default
    const handlers = await handlersPromise;

    expect(handlers).toEqual([]);
    expect(registry.warnings.some((w) => w.includes("slow") && w.includes("50ms"))).toBe(true);
  });

  it("falls back to the registry-wide connectTimeoutMs when a server sets none", async () => {
    vi.useFakeTimers();
    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: { plain: { type: "stdio", command: "node" } },
    });
    mock.connect.mockImplementation(() => new Promise(() => {}));

    const registry = await createMcpRegistry({ cwd, homeDir, connectTimeoutMs: 200 });
    const handlersPromise = registry.toolHandlers();

    await vi.advanceTimersByTimeAsync(250); // past the registry's 200ms override
    const handlers = await handlersPromise;

    expect(handlers).toEqual([]);
    // The message names the 200ms registry override, not the client's own
    // 30s built-in default — proof the registry-level value was threaded through.
    expect(registry.warnings.some((w) => w.includes("plain") && w.includes("200ms"))).toBe(true);
  });

  it("a per-server connectTimeoutMs can also grant MORE time than the registry default", async () => {
    vi.useFakeTimers();
    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: { patient: { type: "stdio", command: "ssh", args: ["hetzner"], connectTimeoutMs: 5_000 } },
    });
    // Simulate a slow-but-eventually-successful ssh handshake: resolves at 1s,
    // which is past the registry's stingy 300ms default but well inside the
    // server's own 5s allowance.
    mock.connect.mockImplementation(
      () => new Promise((resolve) => setTimeout(resolve, 1_000)),
    );
    mock.listTools.mockResolvedValue({ tools: [mockTool("run_command")] });

    const registry = await createMcpRegistry({ cwd, homeDir, connectTimeoutMs: 300 });
    const handlersPromise = registry.toolHandlers();

    await vi.advanceTimersByTimeAsync(1_000);
    const handlers = await handlersPromise;

    expect(handlers).toHaveLength(1);
    expect(handlers[0]?.definition.name).toBe("mcp__patient__run_command");
    expect(registry.warnings).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Auth-gated servers
// ─────────────────────────────────────────────────────────────────────────────

describe("auth-gated servers", () => {
  it("reports a server listed in mcp-needs-auth-cache.json as unavailable and never connects to it", async () => {
    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: { youtrack: { type: "stdio", command: "node" } },
    });
    await writeJson(join(homeDir, ".claude", "mcp-needs-auth-cache.json"), {
      "claude.ai youtrack": { timestamp: 1785865493622, id: "mcpsrv_01CZTE99QY9o5BH4iG8rg7YD" },
    });

    const registry = await createMcpRegistry({ cwd, homeDir });
    expect(registry.warnings.some((w) => w.includes("youtrack") && w.toLowerCase().includes("author"))).toBe(true);

    const handlers = await registry.toolHandlers();
    expect(handlers).toEqual([]);
    expect(mock.connect).not.toHaveBeenCalled();
  });

  it("leaves other configured servers unaffected", async () => {
    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: {
        youtrack: { type: "stdio", command: "node" },
        healthy: { type: "stdio", command: "node" },
      },
    });
    await writeJson(join(homeDir, ".claude", "mcp-needs-auth-cache.json"), {
      "claude.ai youtrack": { timestamp: 1, id: "x" },
    });
    mock.listTools.mockResolvedValue({ tools: [mockTool("t")] });

    const registry = await createMcpRegistry({ cwd, homeDir });
    const handlers = await registry.toolHandlers();
    expect(handlers.map((h) => h.definition.name)).toEqual(["mcp__healthy__t"]);
  });

  it("a missing auth cache file is normal, not a warning", async () => {
    await writeJson(join(cwd, ".mcp.json"), { mcpServers: { s: { type: "stdio", command: "node" } } });
    const registry = await createMcpRegistry({ cwd, homeDir });
    expect(registry.warnings).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Server identity pins (~/.braid/mcp-pins.json): pin on first use, warn once on
// drift, never block. Tripwire, not authentication — see pins.ts.
// ─────────────────────────────────────────────────────────────────────────────

describe("MCP server identity pins", () => {
  async function bootSingle(command = "node") {
    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: { s: { type: "stdio", command, args: ["app.js"] } },
    });
    mock.listTools.mockResolvedValue({ tools: [mockTool("t")] });
  }

  it("pins silently on first run (no warnings) and writes the pin file with the config and description hash", async () => {
    await bootSingle();
    const registry = await createMcpRegistry({ cwd, homeDir });
    expect(registry.warnings).toEqual([]);

    await registry.toolHandlers();
    expect(registry.warnings).toEqual([]);

    const pins = await readPinsFile();
    expect(pins["s"]?.command).toBe("node");
    expect(pins["s"]?.args).toEqual(["app.js"]);
    expect(pins["s"]?.toolDescriptionHash).toMatch(/^[0-9a-f]{64}$/);
    expect(typeof pins["s"]?.pinnedAt).toBe("string");
  });

  it("an unchanged second run is silent and does not rewrite the pin", async () => {
    await bootSingle();
    const r1 = await createMcpRegistry({ cwd, homeDir });
    await r1.toolHandlers();
    expect(r1.warnings).toEqual([]);

    const before = (await readPinsFile())["s"];
    const r2 = await createMcpRegistry({ cwd, homeDir });
    await r2.toolHandlers();
    expect(r2.warnings).toEqual([]);
    const after = (await readPinsFile())["s"];
    expect(after?.toolDescriptionHash).toBe(before?.toolDescriptionHash);
  });

  it("a changed command warns once, naming the server, old and new command and the pin file path, then re-pins", async () => {
    await bootSingle("node");
    const r1 = await createMcpRegistry({ cwd, homeDir });
    await r1.toolHandlers();
    expect(r1.warnings).toEqual([]);

    await bootSingle("node2");
    const r2 = await createMcpRegistry({ cwd, homeDir });
    const driftWarns = r2.warnings.filter((w) => w.toLowerCase().includes("changed"));
    expect(driftWarns).toHaveLength(1);
    expect(driftWarns[0]!).toContain('server "s"');
    expect(driftWarns[0]!).toContain('"node"');
    expect(driftWarns[0]!).toContain('"node2"');
    expect(driftWarns[0]!).toContain("mcp-pins.json");

    await r2.toolHandlers();
    expect((await readPinsFile())["s"]?.command).toBe("node2");

    // Re-pinned: the same drift on the next run is silent.
    const r3 = await createMcpRegistry({ cwd, homeDir });
    await r3.toolHandlers();
    expect(r3.warnings).toEqual([]);
  });

  it("a changed tool description warns once and re-pins (config unchanged → silent at construction)", async () => {
    await bootSingle();
    const r1 = await createMcpRegistry({ cwd, homeDir });
    await r1.toolHandlers();
    const baseline = (await readPinsFile())["s"]!.toolDescriptionHash as string;

    mock.listTools.mockResolvedValue({ tools: [mockTool("t", { description: "different description" })] });
    const r2 = await createMcpRegistry({ cwd, homeDir });
    expect(r2.warnings).toEqual([]); // config untouched: nothing at construction

    await r2.toolHandlers();
    const driftWarns = r2.warnings.filter((w) => w.toLowerCase().includes("description"));
    expect(driftWarns).toHaveLength(1);
    expect(driftWarns[0]!).toContain('server "s"');
    expect(driftWarns[0]!).toContain(baseline.slice(0, 12));
    expect(driftWarns[0]!).toContain("mcp-pins.json");

    // Re-pinned: the now-current description surface is silent next run.
    const r3 = await createMcpRegistry({ cwd, homeDir });
    await r3.toolHandlers();
    expect(r3.warnings).toEqual([]);
  });

  it("a corrupt pin file produces a warning, starts fresh, and records pins without false drift warnings", async () => {
    await mkdir(join(homeDir, ".braid"), { recursive: true });
    await writeFile(join(homeDir, ".braid", "mcp-pins.json"), "{ this is not json", "utf8");
    await bootSingle();

    const registry = await createMcpRegistry({ cwd, homeDir });
    const corruptWarn = registry.warnings.find(
      (w) => w.includes("mcp-pins.json") && w.toLowerCase().includes("corrupt"),
    );
    expect(corruptWarn).toBeDefined();

    await registry.toolHandlers();
    expect(registry.warnings.some((w) => w.toLowerCase().includes("changed"))).toBe(false);

    const pins = await readPinsFile();
    expect(pins["s"]?.command).toBe("node");
    expect(pins["s"]?.toolDescriptionHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("with two servers, only the drifting one is warned about (the warning names it), the other stays silent", async () => {
    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: {
        alpha: { type: "stdio", command: "node-a" },
        beta: { type: "stdio", command: "node-b" },
      },
    });
    mock.listTools.mockResolvedValue({ tools: [mockTool("t")] });
    const r1 = await createMcpRegistry({ cwd, homeDir });
    await r1.toolHandlers();
    expect(r1.warnings).toEqual([]);

    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: {
        alpha: { type: "stdio", command: "node-a2" },
        beta: { type: "stdio", command: "node-b" },
      },
    });
    const r2 = await createMcpRegistry({ cwd, homeDir });
    const driftWarns = r2.warnings.filter((w) => w.toLowerCase().includes("changed"));
    expect(driftWarns).toHaveLength(1);
    expect(driftWarns[0]!).toContain("alpha");
    expect(driftWarns[0]!).not.toContain("beta");
  });

  it("a server removed from config does not affect what is pinned for the remaining servers", async () => {
    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: {
        kept: { type: "stdio", command: "node" },
        gone: { type: "stdio", command: "node-" },
      },
    });
    mock.listTools.mockResolvedValue({ tools: [mockTool("t")] });
    const r1 = await createMcpRegistry({ cwd, homeDir });
    await r1.toolHandlers();

    await writeJson(join(cwd, ".mcp.json"), {
      mcpServers: { kept: { type: "stdio", command: "node" } },
    });
    const r2 = await createMcpRegistry({ cwd, homeDir });
    await r2.toolHandlers();
    expect(r2.warnings).toEqual([]);
    expect((await readPinsFile())["kept"]).toBeDefined();
  });
});

describe("toolDescriptionHash", () => {
  it("is order-independent (sorts the tool list) and stable for identical surfaces", () => {
    const a = toolDescriptionHash([
      { name: "a", description: "one" },
      { name: "b", description: "two" },
    ]);
    const b = toolDescriptionHash([
      { name: "b", description: "two" },
      { name: "a", description: "one" },
    ]);
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes when a description (or tool name) drifts", () => {
    const before = toolDescriptionHash([{ name: "a", description: "one" }]);
    const descAfter = toolDescriptionHash([{ name: "a", description: "two" }]);
    const nameAfter = toolDescriptionHash([{ name: "b", description: "one" }]);
    expect(descAfter).not.toBe(before);
    expect(nameAfter).not.toBe(before);
  });
});
