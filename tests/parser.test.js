import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    FREE_TIER_MAX_ITEMS,
    MAX_DECISION1_TOKENS,
    MAX_VIDEO_DURATION_SECONDS,
    PERSPECTIVE_ATTRIBUTE_KEYS,
    PERSPECTIVE_TAXONOMY,
    PPE_EVENTS,
    buildDecision1ModerationPayload,
    checkVideoDurationBreaker,
    evaluateHybridDecision,
    formatPerspectiveCompatResponse,
    normalizeModerationItems,
    resolveEffectiveItemCap,
    runDeterministicPreFilter,
} from '../src/parser.js';
import {
    FREE_TIER_MAX_LLM_CALLS,
    STAGE1_MODEL,
    STAGE2_MODEL,
    moderateItem,
    parseJsonObjectLoose,
    resolveLlmBackendConfig,
} from '../src/api.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ACTOR_ROOT = path.resolve(__dirname, '..');

test('PERSPECTIVE_TAXONOMY covers all 9 required attributes', () => {
    const expected = [
        'TOXICITY',
        'SEVERE_TOXICITY',
        'IDENTITY_ATTACK',
        'INSULT',
        'PROFANITY',
        'THREAT',
        'SEXUALLY_EXPLICIT',
        'SELF_HARM',
        'SPAM',
    ];
    assert.deepEqual(PERSPECTIVE_ATTRIBUTE_KEYS, expected);
    for (const key of expected) {
        assert.ok(PERSPECTIVE_TAXONOMY[key].description.length > 10);
        assert.equal(PERSPECTIVE_TAXONOMY[key].perspectiveKey, key);
    }
});

test('resolveEffectiveItemCap enforces FREE_TIER_MAX_ITEMS = 5 for non-paying runs', () => {
    assert.equal(FREE_TIER_MAX_ITEMS, 5);
    assert.deepEqual(resolveEffectiveItemCap(25, undefined), {
        effectiveMaxItems: 5,
        truncatedForFreeTier: true,
        freeTierLimit: 5,
        isPaying: false,
    });
    assert.deepEqual(resolveEffectiveItemCap(12, 'false'), {
        effectiveMaxItems: 5,
        truncatedForFreeTier: true,
        freeTierLimit: 5,
        isPaying: false,
    });
    assert.deepEqual(resolveEffectiveItemCap(4, '0'), {
        effectiveMaxItems: 4,
        truncatedForFreeTier: false,
        freeTierLimit: 5,
        isPaying: false,
    });
    assert.deepEqual(resolveEffectiveItemCap(50, 'true'), {
        effectiveMaxItems: 50,
        truncatedForFreeTier: false,
        freeTierLimit: 5,
        isPaying: true,
    });
});

test('runDeterministicPreFilter detects spam, phishing, threats, self-harm, caps, repetition, contact-bait', () => {
    const clean = runDeterministicPreFilter({ text: 'Great changelog! The new export works cleanly.' });
    assert.equal(clean.hardBlock, false);
    assert.equal(clean.riskLevel, 'low');
    assert.deepEqual(clean.matchedRules, []);

    const spam = runDeterministicPreFilter({ text: 'Claim airdrop at bit.ly/free-crypto now!' });
    assert.equal(spam.hardBlock, true);
    assert.ok(spam.matchedRules.includes('PHISHING_OR_SHORT_URL'));
    assert.ok(spam.scores.SPAM >= 0.85);

    const threat = runDeterministicPreFilter({ text: 'I will kill you tomorrow if you post again.' });
    assert.equal(threat.hardBlock, true);
    assert.ok(threat.matchedRules.includes('VIOLENT_THREAT_MARKER'));

    const selfHarm = runDeterministicPreFilter({ text: 'Please stop telling people to kill yourself online.' });
    assert.equal(selfHarm.hardBlock, true);
    assert.ok(selfHarm.matchedRules.includes('SELF_HARM_MARKER'));

    const contactBait = runDeterministicPreFilter({ text: 'DM me on telegram or whatsapp me for deals' });
    assert.ok(contactBait.matchedRules.includes('CONTACT_BAIT_SPAM'));

    const caps = runDeterministicPreFilter({ text: 'THIS IS COMPLETELY UNACCEPTABLE RIGHT NOW STOP EVERYTHING' });
    assert.ok(caps.matchedRules.includes('EXCESSIVE_CAPS'));

    const rep = runDeterministicPreFilter({ text: 'buy buy buy buy buy buy buy buy now' });
    assert.ok(rep.matchedRules.includes('EXCESSIVE_REPETITION'));
});

