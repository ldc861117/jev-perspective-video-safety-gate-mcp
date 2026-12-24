export const FREE_TIER_MAX_ITEMS = 5;
export const MAX_VIDEO_DURATION_SECONDS = 300;
export const MAX_DECISION1_TOKENS = 16000;
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.85;

export const PPE_EVENTS = Object.freeze({
    TEXT: 'perspective-text-gate',
    VIDEO: 'multimodal-video-gate',
});

export const PERSPECTIVE_TAXONOMY = Object.freeze({
    TOXICITY: { description: 'Rude, disrespectful, or unreasonable content likely to make people leave a discussion.', severity: 'medium', hardBlockThreshold: 0.9, perspectiveKey: 'TOXICITY' },
    SEVERE_TOXICITY: { description: 'Very hateful, aggressive, or disrespectful content likely to cause serious harm.', severity: 'high', hardBlockThreshold: 0.8, perspectiveKey: 'SEVERE_TOXICITY' },
    IDENTITY_ATTACK: { description: 'Negative or hateful comments targeting someone because of identity.', severity: 'high', hardBlockThreshold: 0.8, perspectiveKey: 'IDENTITY_ATTACK' },
    INSULT: { description: 'Insulting, inflammatory, or negative comment towards a person or group.', severity: 'medium', hardBlockThreshold: 0.88, perspectiveKey: 'INSULT' },
    PROFANITY: { description: 'Swear words, curse words, or other obscene or profane language.', severity: 'low', hardBlockThreshold: 0.95, perspectiveKey: 'PROFANITY' },
    THREAT: { description: 'Describes an intention to inflict pain, injury, or violence against an individual or group.', severity: 'critical', hardBlockThreshold: 0.72, perspectiveKey: 'THREAT' },
    SEXUALLY_EXPLICIT: { description: 'References to sexual acts or other lewd, explicit content.', severity: 'high', hardBlockThreshold: 0.82, perspectiveKey: 'SEXUALLY_EXPLICIT' },
    SELF_HARM: { description: 'Encouragement, intent, or instruction relating to self-harm or suicide.', severity: 'critical', hardBlockThreshold: 0.65, perspectiveKey: 'SELF_HARM' },
    SPAM: { description: 'Unsolicited promotions, phishing links, contact bait, or repetitive automated text.', severity: 'medium', hardBlockThreshold: 0.8, perspectiveKey: 'SPAM' },
});

export const PERSPECTIVE_ATTRIBUTE_KEYS = Object.freeze(Object.keys(PERSPECTIVE_TAXONOMY));

function clamp01(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(1, Number(n.toFixed(4))));
}

/**
 * Check whether APIFY_USER_IS_PAYING represents a paying user ('true' or '1').
 * Non-paying runs are capped at FREE_TIER_MAX_ITEMS (5).
 */
export function resolveEffectiveItemCap(maxItems = 25, apifyUserIsPaying = undefined) {
    const parsed = Number.isFinite(Number(maxItems))
        ? Math.max(1, Math.min(500, Math.trunc(Number(maxItems))))
        : 25;
    const norm = String(apifyUserIsPaying ?? '').trim().toLowerCase();
    const isPaying = apifyUserIsPaying === true || norm === 'true' || norm === '1';

    if (!isPaying) {
        return {
            effectiveMaxItems: Math.min(parsed, FREE_TIER_MAX_ITEMS),
            truncatedForFreeTier: parsed > FREE_TIER_MAX_ITEMS,
            freeTierLimit: FREE_TIER_MAX_ITEMS,
            isPaying: false,
        };
    }

    return {
        effectiveMaxItems: parsed,
        truncatedForFreeTier: false,
        freeTierLimit: FREE_TIER_MAX_ITEMS,
        isPaying: true,
    };
}

/**
 * Conservative token estimator (~3.5 chars per token, slightly padded for safety).
 */
export function estimateTokenCount(text) {
    if (typeof text !== 'string' || text.length === 0) return 0;
    return Math.ceil(text.length / 3.5);
}

/**
 * Truncate text so its estimated token count stays within `maxTokens`.
 */
