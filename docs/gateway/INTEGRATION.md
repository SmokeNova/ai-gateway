# Gateway Integration Guide

This guide covers calling the deployed AI Gateway from backend services (Node/TypeScript, Next.js Route Handlers/Server Actions, workers, etc.).

## 1. Base URL, Auth & Security Rules

- **Base URL:** `https://gw.<your-domain>/v1`
- **Auth header:** `Authorization: Bearer sk-cp-...` (`x-api-key` is also supported, `Bearer` is recommended).
- **Server-side only:** Keep `sk-cp-...` keys strictly in server environment variables (`GATEWAY_API_KEY`). **Never** put keys in `NEXT_PUBLIC_*`, mobile app bundles, or browser client requests.
- **Allowlisted public endpoints only:**
  - `GET /livez` — unauthenticated health ping (`{"status":"ok"}`)
  - `GET /v1/models` — lists the `lane:*` IDs allowed for the calling key
  - `POST /v1/chat/completions` — text, vision (`image_url`), native audio (`input_audio`), tools, structured JSON, SSE streaming
  - `POST /v1/audio/transcriptions` — multipart Whisper/STT transcription
  - `POST /v1/embeddings` — embeddings on allowed embedding lanes

All other paths (including dashboard UI, admin APIs, internal proxy headers) return `404` on the public endpoint.

---

## 2. Capability Lanes

Apps always send a logical `model: "lane:*"` ID instead of provider or upstream model names. Model selection, priority, and failover are controlled centrally on the gateway without changing app code.

| Lane pattern | Endpoint | Intended use |
|---|---|---|
| `lane:fast` | `/v1/chat/completions` | Low-latency summarization, classification, quick completions |
| `lane:smart` | `/v1/chat/completions` | Complex reasoning, tool calling, structured outputs, vision (`image_url`) |
| `lane:audio` | `/v1/chat/completions` | Direct audio understanding (`input_audio`, Gemini / audio-capable chain) |
| `lane:stt` | `/v1/audio/transcriptions` | Multipart audio file transcription (`verbose_json` / `json`) |
| `lane:embed-*` | `/v1/embeddings` | Dense vector embeddings within a single embedding family |

Responses rewrite `model` back to the requested `lane:*` ID and strip internal provider routing metadata.

---

## 3. Error Contract & Retry Rules

All errors use the OpenAI-style JSON shape `{ "error": { "message", "type", "code" } }`:

| HTTP Status | `error.code` | Meaning | Client action |
|---|---|---|---|
| `401` | `invalid_api_key` | Missing or invalid app key | Fix server configuration |
| `403` | `app_not_configured`, `app_ambiguous`, `endpoint_not_allowed`, `lane_not_allowed` | Key policy omits requested endpoint or `lane:*` | Check app policy / `GET /v1/models` |
| `413` | `body_too_large` | Payload over endpoint size limit (chat 2 MB, embeddings 1 MB, STT 25 MB) | Shrink/split payload |
| `415` | `unsupported_encoding` | Compressed request body sent (`Content-Encoding` != `identity`) | Send uncompressed JSON/multipart |
| `422` | `no_capable_model` | Requested lane has no enabled model supporting `image` and/or `audio` input | Switch to an appropriate lane (e.g. `lane:audio`) or fall back cleanly |
| `429` | `app_concurrency_limit`, `app_rpm_limit`, `app_rpd_limit`, `app_tpd_limit` | App policy quota hit; check `Retry-After` header | Wait `Retry-After` seconds before retrying |
| `502` / `503` | — | Transient proxy/deploy restart window | Retry with exponential backoff + jitter |
| `500+` / `stream_error` | — | All upstream providers in the lane exhausted | Fall back to another lane/pipeline or surface graceful error |

### Client Timeout & Deadline Rules

- **Chat completions (`lane:fast`, `lane:smart`, `lane:audio`):** Upstream maintains a 55 s fallback time budget across provider attempts. Give HTTP clients a deadline of **`>= 60_000 ms`** (`65_000 ms` recommended) so failover completes instead of aborting early.
- **Aborts:** Closing the HTTP request from your app cancels in-flight upstream chat calls and stops further fallback attempts.
- **Streaming:** SSE streams start immediately (`flush_interval -1`); handle in-stream `{ "error": { "type": "stream_error" } }` frames gracefully.
- **STT & Embeddings:** Set explicit client timeouts (`60_000 ms` for STT, `30_000 ms` for embeddings).

---

## 4. SDK Snippets

### OpenAI Node SDK

```ts
import OpenAI from 'openai';

const gw = new OpenAI({
  baseURL: `${process.env.GATEWAY_URL}/v1`,
  apiKey: process.env.GATEWAY_API_KEY,
  timeout: 65_000,
  maxRetries: 1,
});

// 1. Chat completion
const chat = await gw.chat.completions.create({
  model: 'lane:smart',
  messages: [{ role: 'user', content: 'Summarize these notes in 3 bullets.' }],
});

// 2. Chat with input_audio
const audioChat = await gw.chat.completions.create({
  model: 'lane:audio',
  messages: [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Extract action items from this voice note.' },
        { type: 'input_audio', input_audio: { data: audioBase64, format: 'wav' } },
      ],
    },
  ],
});

// 3. Embeddings
const emb = await gw.embeddings.create({
  model: 'lane:embed-bge-m3',
  input: 'semantic search query',
});
```

### Vercel AI SDK (`@ai-sdk/openai`)

```ts
import { createOpenAI } from '@ai-sdk/openai';
import { generateText } from 'ai';

const gateway = createOpenAI({
  baseURL: `${process.env.GATEWAY_URL}/v1`,
  apiKey: process.env.GATEWAY_API_KEY,
});

const { text } = await generateText({
  model: gateway.chat('lane:fast'),
  prompt: 'Classify sentiment as positive, neutral, or negative.',
  abortSignal: AbortSignal.timeout(65_000),
});
```

---

## 5. Generic Client-Side Lane Composition Pattern

When a workflow relies on an advanced capability (for instance **audio input -> structured JSON output**), compose lanes in your own service rather than hardcoding upstream models:

1. Attempt the single-hop multimodal lane (`lane:audio`) with a bounded deadline (e.g. `45_000 ms`).
2. If it returns `422 no_capable_model`, `429`, or `5xx` (or missing structured data):
   - Call `lane:stt` (`/v1/audio/transcriptions`, `response_format: "verbose_json"` if segment timestamps are required; treat missing `segments` as degraded if timestamps are mandatory).
   - Pass the transcript into `lane:smart` with `response_format: { type: "json_schema", ... }`.
3. Keep the combined sum of step deadlines inside your app route's overall request timeout.
