import {
    DEFAULT_CONFIDENCE_THRESHOLD,
    PERSPECTIVE_ATTRIBUTE_KEYS,
    PERSPECTIVE_TAXONOMY,
    PPE_EVENTS,
    buildDecision1ModerationPayload,
    checkVideoDurationBreaker,
    evaluateHybridDecision,
    formatPerspectiveCompatResponse,
    runDeterministicPreFilter,
} from './parser.js';

export const DEFAULT_TIMEOUT_MS = 15000;
export const STAGE1_MODEL = 'gemini-decision-1';
export const STAGE2_MODEL = 'gemini-3.5-flash-lite';
export const FREE_TIER_MAX_LLM_CALLS = 2;
export const FAST_BLOCK_SCORE_THRESHOLD = 0.9;
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

/**
 * Resolve LLM backend config supporting both OpenAI-compatible proxy gateways
 * (LLM_BASE_URL + LLM_API_KEY) and native Google AI Studio (GEMINI_API_KEY).
 */
export function resolveLlmBackendConfig({
    apiKey = undefined,
    baseUrl = undefined,
    stage1Model = undefined,
    stage2Model = undefined,
} = {}) {
    const effectiveKey = String(
        apiKey ?? process.env.LLM_API_KEY ?? process.env.OPENAI_API_KEY ?? process.env.GEMINI_API_KEY ?? '',
    ).trim();
    const effectiveBaseUrl = String(
        baseUrl ?? process.env.LLM_BASE_URL ?? process.env.OPENAI_BASE_URL ?? '',
    ).trim().replace(/\/+$/, '');

    if (!effectiveKey) {
        return {
            enabled: false,
            protocol: 'none',
            baseUrl: '',
            apiKey: '',
            stage1Model: STAGE1_MODEL,
            stage2Model: STAGE2_MODEL,
        };
    }

    if (effectiveBaseUrl) {
        return {
            enabled: true,
            protocol: 'openai_compat',
            baseUrl: effectiveBaseUrl,
            apiKey: effectiveKey,
            stage1Model: String(stage1Model || process.env.LLM_STAGE1_MODEL || STAGE2_MODEL).trim(),
            stage2Model: String(stage2Model || process.env.LLM_STAGE2_MODEL || STAGE2_MODEL).trim(),
        };
    }

    return {
        enabled: true,
        protocol: 'gemini_native',
        baseUrl: GEMINI_API_BASE,
        apiKey: effectiveKey,
        stage1Model: String(stage1Model || process.env.LLM_STAGE1_MODEL || STAGE1_MODEL).trim(),
        stage2Model: String(stage2Model || process.env.LLM_STAGE2_MODEL || STAGE2_MODEL).trim(),
    };
}

/**
 * Parse a JSON object loosely from plain text or markdown fenced output.
 */
export function parseJsonObjectLoose(rawText) {
    if (typeof rawText !== 'string' || !rawText.trim()) return null;
    const stripped = rawText.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
    try {
        const parsed = JSON.parse(stripped);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
        const start = stripped.indexOf('{');
        const end = stripped.lastIndexOf('}');
        if (start === -1 || end <= start) return null;
        try {
            const parsed = JSON.parse(stripped.slice(start, end + 1));
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
        } catch {
            return null;
        }
    }
}

function buildActiveTaxonomy(requestedAttributes) {
    const keys = Array.isArray(requestedAttributes) && requestedAttributes.length > 0
        ? requestedAttributes.filter((k) => PERSPECTIVE_TAXONOMY[k])
        : PERSPECTIVE_ATTRIBUTE_KEYS;
    const subset = {};
    for (const key of keys) subset[key] = PERSPECTIVE_TAXONOMY[key];
    return subset;
}

function extractGeminiText(json) {
    const parts = json?.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts)) return '';
    return parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).filter(Boolean).join('\n').trim();
}

function parseJsonFromGeminiResponse(json) {
    return parseJsonObjectLoose(extractGeminiText(json));
}

function extractOpenAiContent(json) {
    const content = json?.choices?.[0]?.message?.content;
    if (typeof content === 'string') return content.trim();
    if (Array.isArray(content)) {
        return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n').trim();
    }
    return '';
}

/**
 * Call Stage-1 moderation over OpenAI-compatible proxy or native Gemini API.
 */
