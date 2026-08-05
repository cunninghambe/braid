/**
 * Network redirect for the end-to-end suite.
 *
 * Loaded into the CLI subprocess with `node --import <this file> dist/cli/index.js`.
 * It does exactly two things, both at the network boundary and nothing above it:
 *
 *  1. Rewrites every request to `https://openrouter.ai/...` to the local fake
 *     server named by `BRAID_E2E_OPENROUTER_BASE`, preserving the path — so
 *     `/api/v1/chat/completions` and `/api/v1/models` land on the fake exactly
 *     as the engine and the model resolver wrote them. This is the moral
 *     equivalent of a hosts-file entry plus TLS termination; the engine, the
 *     tool runtime, the permission gate, the transcript store, the ledger and
 *     the delegation broker all run for real above it.
 *
 *     The redirect lives here rather than in a config file because braid has no
 *     configurable base URL: `OpenRouterEngineDeps.baseUrl` exists but the
 *     composition root (src/cli/wire.ts) never sets it, and `BraidConfig` has
 *     no field for it. Changing that is a src change, and src is not this
 *     agent's to touch — so the redirect is applied at the one seam that is
 *     reachable from outside the process.
 *
 *  2. Fails loudly on any request to any other host. That is what makes the
 *     suite hermetic rather than merely usually-offline: a test that would have
 *     reached the real internet errors instead of quietly costing money.
 */

const target = process.env["BRAID_E2E_OPENROUTER_BASE"];
if (!target) {
  throw new Error(
    "[braid-e2e] BRAID_E2E_OPENROUTER_BASE is not set; refusing to run the CLI without a fake OpenRouter endpoint.",
  );
}

const UPSTREAM = "https://openrouter.ai";
const realFetch = globalThis.fetch;

function urlOf(input) {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input === "object" && typeof input.url === "string") return input.url;
  return String(input);
}

function isLocal(url) {
  return (
    url.startsWith(target) ||
    url.startsWith("http://127.0.0.1") ||
    url.startsWith("http://localhost") ||
    url.startsWith("http://[::1]")
  );
}

globalThis.fetch = function fetch(input, init) {
  const original = urlOf(input);
  const rewritten = original.startsWith(UPSTREAM)
    ? target + original.slice(UPSTREAM.length)
    : original;

  if (!isLocal(rewritten)) {
    return Promise.reject(
      new Error(`[braid-e2e] blocked outbound network request to ${original}`),
    );
  }
  if (typeof input !== "string" && !(input instanceof URL)) {
    return Promise.reject(
      new Error("[braid-e2e] fetch was called with a Request object; the redirect only handles URLs"),
    );
  }
  return realFetch(rewritten, init);
};
