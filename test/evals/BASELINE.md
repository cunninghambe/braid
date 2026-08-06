# Evals baseline

Date: 2026-08-06
Status: **not run — no API key on this host.** The suite is fully built and its
hermetic half self-tests green in `npm test`; the live half (`BRAID_LIVE_EVALS=1`)
starts as soon as `OPENROUTER_API_KEY` exists (set `~/.claude` skills are
mirrored into a throwaway world, so nothing real is written).

- models: n/a (skill evals target `flash`; routing uses the default coordinator path)
- skill-trigger rate: n/a
- routing decisions: n/a

See README.md for what runs, when, and what it costs.