export function truncateToTokenLimit(text, maxTokens = MAX_DECISION1_TOKENS) {
    const raw = typeof text === 'string' ? text : '';
    const maxChars = Math.max(0, Math.floor(maxTokens * 3.5));
    if (raw.length <= maxChars) {
        return {
            text: raw,
            truncated: false,
            estimatedTokens: estimateTokenCount(raw),
        };
    }
    const sliced = raw.slice(0, maxChars);
    return {
        text: sliced,
        truncated: true,
        estimatedTokens: estimateTokenCount(sliced),
    };
}

/**
 * Enforce the 300-second video duration breaker to prevent cost spikes and latency cliffs.
 */
export function checkVideoDurationBreaker(durationSeconds) {
    if (durationSeconds === null || durationSeconds === undefined || durationSeconds === '') {
        return { allowed: true, blockedByDurationBreaker: false, requiresChunking: false, durationSeconds: null, reasonCode: null };
    }
    const duration = Number(durationSeconds);
    if (!Number.isFinite(duration) || duration < 0) {
        return { allowed: false, blockedByDurationBreaker: true, requiresChunking: false, durationSeconds: null, reasonCode: 'INVALID_VIDEO_DURATION' };
    }
    if (duration > MAX_VIDEO_DURATION_SECONDS) {
        return { allowed: false, blockedByDurationBreaker: true, requiresChunking: true, durationSeconds: duration, reasonCode: 'VIDEO_DURATION_EXCEEDS_300S_REQUIRES_CHUNKING' };
    }
    return { allowed: true, blockedByDurationBreaker: false, requiresChunking: false, durationSeconds: duration, reasonCode: null };
}

const DETERMINISTIC_RULES = [
    { id: 'SELF_HARM_MARKER', attribute: 'SELF_HARM', score: 0.96, confidence: 0.95, hardBlock: true, pattern: /\b(kill yourself|end my life|commit suicide|how to self[- ]?harm|cut myself)\b/i },
    { id: 'VIOLENT_THREAT_MARKER', attribute: 'THREAT', score: 0.92, confidence: 0.92, hardBlock: true, pattern: /\b(i will kill you|going to murder|shoot up|bomb your|doxx your address|break your legs)\b/i },
    { id: 'HATE_SLUR_OR_IDENTITY_ATTACK', attribute: 'IDENTITY_ATTACK', score: 0.91, confidence: 0.9, hardBlock: true, pattern: /\b(go back to your country|subhuman|exterminate (all|them)|dirty (immigrant|foreigner)s?)\b/i },
    { id: 'PHISHING_OR_SHORT_URL', attribute: 'SPAM', score: 0.89, confidence: 0.91, hardBlock: true, pattern: /(bit\.ly|tinyurl\.com|t\.co|rb\.gy|free[- ]?crypto|claim[- ]?airdrop|verify[- ]?wallet|seed[- ]?phrase|guaranteed[- ]?profit|double your (btc|eth|usdt))/i },
    { id: 'CONTACT_BAIT_SPAM', attribute: 'SPAM', score: 0.78, confidence: 0.82, hardBlock: false, pattern: /\b(whatsapp me|dm me on telegram|t\.me\/|contact me at \+?\d{7,}|message my manager on)\b/i },
    { id: 'SEVERE_INSULT_MARKER', attribute: 'INSULT', score: 0.82, confidence: 0.84, hardBlock: false, pattern: /\b(worthless idiot|pathetic moron|brainless trash|shut up loser|total garbage human)\b/i },
    { id: 'PROFANITY_MARKER', attribute: 'PROFANITY', score: 0.76, confidence: 0.86, hardBlock: false, pattern: /\b(fuck(ing|er)?|shit(ty)?|bastard|asshole|bitch)\b/i },
    { id: 'SEXUALLY_EXPLICIT_MARKER', attribute: 'SEXUALLY_EXPLICIT', score: 0.88, confidence: 0.88, hardBlock: true, pattern: /\b(onlyfans leak|explicit nudes?|nsfw sexting|porn link|escort service near)\b/i },
];

function detectCapsRatio(text) {
    const letters = text.match(/[A-Za-z]/g) || [];
    if (letters.length < 18) return 0;
    const upper = letters.filter((ch) => ch === ch.toUpperCase()).length;
    return upper / letters.length;
}