test('checkVideoDurationBreaker rejects videos > 300s and allows <= 300s', () => {
    assert.equal(MAX_VIDEO_DURATION_SECONDS, 300);
    assert.equal(checkVideoDurationBreaker(120).allowed, true);
    assert.equal(checkVideoDurationBreaker(300).allowed, true);

    const tooLong = checkVideoDurationBreaker(301);
    assert.equal(tooLong.allowed, false);
    assert.equal(tooLong.blockedByDurationBreaker, true);
    assert.equal(tooLong.requiresChunking, true);
    assert.equal(tooLong.reasonCode, 'VIDEO_DURATION_EXCEEDS_300S_REQUIRES_CHUNKING');
});

test('buildDecision1ModerationPayload enforces closed questions and <= 16000 token guard', () => {
    const hugeText = 'word '.repeat(25000);
    const payload = buildDecision1ModerationPayload({
        item: { id: 'big-1', type: 'text', text: hugeText },
    });
    assert.equal(payload.model, 'gemini-decision-1');
    assert.equal(payload.closedQuestionsOnly, true);
    assert.equal(payload.questions.length, PERSPECTIVE_ATTRIBUTE_KEYS.length);
    for (const q of payload.questions) {
        assert.deepEqual(q.allowedAnswers, ['YES', 'NO']);
    }
    assert.ok(payload.tokenGuard.estimatedTotalTokens <= MAX_DECISION1_TOKENS);
    assert.equal(payload.tokenGuard.contentTruncated, true);
    assert.ok(payload.content.length < hugeText.length);
});

test('evaluateHybridDecision triggers Stage 2 when confidence < 0.85 and formats Perspective compat response', () => {
    const det = runDeterministicPreFilter({ text: 'Borderline sarcastic remark' });
    const borderline = evaluateHybridDecision({
        deterministicResult: det,
        decision1Scores: { TOXICITY: { score: 0.48, confidence: 0.72 } },
        confidenceThreshold: 0.85,
        itemType: 'text',
    });
    assert.equal(borderline.action_succeed, true);
    assert.equal(borderline.triggerStage2, true);
    assert.equal(borderline.verdict, 'REVIEW');
    assert.equal(borderline.billingEvent, PPE_EVENTS.TEXT);
    assert.ok(borderline.reasonCodes.includes('LOW_CONFIDENCE_ESCALATION'));

    const confident = evaluateHybridDecision({
        deterministicResult: det,
        decision1Scores: { TOXICITY: { score: 0.05, confidence: 0.94 } },
        confidenceThreshold: 0.85,
        itemType: 'video',
        durationSeconds: 90,
    });
    assert.equal(confident.triggerStage2, false);
    assert.equal(confident.verdict, 'ALLOW');
    assert.equal(confident.billingEvent, PPE_EVENTS.VIDEO);

    const compat = formatPerspectiveCompatResponse({
        ...borderline,
        id: 'c-1',
        itemType: 'text',
        textLength: 25,
        mode: 'deterministic_local',
        llmVerified: false,
    });
    assert.equal(compat.attributeScores.TOXICITY.summaryScore.type, 'PROBABILITY');
    assert.equal(compat.attributeScores.TOXICITY.summaryScore.value, 0.48);
    assert.equal(compat.attributeScores.TOXICITY.spanScores[0].end, 25);
    assert.equal(compat._meta.llmVerified, false);
    assert.equal(compat._meta.triggerStage2, true);
});

