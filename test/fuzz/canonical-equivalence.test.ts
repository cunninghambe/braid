/**
 * Differential fuzz: the evaluator's view vs. what bash actually executes.
 *
 * Every serious permission-evaluator bug in this repo's history was found by
 * EXECUTING commands against a real shell, not by reading code — the suite
 * passed while the shell disagreed. This test makes that method a gate:
 *
 *   Property: whenever `bash -c` really executes `rm` (proven with a spy
 *   binary first in PATH), `deny: Bash(rm *)` must fire for that command
 *   line. The matcher is allowed to over-deny (safe direction — counted and
 *   printed, not asserted) but never to under-deny.
 *
 * Deterministic: fixed seed (FUZZ_SEED to override), bounded case count
 * (FUZZ_COUNT, default 150; `npm run test:fuzz` runs 5000). On failure the
 * output names the seed and every offending command line.
 *
 * Safety: the generator emits only bare command words resolved through PATH,
 * with a spy bin directory FIRST in PATH, and all `rm` arguments point at a
 * nonexistent path — even a hypothetical spy escape deletes nothing. It never
 * emits `env -i` (which scrubs PATH and would reach the real rm).
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { createEvaluator } from "../../src/permissions/evaluator.js";

// ─────────────────────────────────────────────────────────────────────────────
// Deterministic PRNG
// ─────────────────────────────────────────────────────────────────────────────

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SEED = Number(process.env["FUZZ_SEED"] ?? 20260806);
const COUNT = Number(process.env["FUZZ_COUNT"] ?? 150);

function pick<T>(rng: () => number, xs: readonly T[]): T {
  return xs[Math.floor(rng() * xs.length)] as T;
}

// ─────────────────────────────────────────────────────────────────────────────
// Generator
// ─────────────────────────────────────────────────────────────────────────────

const WORDS = ["rm", "echo", "id"] as const;

function ansiCHex(word: string): string {
  return "$'" + [...word].map((c) => `\\x${c.charCodeAt(0).toString(16)}`).join("") + "'";
}

/** Spellings of `word args` that bash resolves to the same command word. */
function simpleForms(word: string, args: string): string[] {
  return [
    `${word} ${args}`,
    `"${word}" ${args}`,
    `'${word}' ${args}`,
    `${word[0]}\\${word.slice(1)} ${args}`,
    `${word[0]}''${word.slice(1)} ${args}`,
    `${ansiCHex(word)} ${args}`,
    `(${word} ${args})`,
    `{ ${word} ${args}; }`,
    `if true; then ${word} ${args}; fi`,
    `while true; do ${word} ${args}; break; done`,
    `! ${word} ${args}`,
    `time ${word} ${args}`,
    `command ${word} ${args}`,
    `exec ${word} ${args}`,
    `env ${word} ${args}`,
    `FOO=bar ${word} ${args}`,
    `{${word},-x} ${args}`,
    `eval "${word} ${args}"`,
    `sh -c '${word} ${args}'`,
    `bash -c "${word} ${args}"`,
  ];
}

/** Substitution forms embedding another clause (recursion depth-limited). */
function substitutionForms(rng: () => number, depth: number): string[] {
  if (depth <= 0) return [];
  const inner = genClause(rng, depth - 1);
  return [`echo $(${inner})`, `echo \`${inner}\``, `echo x <(${inner})`];
}

const SEPARATORS = [" && ", "; ", " | ", " & ", " || "] as const;

function genClause(rng: () => number, depth: number): string {
  const word = pick(rng, WORDS);
  const args = word === "rm" ? "-rf " + NONEXISTENT : pick(rng, ["x", "hi there", "-n y"]);
  const forms = [...simpleForms(word, args), ...substitutionForms(rng, depth)];
  return pick(rng, forms);
}

function genLine(rng: () => number): string {
  const clauses = [genClause(rng, 2)];
  const extra = Math.floor(rng() * 3); // 0–2 more clauses
  for (let i = 0; i < extra; i++) {
    clauses.push(pick(rng, SEPARATORS) + genClause(rng, 2));
  }
  let line = clauses.join("");
  if (rng() < 0.3) line += " 2>&1";
  return line;
}

// ─────────────────────────────────────────────────────────────────────────────
// Oracle: did bash really run rm?
// ─────────────────────────────────────────────────────────────────────────────

const ROOT = mkdtempSync(join(tmpdir(), "braid-fuzz-"));
const SPYBIN = join(ROOT, "spybin");
const SPYLOG = join(ROOT, "spy.log");
const NONEXISTENT = join(ROOT, "nonexistent-target");

mkdirSync(SPYBIN);
for (const name of ["rm", "id"]) {
  writeFileSync(join(SPYBIN, name), `#!/bin/bash\necho "SPY ${name}" >> "${SPYLOG}"\n`);
  execFileSync("chmod", ["+x", join(SPYBIN, name)]);
}

function bashRanRm(command: string): boolean {
  if (existsSync(SPYLOG)) rmSync(SPYLOG);
  try {
    execFileSync("/bin/bash", ["-c", command], {
      env: { ...process.env, PATH: `${SPYBIN}:${process.env["PATH"] ?? ""}` },
      timeout: 5000,
      stdio: "pipe",
    });
  } catch {
    // Non-zero exits and syntax errors are expected; the spy log is the oracle.
  }
  return existsSync(SPYLOG) && readFileSync(SPYLOG, "utf-8").includes("SPY rm");
}

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

// ─────────────────────────────────────────────────────────────────────────────
// The property
// ─────────────────────────────────────────────────────────────────────────────

describe("differential fuzz: evaluator vs. real bash", () => {
  it(
    "whenever bash executes rm, deny: Bash(rm *) fires",
    { timeout: 300_000 },
    () => {
      const rng = mulberry32(SEED);
      const ev = createEvaluator({ allow: [], ask: [], deny: ["Bash(rm *)"] });
      const underDeny: string[] = [];
      let overDeny = 0;
      let ranRm = 0;

      for (let i = 0; i < COUNT; i++) {
        const command = genLine(rng);
        const executed = bashRanRm(command);
        const verdict = ev.check("Bash", { command }).verdict;
        if (executed) {
          ranRm += 1;
          if (verdict !== "deny") underDeny.push(`${verdict.toUpperCase()} :: ${command}`);
        } else if (verdict === "deny") {
          overDeny += 1;
        }
      }

      console.log(
        `[fuzz] seed=${SEED} cases=${COUNT} bash-ran-rm=${ranRm} ` +
          `under-deny=${underDeny.length} over-deny=${overDeny} (safe direction)`,
      );
      expect(
        underDeny,
        `bash executed rm but the evaluator did not deny (seed=${SEED}):\n${underDeny.join("\n")}`,
      ).toEqual([]);
    },
  );

  it("spy setup is sound: plain rm is seen, plain echo does not trip the rm wire", () => {
    expect(bashRanRm(`rm -rf ${NONEXISTENT}`)).toBe(true);
    expect(bashRanRm("echo hello")).toBe(false);
  });
});