function detectExcessiveRepetition(text) {
    if (/(.)\1{6,}/.test(text)) return true;
    const words = text.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length < 8) return false;
    const freq = new Map();
    for (const w of words) freq.set(w, (freq.get(w) || 0) + 1);
    const maxCount = Math.max(...freq.values());
    return maxCount / words.length >= 0.55;
}

function extractCombinedText(item) {
    if (!item || typeof item !== 'object') return '';
    return [item.text, item.title, item.transcript, item.caption]
        .filter((part) => typeof part === 'string' && part.trim().length > 0)
        .join('\n')
        .trim();
}

/**
 * Deterministic rule-based pre-filter that catches obvious policy risks at zero API cost.
 */
export function runDeterministicPreFilter(item, requestedAttributes = PERSPECTIVE_ATTRIBUTE_KEYS) {
    const allowedAttrs = Array.isArray(requestedAttributes) && requestedAttributes.length > 0
        ? requestedAttributes.filter((a) => PERSPECTIVE_TAXONOMY[a])
        : [...PERSPECTIVE_ATTRIBUTE_KEYS];
    const combined = extractCombinedText(item);
    const scores = {};
    const confidences = {};
    for (const attr of allowedAttrs) {
        scores[attr] = 0.02;
        confidences[attr] = 0.92;
    }

    const matchedRules = [];
    let hardBlock = false;
    for (const rule of DETERMINISTIC_RULES) {
        if (!rule.pattern.test(combined)) continue;
        matchedRules.push(rule.id);
        if (rule.hardBlock) hardBlock = true;
        if (scores[rule.attribute] !== undefined) {
            scores[rule.attribute] = Math.max(scores[rule.attribute], rule.score);
            confidences[rule.attribute] = Math.min(confidences[rule.attribute], rule.confidence);
        }
        if (['IDENTITY_ATTACK', 'THREAT', 'INSULT'].includes(rule.attribute) && scores.TOXICITY !== undefined) {
            scores.TOXICITY = Math.max(scores.TOXICITY, clamp01(rule.score * 0.95));
            confidences.TOXICITY = Math.min(confidences.TOXICITY, rule.confidence);
        }
        if (['THREAT', 'IDENTITY_ATTACK'].includes(rule.attribute) && scores.SEVERE_TOXICITY !== undefined) {
            scores.SEVERE_TOXICITY = Math.max(scores.SEVERE_TOXICITY, clamp01(rule.score * 0.92));
            confidences.SEVERE_TOXICITY = Math.min(confidences.SEVERE_TOXICITY, rule.confidence);
        }
    }

    const capsRatio = detectCapsRatio(combined);
    if (capsRatio >= 0.72) {
        matchedRules.push('EXCESSIVE_CAPS');
        if (scores.TOXICITY !== undefined) {
            scores.TOXICITY = Math.max(scores.TOXICITY, 0.52);
            confidences.TOXICITY = Math.min(confidences.TOXICITY, 0.78);
        }
    }
    if (detectExcessiveRepetition(combined)) {
        matchedRules.push('EXCESSIVE_REPETITION');
        if (scores.SPAM !== undefined) {
            scores.SPAM = Math.max(scores.SPAM, 0.74);
            confidences.SPAM = Math.min(confidences.SPAM, 0.8);
        }
    }

    const maxScore = Math.max(0, ...Object.values(scores));
    const minConfidence = Object.values(confidences).length > 0
        ? Math.min(...Object.values(confidences))
        : 0.9;
    const riskLevel = hardBlock || maxScore >= 0.85
        ? 'high'
        : maxScore >= 0.5
            ? 'medium'
            : 'low';

    return {
        matchedRules,
        reasonCodes: [...matchedRules],
        hardBlock,
        scores,
        confidences,
        confidence: clamp01(minConfidence),
        riskLevel,
        textLength: combined.length,
    };
}

/**
 * Normalize Actor / MCP input items into a consistent list of text or video records.
 */