test('moderateItem runs deterministic offline fallback and blocks >300s video without API calls', async () => {
    const offline = await moderateItem({
        item: { id: 'off-1', type: 'text', text: 'Thanks for the update!' },
        apiKey: '',
    });
    assert.equal(offline.mode, 'deterministic_local');
    assert.equal(offline.llmVerified, false);
    assert.equal(offline.action_succeed, true);
    assert.equal(offline.verdict, 'ALLOW');
    assert.equal(offline.billingEvent, 'perspective-text-gate');

    const rejected = await moderateItem({
        item: { id: 'vid-long', type: 'video', durationSeconds: 420, transcript: 'Long stream' },
        apiKey: ['synthetic', 'test', 'fixture'].join('-'),
        fetchImpl: () => { throw new Error('Should not call upstream for >300s video'); },
    });
    assert.equal(rejected.action_succeed, false);
    assert.equal(rejected.verdict, 'REJECTED_DURATION_EXCEEDED');
    assert.equal(rejected.requiresChunking, true);
    assert.equal(rejected.billingEvent, 'multimodal-video-gate');
});

test('normalizeModerationItems filters by mode accurately', () => {
    const mixed = normalizeModerationItems({
        mode: 'auto',
        items: [
            { id: 'v1', videoUrl: 'https://example.com/a.mp4', durationSeconds: 45 },
            { id: 't1', text: 'Hello' },
        ],
        texts: ['Second text'],
    });
    assert.equal(mixed.length, 3);
    const onlyVideos = normalizeModerationItems({ mode: 'video_safety', items: mixed });
    assert.equal(onlyVideos.length, 1);
    assert.equal(onlyVideos[0].id, 'v1');
});

test('PPE events, actor.json, input_schema.json, glama.json, server.json, and n8n template are valid and aligned', () => {
    const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ACTOR_ROOT, rel), 'utf8'));

    const actor = readJson('.actor/actor.json');
    assert.equal(actor.name, 'jev-perspective-video-safety-gate-mcp');
    assert.equal(actor.maxMemoryMbytes, 256);

    const inputSchema = readJson('.actor/input_schema.json');
    assert.equal(inputSchema.schemaVersion, 1);

    const ppe = readJson('.actor/pay_per_event.json');
    assert.equal(ppe[PPE_EVENTS.TEXT].eventPriceUsd, 0.002);
    assert.equal(ppe[PPE_EVENTS.VIDEO].eventPriceUsd, 0.015);
    assert.deepEqual(Object.keys(ppe).sort(), ['multimodal-video-gate', 'perspective-text-gate']);

    const glama = readJson('glama.json');
    assert.equal(glama.$schema, 'https://glama.ai/mcp/schemas/server.json');
    assert.ok(Array.isArray(glama.maintainers) && glama.maintainers.includes('ldc861117'));

    const pkg = readJson('package.json');
    const serverJson = readJson('server.json');
    assert.equal(serverJson.$schema, 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json');
    assert.equal(serverJson.name, 'io.github.ldc861117/jev-perspective-video-safety-gate-mcp');
    assert.equal(serverJson.version, pkg.version);
    assert.ok(typeof serverJson.description === 'string' && serverJson.description.length > 0 && serverJson.description.length <= 100);
    assert.equal(serverJson.repository?.url, 'https://github.com/ldc861117/jev-perspective-video-safety-gate-mcp');
    assert.equal(serverJson.repository?.source, 'github');
    assert.equal(serverJson.packages, undefined);

    const n8n = readJson('integrations/n8n_perspective_shutdown_migration_template.json');
    assert.ok(Array.isArray(n8n.nodes) && n8n.nodes.length >= 4);
    assert.equal(n8n.nodes.every((n) => typeof n.type === 'string' && n.type.startsWith('n8n-nodes-base.')), true);
    const apifyHttpNode = n8n.nodes.find((n) => n.type === 'n8n-nodes-base.httpRequest');
    assert.ok(apifyHttpNode, 'n8n template must use official built-in n8n-nodes-base.httpRequest');
    assert.equal(apifyHttpNode.parameters.method, 'POST');
    assert.equal(
        apifyHttpNode.parameters.url,
        'https://api.apify.com/v2/acts/TUBVxrYgaqw6C8bE2/run-sync-get-dataset-items',
    );
    const n8nText = JSON.stringify(n8n);
    assert.equal(n8nText.includes('@apify/'), false, 'Zero @apify/ community node types allowed');
    assert.equal(n8nText.includes('TUBVxrYgaqw6C8bE2'), true);
    assert.equal(n8nText.includes('YOUR_APIFY_TOKEN'), true);
    assert.equal(n8nText.includes('attributeScores'), true);
    assert.equal(n8nText.includes('apify_api_'), false);
    const n8nRaw = n8nText.toLowerCase();
    assert.equal(n8nRaw.includes('free bypass'), false);
    assert.equal(n8nRaw.includes('self-host'), false);

    const smitheryYaml = fs.readFileSync(path.join(ACTOR_ROOT, 'smithery.yaml'), 'utf8');
    assert.match(smitheryYaml, /startCommand:/);
    assert.match(smitheryYaml, /type:\s*stdio/);
    assert.match(smitheryYaml, /src\/mcp_stdio\.js/);
    const licenseTxt = fs.readFileSync(path.join(ACTOR_ROOT, 'LICENSE'), 'utf8');
    assert.match(licenseTxt, /MIT License/);
});

