import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { defaultConfig } from "./defaults.js";
import { loadConfig, mergeBraidConfig, projectConfigPath, userConfigPath } from "./load.js";

let homeDir: string;
let projectDir: string;
let originalHome: string | undefined;
let originalUserProfile: string | undefined;

beforeEach(async () => {
  homeDir = await mkdtemp(join(tmpdir(), "braid-home-"));
  projectDir = await mkdtemp(join(tmpdir(), "braid-project-"));
  originalHome = process.env.HOME;
  originalUserProfile = process.env.USERPROFILE;
  // os.homedir() reads these at call time (POSIX: HOME, Windows: USERPROFILE), so
  // pointing them at temp dirs redirects loadConfig()'s user-config lookup without
  // ever touching the real ~/.braid on the machine running the tests.
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
});

afterEach(async () => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  await rm(homeDir, { recursive: true, force: true });
  await rm(projectDir, { recursive: true, force: true });
});

async function writeFileEnsuringDir(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf8");
}

describe("loadConfig", () => {
  it("returns the built-in defaults when no config files exist", async () => {
    const { config, sources, warnings } = await loadConfig(projectDir);
    expect(config).toEqual(defaultConfig);
    expect(sources).toEqual(["<built-in defaults>"]);
    expect(warnings).toEqual([]);
  });

  it("merges the user config over the defaults", async () => {
    await writeFileEnsuringDir(
      userConfigPath(),
      `{ "delegation": { "maxDepth": 9 } }`,
    );

    const { config, sources } = await loadConfig(projectDir);
    expect(config.delegation.maxDepth).toBe(9);
    // Untouched sibling fields survive the merge.
    expect(config.delegation.maxConcurrent).toBe(defaultConfig.delegation.maxConcurrent);
    expect(config.delegation.pool).toEqual(defaultConfig.delegation.pool);
    expect(sources).toEqual(["<built-in defaults>", userConfigPath()]);
  });

  it("merges the project config over the user config, project wins", async () => {
    await writeFileEnsuringDir(userConfigPath(), `{ "delegation": { "maxDepth": 9 } }`);
    await writeFileEnsuringDir(projectConfigPath(projectDir), `{ "delegation": { "maxDepth": 4 } }`);

    const { config, sources } = await loadConfig(projectDir);
    expect(config.delegation.maxDepth).toBe(4);
    expect(sources).toEqual(["<built-in defaults>", userConfigPath(), projectConfigPath(projectDir)]);
  });

  it("merges models per-alias: a user override only touches the fields it sets", async () => {
    await writeFileEnsuringDir(
      userConfigPath(),
      `{ "models": { "flash": { "card": "custom card text" } } }`,
    );

    const { config } = await loadConfig(projectDir);
    expect(config.models.flash?.card).toBe("custom card text");
    // Everything else on "flash" is untouched.
    expect(config.models.flash?.engine).toBe(defaultConfig.models.flash?.engine);
    expect(config.models.flash?.id).toBe(defaultConfig.models.flash?.id);
    expect(config.models.flash?.track).toBe(defaultConfig.models.flash?.track);
    expect(config.models.flash?.domains).toEqual(defaultConfig.models.flash?.domains);
    // Other aliases are entirely untouched.
    expect(config.models.kimi).toEqual(defaultConfig.models.kimi);
  });

  it("tolerates jsonc comments and trailing commas", async () => {
    await writeFileEnsuringDir(
      userConfigPath(),
      [
        "{",
        "  // line comment before a field",
        '  "openrouter": {',
        "    /* block comment */",
        '    "maxCostPerSessionUsd": 42, // trailing comment',
        "  },",
        "}",
      ].join("\n"),
    );

    const { config, warnings } = await loadConfig(projectDir);
    expect(config.openrouter.maxCostPerSessionUsd).toBe(42);
    expect(warnings).toEqual([]);
  });

  it("reports a parse error with file and line, and falls back to the lower-precedence config", async () => {
    const badPath = userConfigPath();
    await writeFileEnsuringDir(
      badPath,
      ["{", '  "delegation": {', '    "maxDepth": 9,', "    not valid json here", "  }", "}"].join("\n"),
    );

    const { config, sources, warnings } = await loadConfig(projectDir);

    // Falls back to defaults rather than crashing or partially applying the file.
    expect(config).toEqual(defaultConfig);
    expect(sources).toEqual(["<built-in defaults>"]);
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings.some((w) => w.startsWith(badPath))).toBe(true);
    // Line number is reported (line 4, where "not valid json here" is).
    expect(warnings.some((w) => /:4:\d+:/.test(w))).toBe(true);
  });

  it("treats missing files as normal, not an error", async () => {
    // Neither user nor project config exists in this fixture.
    const { warnings, sources } = await loadConfig(projectDir);
    expect(warnings).toEqual([]);
    expect(sources).toEqual(["<built-in defaults>"]);
  });

  it("does not error when the project config is missing but the user config exists", async () => {
    await writeFileEnsuringDir(userConfigPath(), `{ "delegation": { "confirmAboveUsd": 2 } }`);
    const { config, warnings } = await loadConfig(projectDir);
    expect(config.delegation.confirmAboveUsd).toBe(2);
    expect(warnings).toEqual([]);
  });
});