export async function callDecision1Moderation({
    item,
    apiKey,
    baseUrl,
    requestedAttributes = PERSPECTIVE_ATTRIBUTE_KEYS,
    model,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = fetch,
} = {}) {
    const backend = resolveLlmBackendConfig({ apiKey, baseUrl, stage1Model: model });
    const payload = buildDecision1ModerationPayload({
        item,
        taxonomy: buildActiveTaxonomy(requestedAttributes),
    });
    const prompt = `Return strict JSON mapping each attribute id to {"score": 0..1, "confidence": 0..1, "answer": "YES"|"NO"}.\n${JSON.stringify(payload)}`;

    let response;
    if (backend.protocol === 'openai_compat') {
        response = await fetchImpl(`${backend.baseUrl}/chat/completions`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${backend.apiKey}`,
            },
            body: JSON.stringify({
                model: backend.stage1Model,
                temperature: 0,
                messages: [{ role: 'user', content: prompt }],
            }),
            signal: AbortSignal.timeout(timeoutMs),
        });
    } else {
        const url = `${GEMINI_API_BASE}/${encodeURIComponent(backend.stage1Model)}:generateContent`;
        response = await fetchImpl(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': backend.apiKey,
            },
            body: JSON.stringify({
                contents: [{ role: 'user', parts: [{ text: prompt }] }],
                generationConfig: { temperature: 0, responseMimeType: 'application/json' },
            }),
            signal: AbortSignal.timeout(timeoutMs),
        });
    }

    if (!response.ok) {
        throw new Error(`Stage-1 moderation HTTP ${response.status}`);
    }
    const json = await response.json();
    const parsed = backend.protocol === 'openai_compat'
        ? parseJsonObjectLoose(extractOpenAiContent(json))
        : parseJsonFromGeminiResponse(json);
    return { scores: parsed, tokenGuard: payload.tokenGuard, model: backend.stage1Model, protocol: backend.protocol };
}

/**
 * Call optional Stage-2 explanation for borderline items (confidence < threshold)
 * over OpenAI-compatible proxy or native Gemini API.
 */
export async function callStage2Explanation({
    item,
    stage1Decision,
    apiKey,
    baseUrl,
    model,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = fetch,
} = {}) {
    const backend = resolveLlmBackendConfig({ apiKey, baseUrl, stage2Model: model });
    const prompt = [
        'Provide a concise 1-2 sentence safety review note explaining why this item needs human or policy review.',
        `Verdict: ${stage1Decision?.verdict}`,
        `ReasonCodes: ${(stage1Decision?.reasonCodes || []).join(', ') || 'none'}`,
        `Text: ${String(item?.text || item?.transcript || item?.caption || '').slice(0, 1200)}`,
    ].join('\n');

    let response;
    if (backend.protocol === 'openai_compat') {
        response = await fetchImpl(`${backend.baseUrl}/chat/completions`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${backend.apiKey}`,
            },
            body: JSON.stringify({
                model: backend.stage2Model,
                temperature: 0.1,
                max_tokens: 160,
                messages: [{ role: 'user', content: prompt }],
            }),
            signal: AbortSignal.timeout(timeoutMs),
        });
    } else {
        const url = `${GEMINI_API_BASE}/${encodeURIComponent(backend.stage2Model)}:generateContent`;
        response = await fetchImpl(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': backend.apiKey,
            },
            body: JSON.stringify({
                contents: [{ role: 'user', parts: [{ text: prompt }] }],
                generationConfig: { temperature: 0.1, maxOutputTokens: 160 },
            }),
            signal: AbortSignal.timeout(timeoutMs),
        });
    }

    if (!response.ok) {
        throw new Error(`Stage-2 explanation HTTP ${response.status}`);
    }
    const json = await response.json();
    const note = backend.protocol === 'openai_compat'
        ? (extractOpenAiContent(json) || null)
        : (extractGeminiText(json) || null);
    return { explanation: note, model: backend.stage2Model, protocol: backend.protocol };
}

/**
 * Evaluate a single text or video item through duration breaker, deterministic pre-filter,
 * fast-block quota shield, and optional Stage-1/Stage-2 LLM endpoints.
 */
