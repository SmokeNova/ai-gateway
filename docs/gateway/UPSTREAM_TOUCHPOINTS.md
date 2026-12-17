# Upstream touchpoints

Every upstream file this fork edits, why, and what to check when merging an upstream release.
Each edit in code is marked with a `// GATEWAY:` comment. Search for it to find them all:

```sh
git grep -n "GATEWAY:" -- server client
```

Our own code lives in `server/src/gateway/` and `server/src/__tests__/gateway/`; it never conflicts with upstream.

| File | Edit | Why | Added in |
|---|---|---|---|
| `server/src/index.ts` | 4 imports; `loadGatewayRuntime(config)` after `loadConfig()`; `initGatewayRuntime(getDb(), gateway)` after `applyDeclarativeConfigFromEnv()`; `createGatewayApp` instead of `createApp` when server mode is on; `startGatewaySchedulers` in `onReady` + stop callback in `closeDb`; admin listener pushed into `servers`; `graceMs: 50_000` in server mode | Server mode: gate + admin API in front of upstream's app, gateway migrations/policy sync/lane seeding at boot, alert + retention schedulers, second (admin) port, longer drain for streams. With `GATEWAY_SERVER_MODE` off every line is a no-op | M1, M3, M5 |
| `server/src/providers/google.ts` | Added `AUDIO_FORMAT_TO_MIME`, `audioBlockToInlineData`, and `input_audio` / `audio_url` handling inside `userContentToParts` | Forward OpenAI-style `input_audio` content blocks (wav/mp3/ogg/webm/etc. and data URIs) as Gemini `inlineData` for both chat and streaming requests | M4 |

**Not touched, on purpose:** `server/src/app.ts` and `server/src/routes/proxy.ts`. The gate wraps upstream's `createApp()` from the outside (`server/src/gateway/app.ts`), and upstream's JSON parsers skip a body the gate already parsed.

**When merging upstream:** if `index.ts` or `providers/google.ts` conflicts, keep upstream's structure and re-apply the `// GATEWAY:` sections. Then run `npm test -w server -- src/__tests__/gateway` and `npm test -w server -- src/__tests__/providers/google.test.ts` — the route-inventory test fails if upstream added a mount point that needs a decision.