describe("taintGating config", () => {
  it("defaults to on", () => {
    expect(defaultConfig.taintGating).toBe(true);
    expect(defaultConfig.taintGating).not.toBeUndefined();
  });

  it("lets a user layer turn taint gating off", async () => {
    await writeFileEnsuringDir(userConfigPath(), `{ "taintGating": false }`);
    const { config } = await loadConfig(projectDir);
    expect(config.taintGating).toBe(false);
  });

  it("lets a project layer re-enable it, project wins", async () => {
    await writeFileEnsuringDir(userConfigPath(), `{ "taintGating": false }`);
    await writeFileEnsuringDir(projectConfigPath(projectDir), `{ "taintGating": true }`);
    const { config } = await loadConfig(projectDir);
    expect(config.taintGating).toBe(true);
  });

  it("reports a non-boolean taintGating as a warning, not a crash", async () => {
    await writeFileEnsuringDir(userConfigPath(), `{ "taintGating": "sometimes" }`);
    const { config, warnings } = await loadConfig(projectDir);
    // Value is preserved as written, for doctor to report accurately.
    expect(config.taintGating).toBe("sometimes" as never);
    expect(warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("taintGating: expected a boolean")]),
    );
  });
});

describe("injectionScreen config", () => {
  it("defaults to flag (on)", () => {
    expect(defaultConfig.injectionScreen).toBe("flag");
    expect(defaultConfig.injectionScreen).not.toBeUndefined();
  });

  it("lets a user layer turn screening off", async () => {
    await writeFileEnsuringDir(userConfigPath(), `{ "injectionScreen": "off" }`);
    const { config } = await loadConfig(projectDir);
    expect(config.injectionScreen).toBe("off");
  });

  it("lets a project layer re-enable it, project wins", async () => {
    await writeFileEnsuringDir(userConfigPath(), `{ "injectionScreen": "off" }`);
    await writeFileEnsuringDir(projectConfigPath(projectDir), `{ "injectionScreen": "flag" }`);
    const { config } = await loadConfig(projectDir);
    expect(config.injectionScreen).toBe("flag");
  });

  it("warns about an unsupported value and ignores it (default-on state restored)", async () => {
    await writeFileEnsuringDir(userConfigPath(), `{ "injectionScreen": "always" }`);
    const { config, warnings } = await loadConfig(projectDir);
    // The bad value is dropped rather than handed to wire.ts, where anything
    // that is not "off" would silently enable screening.
    expect(config.injectionScreen).toBeUndefined();
    expect(warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('injectionScreen: expected "off" or "flag"'),
      ]),
    );
  });
});

describe("mergeBraidConfig", () => {
  it("deep-merges nested plain objects", () => {
    const merged = mergeBraidConfig(defaultConfig, {
      openrouter: { catalogTtlHours: 1 },
    });
    expect(merged.openrouter.catalogTtlHours).toBe(1);
    expect(merged.openrouter.apiKeyEnv).toBe(defaultConfig.openrouter.apiKeyEnv);
  });

  it("replaces arrays wholesale rather than concatenating", () => {
    const merged = mergeBraidConfig(defaultConfig, {
      delegation: { pool: ["flash"] },
    });
    expect(merged.delegation.pool).toEqual(["flash"]);
  });

  it("merges per-alias model params without discarding sibling params", () => {
    const merged = mergeBraidConfig(defaultConfig, {
      models: { kimi: { params: { temperature: 0.5 } } },
    });
    expect(merged.models.kimi?.params?.temperature).toBe(0.5);
    expect(merged.models.kimi?.params?.reasoning).toEqual(
      (defaultConfig.models.kimi?.params as { reasoning: unknown })?.reasoning,
    );
  });

  it("adds a brand-new alias without disturbing existing ones", () => {
    const merged = mergeBraidConfig(defaultConfig, {
      models: { custom: { engine: "openrouter", id: "vendor/custom-model" } },
    });
    expect(merged.models.custom).toEqual({ engine: "openrouter", id: "vendor/custom-model" });
    expect(merged.models.flash).toEqual(defaultConfig.models.flash);
  });

  it("leaves the base config untouched (no mutation)", () => {
    const before = JSON.parse(JSON.stringify(defaultConfig));
    mergeBraidConfig(defaultConfig, { delegation: { maxDepth: 99 } });
    expect(defaultConfig).toEqual(before);
  });
});

