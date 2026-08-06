# Evals (SPEC §7.3 skill-trigger, §7.5 routing)

Two advisory eval suites, both opt-in and both cheap when live.

- `skill-trigger.eval.test.ts` — 2 prompts per real skill, headless `-m flash`,
  asserting the exact `Skill` the model invoked (from the session transcript).
- `routing.eval.test.ts` — ~6 task descriptions through the default
  coordinator, recording which pool model each was delegated to. A drift
  report, not pass/fail. The default coordinator (`fable`) is a subscription
  model the local `claude` CLI must be logged into; on hosts with only an
  OpenRouter key the harness probes it and falls back to the `flash`
  coordinator (`BRAID_EVAL_COORDINATOR` overrides the choice).

Run the live half when a key exists:

    BRAID_LIVE_EVALS=1 npm run test:eval

Without the flag, `test/evals` runs the hermetic self-test only — a scripted
model over fixture skills — and both live describes are skipped, so plain
`npm test` stays green and spends nothing. Live skill evals cost a few cents
on flash; routing runs a subscription coordinator plus metered children
(`fable`/`kimi`/`flash`), capped per session. See BASELINE.md for the last
recorded run.