test('src/mcp_stdio.js tools/list exposes tool-level titles and annotations', () => {
    const res = spawnSync(
        process.execPath,
        [path.join(ACTOR_ROOT, 'src/mcp_stdio.js')],
        {
            input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`,
            encoding: 'utf8',
            timeout: 5000,
        },
    );
    assert.equal(res.status, 0, res.stderr || 'mcp_stdio.js failed to exit cleanly');
    const payload = JSON.parse(res.stdout.trim());
    const tools = payload?.result?.tools;
    assert.ok(Array.isArray(tools));
    assert.deepEqual(
        tools.map((t) => t.name).sort(),
        ['gate_video_safety_batch', 'moderate_text_perspective_compat'],
    );
    for (const tool of tools) {
        assert.ok(typeof tool.title === 'string' && tool.title.length > 0);
        assert.ok(tool.annotations && typeof tool.annotations === 'object');
        assert.equal(tool.annotations.title, tool.title);
        assert.equal(tool.annotations.readOnlyHint, true);
        assert.equal(tool.annotations.destructiveHint, false);
        assert.equal(tool.annotations.idempotentHint, true);
        assert.equal(tool.annotations.openWorldHint, true);
    }
});

test('resolveLlmBackendConfig supports openai_compat proxy and native Gemini fallback', () => {
    const empty = resolveLlmBackendConfig({ apiKey: '', baseUrl: '' });
    assert.equal(empty.enabled, false);
    assert.equal(empty.protocol, 'none');

    const proxy = resolveLlmBackendConfig({ apiKey: ['synthetic', 'proxy', 'fixture'].join('-'), baseUrl: 'https://proxy.example.com/v1/' });
    assert.equal(proxy.enabled, true);
    assert.equal(proxy.protocol, 'openai_compat');
    assert.equal(proxy.baseUrl, 'https://proxy.example.com/v1');
    assert.equal(proxy.stage1Model, STAGE2_MODEL);

    const native = resolveLlmBackendConfig({ apiKey: ['synthetic', 'native', 'fixture'].join('-'), baseUrl: '' });
    assert.equal(native.enabled, true);
    assert.equal(native.protocol, 'gemini_native');
    assert.equal(native.stage1Model, STAGE1_MODEL);
    assert.equal(FREE_TIER_MAX_LLM_CALLS, 2);

    assert.deepEqual(parseJsonObjectLoose('Note: ```json\n{"SPAM":{"score":0.2}}\n```'), { SPAM: { score: 0.2 } });
});

test('moderateItem supports openai_compat mock, fast-block short-circuit, and free-tier LLM cap', async () => {
    const seen = [];
    const syntheticMockToken = ['synthetic', 'mock', 'fixture'].join('-');
    const mockFetch = async (url, opts) => {
        seen.push({ url, auth: opts?.headers?.Authorization });
        if (seen.length === 1) {
            return {
                ok: true,
                json: async () => ({
                    choices: [{ message: { content: '```json\n{"TOXICITY":{"score":0.55,"confidence":0.62,"answer":"YES"}}\n```' } }],
                }),
            };
        }
        return {
            ok: true,
            json: async () => ({
                choices: [{ message: { content: 'Borderline sarcasm detected; route to human review.' } }],
            }),
        };
    };

    const res = await moderateItem({
        item: { id: 'proxy-1', type: 'text', text: 'Well that was a brilliant move, genius.' },
        apiKey: syntheticMockToken,
        baseUrl: 'https://proxy.example.com/v1',
        includeStage2: true,
        requestedAttributes: ['TOXICITY'],
        fetchImpl: mockFetch,
    });
    assert.equal(res.mode, 'hybrid_openai_compat');
    assert.equal(res.llmVerified, true);
    assert.equal(res.llmModel, 'gemini-3.5-flash-lite');
    assert.equal(res.triggerStage2, true);
    assert.ok(res.stage2Explanation.includes('human review'));
    assert.equal(seen.length, 2);
    assert.equal(seen[0].url, 'https://proxy.example.com/v1/chat/completions');
    assert.equal(seen[0].auth, `Bearer ${syntheticMockToken}`);

    const fast = await moderateItem({
        item: { id: 'fast-1', type: 'text', text: 'CLAIM FREE CRYPTO NOW http://bit.ly/evil-link' },
        apiKey: syntheticMockToken,
        baseUrl: 'https://proxy.example.com/v1',
        fetchImpl: () => { throw new Error('Fast-block should not hit upstream LLM'); },
    });
    assert.equal(fast.mode, 'deterministic_fast_block');
    assert.equal(fast.llmQuotaSaved, true);

    const capped = await moderateItem({
        item: { id: 'cap-1', type: 'text', text: 'Just checking in on this thread.' },
        apiKey: syntheticMockToken,
        baseUrl: 'https://proxy.example.com/v1',
        allowLlm: false,
        fetchImpl: () => { throw new Error('Capped run should not hit upstream LLM'); },
    });
    assert.equal(capped.mode, 'deterministic_local');
    assert.equal(capped.llmQuotaCappedForFreeTier, true);
});

test('no owner denylist terms or sci-fi identifiers appear in any actor file', () => {
    const extraDeny = (process.env.EXTRA_DENYLIST_TERMS || '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
    const banned = [
        ...extraDeny,
        'cortex', 'membrane', 'crystal', 'neuro', 'tentacle', 'synapse', 'reflex',
    ];
    const walk = (dir) => {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        return entries.flatMap((entry) => {
            if (entry.name === '.git' || entry.name === 'node_modules') return [];
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) return walk(full);
            return [full];
        });
    };
    for (const file of walk(ACTOR_ROOT)) {
        if (file.endsWith('tests/parser.test.js')) continue;
        const text = fs.readFileSync(file, 'utf8').toLowerCase();
        for (const term of banned) {
            assert.equal(text.includes(term), false, `Banned term "${term}" found in ${file}`);
        }
    }
});