describe("sandbox config", () => {
  it("defaults to auto with network allowed and empty lists", () => {
    expect(defaultConfig.sandbox).toEqual({
      mode: "auto",
      network: "allow",
      protect: [],
      hide: [],
    });
  });

  it("merges a per-field sandbox override without touching siblings or other trees", async () => {
    await writeFileEnsuringDir(
      userConfigPath(),
      `{ "sandbox": { "network": "deny", "hide": ["~/.ssh"] } }`,
    );
    const { config } = await loadConfig(projectDir);
    expect(config.sandbox.network).toBe("deny");
    expect(config.sandbox.hide).toEqual(["~/.ssh"]);
    // Untouched sandbox fields keep their defaults.
    expect(config.sandbox.mode).toBe("auto");
    expect(config.sandbox.protect).toEqual([]);
    // Untouched config trees survive.
    expect(config.delegation).toEqual(defaultConfig.delegation);
  });

  it("lets a project layer override a scalar (mode) that the user set", async () => {
    await writeFileEnsuringDir(userConfigPath(), `{ "sandbox": { "mode": "auto" } }`);
    await writeFileEnsuringDir(projectConfigPath(projectDir), `{ "sandbox": { "mode": "off" } }`);
    const { config } = await loadConfig(projectDir);
    expect(config.sandbox.mode).toBe("off");
  });

  it("concatenates user and project protect/hide lists, deduped, user first — they are additive", async () => {
    await writeFileEnsuringDir(
      userConfigPath(),
      `{ "sandbox": { "protect": ["~/.gnupg"], "hide": ["~/.ssh"] } }`,
    );
    await writeFileEnsuringDir(
      projectConfigPath(projectDir),
      `{ "sandbox": { "protect": ["/etc/things", "~/.gnupg", "/etc/things"] } }`,
    );
    const { config } = await loadConfig(projectDir);
    expect(config.sandbox.protect).toEqual(["~/.gnupg", "/etc/things"]);
    expect(config.sandbox.hide).toEqual(["~/.ssh"]);
  });

  it("reports a bad sandbox mode/network as a warning, not a crash", async () => {
    await writeFileEnsuringDir(
      userConfigPath(),
      `{ "sandbox": { "mode": "sometimes", "network": "maybe" } }`,
    );
    const { config, warnings } = await loadConfig(projectDir);
    // Mode isn't dropped; the malformed value is preserved for doctor to see.
    expect(config.sandbox.mode).toBe("sometimes" as never);
    expect(warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('sandbox.mode: expected "auto" or "off"'),
        expect.stringContaining('sandbox.network: expected "allow" or "deny"'),
      ]),
    );
  });
});