export async function moderateItem({
    item,
    apiKey = undefined,
    baseUrl = undefined,
    stage1Model = undefined,
    stage2Model = undefined,
    allowLlm = true,
    dryRun = false,
    confidenceThreshold = DEFAULT_CONFIDENCE_THRESHOLD,
    requestedAttributes = PERSPECTIVE_ATTRIBUTE_KEYS,
    includeStage2 = false,
    perspectiveCompat = true,
    fetchImpl = fetch,
} = {}) {
    const itemType = item?.type === 'video' ? 'video' : 'text';
    const baseMeta = {
        id: String(item?.id ?? `${itemType}-1`),
        itemType,
        languages: Array.isArray(item?.languages) && item.languages.length > 0 ? item.languages : ['en'],
        durationSeconds: item?.durationSeconds ?? null,
    };

    if (itemType === 'video') {
        const breaker = checkVideoDurationBreaker(item?.durationSeconds);
        if (!breaker.allowed) {
            const rejected = {
                ...baseMeta,
                action_succeed: false,
                verdict: 'REJECTED_DURATION_EXCEEDED',
                triggerStage2: false,
                reasonCodes: [breaker.reasonCode],
                scores: {},
                billingEvent: PPE_EVENTS.VIDEO,
                confidence: 1,
                requiresChunking: breaker.requiresChunking,
                mode: 'duration_breaker',
                llmVerified: false,
                stage2Explanation: null,
                textLength: 0,
            };
            return perspectiveCompat ? { ...rejected, ...formatPerspectiveCompatResponse(rejected) } : rejected;
        }
    }

    const deterministic = runDeterministicPreFilter(item, requestedAttributes);
    const detScores = Object.values(deterministic.scores || {}).map((v) => Number(v) || 0);
    const maxDetScore = detScores.length > 0 ? Math.max(...detScores) : 0;
    const backend = resolveLlmBackendConfig({ apiKey, baseUrl, stage1Model, stage2Model });
    let decision1Scores = null;
    let mode = 'deterministic_local';
    let llmVerified = false;
    let llmModel = null;
    let llmQuotaSaved = false;
    let llmQuotaCappedForFreeTier = false;
    let stage2Explanation = null;
    let upstreamWarning = null;

    if (deterministic.hardBlock || maxDetScore >= FAST_BLOCK_SCORE_THRESHOLD) {
        mode = 'deterministic_fast_block';
        llmQuotaSaved = true;
    } else if (backend.enabled && !dryRun && !allowLlm) {
        llmQuotaCappedForFreeTier = true;
    } else if (backend.enabled && !dryRun && allowLlm) {
        try {
            const stage1 = await callDecision1Moderation({
                item,
                apiKey: backend.apiKey,
                baseUrl: backend.baseUrl,
                model: backend.stage1Model,
                requestedAttributes,
                fetchImpl,
            });
            if (stage1?.scores) {
                decision1Scores = stage1.scores;
                mode = backend.protocol === 'openai_compat' ? 'hybrid_openai_compat' : 'hybrid_gemini_decision1';
                llmVerified = true;
                llmModel = stage1.model;
            }
        } catch (err) {
            upstreamWarning = err.message;
        }
    }

    const decision = evaluateHybridDecision({
        deterministicResult: deterministic,
        decision1Scores,
        confidenceThreshold,
        itemType,
        durationSeconds: item?.durationSeconds ?? null,
    });

    if (backend.enabled && !dryRun && allowLlm && includeStage2 && decision.triggerStage2 && llmVerified) {
        try {
            const stage2 = await callStage2Explanation({
                item,
                stage1Decision: decision,
                apiKey: backend.apiKey,
                baseUrl: backend.baseUrl,
                model: backend.stage2Model,
                fetchImpl,
            });
            stage2Explanation = stage2.explanation;
        } catch (err) {
            upstreamWarning = upstreamWarning ? `${upstreamWarning}; ${err.message}` : err.message;
        }
    }

    const row = {
        ...baseMeta,
        ...decision,
        mode,
        llmVerified,
        ...(llmModel ? { llmModel } : {}),
        ...(llmQuotaSaved ? { llmQuotaSaved: true } : {}),
        ...(llmQuotaCappedForFreeTier ? { llmQuotaCappedForFreeTier: true } : {}),
        stage2Explanation,
        textLength: deterministic.textLength,
        ...(upstreamWarning ? { upstreamWarning } : {}),
    };
    return perspectiveCompat ? { ...row, ...formatPerspectiveCompatResponse(row) } : row;
}