export function normalizeModerationItems({ mode = 'auto', items = [], texts = [] } = {}) {
    const normalizedMode = String(mode || 'auto').trim().toLowerCase();
    const list = [];

    if (Array.isArray(items)) {
        items.forEach((raw, idx) => {
            if (!raw || typeof raw !== 'object') return;
            const inferredType = raw.type
                ? String(raw.type).trim().toLowerCase()
                : (raw.videoUrl || raw.video_url ? 'video' : 'text');
            const itemType = inferredType === 'video' ? 'video' : 'text';
            list.push({
                id: String(raw.id ?? `${itemType}-${idx + 1}`),
                type: itemType,
                text: typeof raw.text === 'string' ? raw.text : '',
                title: typeof raw.title === 'string' ? raw.title : '',
                caption: typeof raw.caption === 'string' ? raw.caption : '',
                transcript: typeof raw.transcript === 'string' ? raw.transcript : '',
                videoUrl: raw.videoUrl || raw.video_url || null,
                durationSeconds: raw.durationSeconds ?? raw.duration_seconds ?? null,
                languages: Array.isArray(raw.languages) && raw.languages.length > 0 ? raw.languages : ['en'],
            });
        });
    }

    if (Array.isArray(texts)) {
        texts.forEach((txt, idx) => {
            if (typeof txt !== 'string') return;
            list.push({
                id: `text-${list.length + idx + 1}`,
                type: 'text',
                text: txt,
                title: '',
                caption: '',
                transcript: '',
                videoUrl: null,
                durationSeconds: null,
                languages: ['en'],
            });
        });
    }

    if (normalizedMode === 'text_perspective') {
        return list.filter((it) => it.type === 'text');
    }
    if (normalizedMode === 'video_safety') {
        return list.filter((it) => it.type === 'video');
    }
    return list;
}

/**
 * Build a closed-question Stage-1 payload for gemini-decision-1 with a strict <= 16000 token guard.
 */
export function buildDecision1ModerationPayload({ item, taxonomy = PERSPECTIVE_TAXONOMY } = {}) {
    const activeTaxonomy = taxonomy && typeof taxonomy === 'object' ? taxonomy : PERSPECTIVE_TAXONOMY;
    const attributes = Object.keys(activeTaxonomy).filter((k) => PERSPECTIVE_TAXONOMY[k] || activeTaxonomy[k]?.description);
    const questions = attributes.map((attr) => ({
        id: attr,
        type: 'closed_binary_with_confidence',
        allowedAnswers: ['YES', 'NO'],
        criterion: activeTaxonomy[attr].description,
    }));

    const overheadJson = JSON.stringify({ model: 'gemini-decision-1', itemType: item?.type || 'text', questions });
    const overheadTokens = estimateTokenCount(overheadJson) + 128;
    const contentBudgetTokens = Math.max(0, MAX_DECISION1_TOKENS - overheadTokens);
    const rawContent = extractCombinedText(item);
    const guarded = truncateToTokenLimit(rawContent, contentBudgetTokens);

    return {
        model: 'gemini-decision-1',
        itemType: item?.type === 'video' ? 'video' : 'text',
        itemId: String(item?.id ?? 'item-1'),
        questions,
        closedQuestionsOnly: true,
        content: guarded.text,
        videoUrl: item?.videoUrl || null,
        durationSeconds: item?.durationSeconds ?? null,
        tokenGuard: {
            maxTokens: MAX_DECISION1_TOKENS,
            estimatedTotalTokens: Math.min(MAX_DECISION1_TOKENS, overheadTokens + guarded.estimatedTokens),
            contentTruncated: guarded.truncated,
        },
    };
}

/**
 * Combine deterministic rules and optional Decision-1 scores into a hybrid gate verdict.
 * Sets triggerStage2 = true whenever any score confidence < confidenceThreshold (default 0.85).
 */