describe("context config (compaction tuning)", () => {
  it("defaults to the engine's own compaction defaults", () => {
    expect(defaultConfig.context).toEqual({
      compactAtFraction: 0.8,
      microcompactAtFraction: 0.6,
      tailFraction: 0.3,
      minReclaimFraction: 0.05,
      keepRecentToolResults: 3,
      keepRecentTurns: 2,
      keepRecentMessages: 8,
      compactOnOverflow: true,
    });
  });

  it("merges a per-field context override without touching siblings or other trees", async () => {
    await writeFileEnsuringDir(
      userConfigPath(),
      `{ "context": { "compactAtFraction": 0.7, "keepRecentTurns": 5 } }`,
    );
    const { config, warnings } = await loadConfig(projectDir);
    expect(config.context?.compactAtFraction).toBe(0.7);
    expect(config.context?.keepRecentTurns).toBe(5);
    // Untouched context fields keep the built-in defaults.
    expect(config.context?.tailFraction).toBe(defaultConfig.context?.tailFraction);
    expect(config.context?.keepRecentMessages).toBe(defaultConfig.context?.keepRecentMessages);
    expect(config.context?.compactOnOverflow).toBe(true);
    // Other config trees survive.
    expect(config.delegation).toEqual(defaultConfig.delegation);
    expect(warnings).toEqual([]);
  });

  it("lets a project layer override a scalar the user layer set", async () => {
    await writeFileEnsuringDir(userConfigPath(), `{ "context": { "tailFraction": 0.2 } }`);
    await writeFileEnsuringDir(projectConfigPath(projectDir), `{ "context": { "tailFraction": 0.4 } }`);
    const { config } = await loadConfig(projectDir);
    expect(config.context?.tailFraction).toBe(0.4);
  });

  it("warns about an out-of-range fraction and ignores it (engine default applies)", async () => {
    await writeFileEnsuringDir(
      userConfigPath(),
      `{ "context": { "compactAtFraction": 1.5 } }`,
    );
    const { config, warnings } = await loadConfig(projectDir);
    // The bad value is dropped rather than handed to the engine, where
    // `positive()` would otherwise accept 1.5 and break the budget math.
    expect(config.context?.compactAtFraction).toBeUndefined();
    expect(config.context?.minReclaimFraction).toBe(defaultConfig.context?.minReclaimFraction);
    expect(warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining("context.compactAtFraction: expected a number in [0, 1]"),
      ]),
    );
  });

  it("warns about a non-positive-integer count and ignores it", async () => {
    await writeFileEnsuringDir(
      userConfigPath(),
      `{ "context": { "keepRecentToolResults": 0, "keepRecentMessages": 2.5 } }`,
    );
    const { config, warnings } = await loadConfig(projectDir);
    expect(config.context?.keepRecentToolResults).toBeUndefined();
    expect(config.context?.keepRecentMessages).toBeUndefined();
    expect(warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining("context.keepRecentToolResults: expected a positive integer"),
        expect.stringContaining("context.keepRecentMessages: expected a positive integer"),
      ]),
    );
  });

  it("warns about a non-boolean compactOnOverflow and ignores it", async () => {
    await writeFileEnsuringDir(
      userConfigPath(),
      `{ "context": { "compactOnOverflow": "sometimes" } }`,
    );
    const { config, warnings } = await loadConfig(projectDir);
    expect(config.context?.compactOnOverflow).toBeUndefined();
    expect(warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining("context.compactOnOverflow: expected a boolean"),
      ]),
    );
  });

  it("warns about a non-object context and ignores the whole section", async () => {
    await writeFileEnsuringDir(
      userConfigPath(),
      `{ "context": 42 }`,
    );
    const { config, warnings } = await loadConfig(projectDir);
    expect(config.context).toBeUndefined();
    expect(warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("context: expected an object")]),
    );
  });

  it("a valid context merge is untouched by validation (no spurious warnings)", async () => {
    await writeFileEnsuringDir(
      userConfigPath(),
      `{ "context": { "compactAtFraction": 0.9, "keepRecentTurns": 1, "compactOnOverflow": false } }`,
    );
    const { config, warnings } = await loadConfig(projectDir);
    expect(config.context?.compactAtFraction).toBe(0.9);
    expect(config.context?.keepRecentTurns).toBe(1);
    expect(config.context?.compactOnOverflow).toBe(false);
    expect(warnings).toEqual([]);
  });
});

describe("errorReporting config", () => {
  it("is absent by default — a stock braid has no reporting destination", () => {
    expect(defaultConfig.errorReporting).toBeUndefined();
  });

  it("accepts a well-formed dsn", async () => {
    await writeFileEnsuringDir(
      userConfigPath(),
      `{ "errorReporting": { "dsn": "https://pub@crash.example.com:8300" } }`,
    );
    const { config, warnings } = await loadConfig(projectDir);
    expect(config.errorReporting?.dsn).toBe("https://pub@crash.example.com:8300");
    expect(warnings).toEqual([]);
  });

  it("warns and drops a dsn with no public key — it would ingest as nobody", async () => {
    await writeFileEnsuringDir(
      userConfigPath(),
      `{ "errorReporting": { "dsn": "https://crash.example.com" } }`,
    );
    const { config, warnings } = await loadConfig(projectDir);
    expect(config.errorReporting?.dsn).toBeUndefined();
    expect(warnings.some((w) => w.startsWith("errorReporting.dsn"))).toBe(true);
  });

  it("warns and drops a non-url dsn rather than handing it to the client", async () => {
    await writeFileEnsuringDir(userConfigPath(), `{ "errorReporting": { "dsn": "not-a-dsn" } }`);
    const { config, warnings } = await loadConfig(projectDir);
    expect(config.errorReporting?.dsn).toBeUndefined();
    expect(warnings.some((w) => w.startsWith("errorReporting.dsn"))).toBe(true);
  });

  it("warns and drops a non-boolean enabled", async () => {
    await writeFileEnsuringDir(
      userConfigPath(),
      `{ "errorReporting": { "dsn": "https://p@h", "enabled": "yes" } }`,
    );
    const { config, warnings } = await loadConfig(projectDir);
    expect(config.errorReporting?.enabled).toBeUndefined();
    expect(config.errorReporting?.dsn).toBe("https://p@h");
    expect(warnings.some((w) => w.startsWith("errorReporting.enabled"))).toBe(true);
  });

  it("drops the whole block when it is not an object", async () => {
    await writeFileEnsuringDir(userConfigPath(), `{ "errorReporting": "on" }`);
    const { config, warnings } = await loadConfig(projectDir);
    expect(config.errorReporting).toBeUndefined();
    expect(warnings.some((w) => w.startsWith("errorReporting:"))).toBe(true);
  });
});
