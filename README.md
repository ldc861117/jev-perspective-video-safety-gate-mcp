# Perspective API Migration & Multimodal Video Safety Gate MCP

Drop-in Apify Actor and stdio MCP server designed for teams migrating off **Google Perspective API** ahead of its permanent shutdown on **December 31, 2026**, while adding short-video safety pre-screening in the same pipeline.

> **Quick Start — Choose Your Execution Path**
> - **Hosted Cloud API & n8n/Webhook Endpoint (Apify PPE — Zero Setup)**: [**Run on Apify Store →**](https://apify.com/andy_lyu/jev-perspective-video-safety-gate-mcp?utm_source=github&utm_medium=readme&utm_campaign=p04) · `$0.002`/text item, `$0.015`/video (`<=300s`), charged only on `action_succeed === true` (free trial capped at `5` items/run).
> - **Free Local Stdio MCP (MIT)**: `node src/mcp_stdio.js` for single-machine IDE testing (Claude Desktop, Cursor, Cline) — bring your own Node 20+ runtime and optional LLM key.

| Dimension | Free Local Stdio (`MIT`) | Hosted Apify Cloud PPE (`apify.com`) |
| --- | --- | --- |
| **Setup & Runtime** | Local Node 20+ process (`node src/mcp_stdio.js`) | Zero-install 24/7 cloud HTTPS endpoint & dataset export |
| **Best For** | Local IDE / CLI prototyping | Production n8n/Make webhooks, cloud agents & batch runs |
| **Volume & Billing** | Unlimited local runs (BYO LLM quota) | `5` free items/run trial; pay-per-success (`$0.002`/text, `$0.015`/video) |
| **n8n Integration** | Local stdio only (no public webhook) | Direct Apify Actor node (`integrations/n8n_perspective_shutdown_migration_template.json`) |

## Why Migrate Here

- **Perspective API drop-in output**: Returns standard `attributeScores.<ATTR>.summaryScore` (`PROBABILITY`) and `spanScores` payloads so existing comment-moderation workflows require minimal mapping changes.
- **Multimodal video pre-screening**: Screens video metadata, captions/transcripts, and optional visual references with a strict **300-second duration breaker** to prevent runaway token costs and latency spikes.
- **Hybrid confidence-gated flow**:
  1. Deterministic local pre-filter catches obvious spam/phishing URLs, contact-bait, threats, self-harm markers, slurs, excessive caps, and repetition at zero LLM cost. High-confidence hits (`>= 0.90`) short-circuit directly (`mode: "deterministic_fast_block"`, `llmQuotaSaved: true`).
  2. Optional Stage 1 supports **both** OpenAI-compatible proxy gateways (`LLM_BASE_URL` + `LLM_API_KEY`, defaulting to `gemini-3.5-flash-lite`) and native Google AI Studio (`GEMINI_API_KEY`, defaulting to `gemini-decision-1`) within a `<= 16,000` token guard. Note: OpenAI-compatible chat gateways evaluate video transcripts/captions/metadata; native Google AI Studio `GEMINI_API_KEY` unlocks binary video+audio tokens.
  3. Any borderline score with `confidence < 0.85` (configurable) sets `triggerStage2: true` for optional `gemini-3.5-flash-lite` explanation.
  4. Non-paying trial runs cap upstream LLM calls at `FREE_TIER_MAX_LLM_CALLS = 2` to protect proxy quotas.
- **Honest offline fallback**: If no LLM key is set or `dryRun: true`, the Actor runs purely locally (`mode: "deterministic_local"`, `llmVerified: false`).

## Decision Fallback, Partial-Video & Data Egress Behavior

| Scenario | Resulting `mode` | How Final `verdict` Is Reached | Data Leaving Host |
| --- | --- | --- | --- |
| **No LLM key / `dryRun: true` / free-tier LLM cap (`2` calls)** | `deterministic_local` (or `deterministic_fast_block`) | Evaluates `runDeterministicPreFilter` (`src/parser.js`) only (`llmVerified: false`). Hard-block rules or scores `>= 0.90` return `BLOCK`; low-confidence rules (`< 0.85`) return `REVIEW` (`triggerStage2: true`); **no rule match returns `ALLOW`** (rule-only fallback, not fail-closed). | **None** (runs locally in-process). |
| **Upstream provider unavailable / HTTP error / 15s timeout** | `deterministic_local` (with `upstreamWarning`) | `moderateItem` (`src/api.js`) catches the error, leaves `decision1Scores = null` and `llmVerified: false`, and computes `ALLOW` / `REVIEW` / `BLOCK` from deterministic rules alone. | Stage-1 request payload attempted to configured endpoint; no Stage-2 call is made. |
| **Video `> 300s` (or invalid `durationSeconds`)** | `duration_breaker` | `checkVideoDurationBreaker` rejects immediately with `verdict: "REJECTED_DURATION_EXCEEDED"`, `action_succeed: false`, `requiresChunking: true` (if `> 300s`). Omitted/`null` `durationSeconds` is allowed. | **None** (rejected before LLM stage). |
| **Partial video / text `> 16,000` tokens** | `hybrid_*` or `deterministic_local` | `buildDecision1ModerationPayload` truncates combined `text`/`title`/`transcript`/`caption` to `<= 16,000` tokens (`tokenGuard.contentTruncated: true`). `evaluateHybridDecision` scores the analyzed slice (`ALLOW`/`REVIEW`/`BLOCK`) and does not block solely for truncation. | Truncated `<= 16,000`-token text + `videoUrl` metadata string (if LLM enabled). |
| **`openai_compat` (`LLM_BASE_URL` + `LLM_API_KEY`)** | `hybrid_openai_compat` | Combines deterministic pre-filter + Stage-1 `/chat/completions` scores; sets `triggerStage2: true` if any confidence `< 0.85`. | Stage-1: `itemType`, `itemId`, taxonomy, `videoUrl`, `durationSeconds`, truncated text. Stage-2 (if `includeStage2` & `triggerStage2`): `verdict`, `reasonCodes`, first 1,200 chars of text/transcript/caption. |
| **`gemini_native` (`GEMINI_API_KEY` only)** | `hybrid_gemini_decision1` | Same Stage-1/Stage-2 decision merge as `openai_compat` against `generativelanguage.googleapis.com`. | Same JSON/text payloads as `openai_compat` (`src/api.js` sends text/metadata fields, not binary video/audio bytes). |

## Transparent Pay-Per-Event Pricing

| Event Name | Unit Price | What You Pay For |
| --- | --- | --- |
| `perspective-text-gate` | `$0.002` / text item (`$2.00` / 1,000) | Charged only when `action_succeed === true`. |
| `multimodal-video-gate` | `$0.015` / video (`$15.00` / 1,000) | Charged only for successfully gated videos `<= 300s`. Over-limit videos are rejected without charge. |

Non-paying Apify accounts (`APIFY_USER_IS_PAYING` not set to `'true'`/`'1'`) are capped at **`FREE_TIER_MAX_ITEMS = 5`** per run, with `truncatedForFreeTier` and `freeTierLimit: 5` surfaced in run output.

## Supported Taxonomy Attributes

`TOXICITY`, `SEVERE_TOXICITY`, `IDENTITY_ATTACK`, `INSULT`, `PROFANITY`, `THREAT`, `SEXUALLY_EXPLICIT`, `SELF_HARM`, `SPAM`.

## Environment Variables

- `LLM_BASE_URL` *(optional)*: Base URL for an OpenAI-compatible model gateway (e.g., `https://proxy.example.com/v1`). When set with `LLM_API_KEY`, enables `openai_compat` mode defaulting to `gemini-3.5-flash-lite`.
- `LLM_API_KEY` / `OPENAI_API_KEY` *(optional)*: Bearer key for `LLM_BASE_URL` (store as a secret env var in Apify, never in inputs or code).
- `LLM_STAGE1_MODEL` / `LLM_STAGE2_MODEL` *(optional)*: Override Stage-1 / Stage-2 model IDs.
- `GEMINI_API_KEY` *(optional)*: Native Google AI Studio key for `gemini-decision-1` (including binary video+audio tokens) and `gemini-3.5-flash-lite`.
- `APIFY_USER_IS_PAYING`: Managed by Apify runtime; non-paying runs enforce the 5-item cap and 2-LLM-call quota cap.

## n8n Migration Template

Import [integrations/n8n_perspective_shutdown_migration_template.json](./integrations/n8n_perspective_shutdown_migration_template.json) to route incoming moderation webhooks directly into the paid `jev-perspective-video-safety-gate-mcp` Apify Actor and branch on `BLOCK`, `REVIEW` (`triggerStage2`), or `ALLOW`.

## MCP Stdio Server

Run locally over stdio (JSON-RPC 2.0, zero stdout logging):

```bash
node src/mcp_stdio.js
```

Exposed tools:
- `moderate_text_perspective_compat`: Moderates a text string or batch with Perspective-compatible `attributeScores`.
- `gate_video_safety_batch`: Screens video batches (`<= 300s` per item) with automatic duration breaker and Stage-2 escalation flags.

## Local Verification

```bash
node --test tests/parser.test.js
```

## Disclaimer: No Ad-Ban or Platform Approval Guarantee

This tool provides automated risk pre-screening and heuristic/LLM-assisted safety scores for developer workflows. It **does not guarantee** approval by any ad network, app store, marketplace, or social platform, **does not guarantee** protection against ad-account bans or content takedowns, and is **not legal advice**. Final moderation and compliance decisions remain the responsibility of your team and qualified reviewers, especially for borderline (`triggerStage2: true`) or high-severity cases.

---

## Try Online & Inspect on Glama

You can view this server on the [Glama MCP Server Directory](https://glama.ai/mcp/servers/ldc861117/jev-perspective-video-safety-gate-mcp) to:

- Browse all exposed MCP tools, input schemas, and quality scores
- Test the server online before installing using [Glama MCP Inspector](https://glama.ai/mcp/inspector)

[![Perspective API Migration & Multimodal Video Safety Gate MCP MCP server](https://glama.ai/mcp/servers/ldc861117/jev-perspective-video-safety-gate-mcp/badges/card.svg)](https://glama.ai/mcp/servers/ldc861117/jev-perspective-video-safety-gate-mcp)