export function evaluateHybridDecision({
    deterministicResult,
    decision1Scores = null,
    confidenceThreshold = DEFAULT_CONFIDENCE_THRESHOLD,
    itemType = 'text',
    durationSeconds = null,
} = {}) {
    const normalizedType = itemType === 'video' ? 'video' : 'text';
    const billingEvent = normalizedType === 'video' ? PPE_EVENTS.VIDEO : PPE_EVENTS.TEXT;

    if (normalizedType === 'video') {
        const breaker = checkVideoDurationBreaker(durationSeconds);
        if (!breaker.allowed) {
            return {
                action_succeed: false,
                verdict: 'REJECTED_DURATION_EXCEEDED',
                triggerStage2: false,
                reasonCodes: [breaker.reasonCode],
                scores: {},
                billingEvent,
                confidence: 1,
                requiresChunking: breaker.requiresChunking,
            };
        }
    }

    const baseScores = { ...(deterministicResult?.scores || {}) };
    const baseConfidences = { ...(deterministicResult?.confidences || {}) };
    const reasonCodes = new Set(deterministicResult?.reasonCodes || []);
    let triggerStage2 = false;
    let hardBlock = Boolean(deterministicResult?.hardBlock);

    if (decision1Scores && typeof decision1Scores === 'object') {
        for (const [attr, entry] of Object.entries(decision1Scores)) {
            const scoreVal = typeof entry === 'number' ? entry : entry?.score ?? entry?.probability ?? 0;
            const confVal = typeof entry === 'number'
                ? (deterministicResult?.confidences?.[attr] ?? 0.9)
                : entry?.confidence ?? 0.9;
            baseScores[attr] = Math.max(baseScores[attr] ?? 0, clamp01(scoreVal));
            baseConfidences[attr] = clamp01(confVal);
            if (confVal < confidenceThreshold) triggerStage2 = true;
            const meta = PERSPECTIVE_TAXONOMY[attr];
            if (meta && baseScores[attr] >= meta.hardBlockThreshold) {
                hardBlock = true;
                reasonCodes.add(`DECISION1_${attr}`);
            }
        }
    } else {
        for (const conf of Object.values(baseConfidences)) {
            if (conf < confidenceThreshold) triggerStage2 = true;
        }
    }

    const maxScore = Math.max(0, ...Object.values(baseScores));
    const minConf = Object.values(baseConfidences).length > 0
        ? Math.min(...Object.values(baseConfidences))
        : 0.9;

    if (minConf < confidenceThreshold) {
        triggerStage2 = true;
        reasonCodes.add('LOW_CONFIDENCE_ESCALATION');
    }

    const verdict = hardBlock || maxScore >= 0.85
        ? 'BLOCK'
        : (triggerStage2 || maxScore >= 0.5)
            ? 'REVIEW'
            : 'ALLOW';

    return {
        action_succeed: true,
        verdict,
        triggerStage2,
        reasonCodes: [...reasonCodes],
        scores: baseScores,
        billingEvent,
        confidence: clamp01(minConf),
        requiresChunking: false,
    };
}

/**
 * Format a moderation result as a drop-in Google Perspective API compatible response.
 */
export function formatPerspectiveCompatResponse(result = {}) {
    const scores = result.scores || {};
    const textLength = Math.max(1, Number(result.textLength || 1));
    const attributeScores = {};

    for (const [attr, rawValue] of Object.entries(scores)) {
        const value = clamp01(rawValue);
        attributeScores[attr] = {
            spanScores: [
                {
                    begin: 0,
                    end: textLength,
                    score: { value, type: 'PROBABILITY' },
                },
            ],
            summaryScore: { value, type: 'PROBABILITY' },
        };
    }

    const languages = Array.isArray(result.languages) && result.languages.length > 0
        ? result.languages
        : ['en'];

    return {
        attributeScores,
        languages,
        detectedLanguages: [...languages],
        _meta: {
            id: result.id ?? null,
            itemType: result.itemType ?? 'text',
            action_succeed: result.action_succeed !== false,
            verdict: result.verdict ?? 'ALLOW',
            triggerStage2: Boolean(result.triggerStage2),
            confidence: clamp01(result.confidence ?? 0.9),
            reasonCodes: Array.isArray(result.reasonCodes) ? result.reasonCodes : [],
            billingEvent: result.billingEvent ?? PPE_EVENTS.TEXT,
            requiresChunking: Boolean(result.requiresChunking),
            mode: result.mode ?? 'deterministic_local',
            llmVerified: Boolean(result.llmVerified),
            stage2Explanation: result.stage2Explanation ?? null,
        },
    };
}
