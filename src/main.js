import { Actor, log } from 'apify';
import { FREE_TIER_MAX_LLM_CALLS, moderateItem, resolveLlmBackendConfig } from './api.js';
import {
    DEFAULT_CONFIDENCE_THRESHOLD,
    FREE_TIER_MAX_ITEMS,
    PERSPECTIVE_ATTRIBUTE_KEYS,
    PPE_EVENTS,
    normalizeModerationItems,
    resolveEffectiveItemCap,
} from './parser.js';

const VALID_PPE_EVENTS = new Set(Object.values(PPE_EVENTS));

await Actor.init();

try {
    const input = (await Actor.getInput()) ?? {};
    const {
        mode = 'auto',
        items = [],
        texts = [],
        requestedAttributes = PERSPECTIVE_ATTRIBUTE_KEYS,
        perspectiveCompat = true,
        confidenceThreshold = DEFAULT_CONFIDENCE_THRESHOLD,
        includeStage2 = false,
        dryRun = false,
        maxItems = 25,
    } = input;

    const allItems = normalizeModerationItems({ mode, items, texts });
    const capInfo = resolveEffectiveItemCap(maxItems, process.env.APIFY_USER_IS_PAYING);
    const effectiveSlice = allItems.slice(0, capInfo.effectiveMaxItems);
    const truncatedForFreeTier = capInfo.truncatedForFreeTier
        || (!capInfo.isPaying && allItems.length > FREE_TIER_MAX_ITEMS);

    if (truncatedForFreeTier) {
        log.info(`Non-paying run detected: capping evaluation at FREE_TIER_MAX_ITEMS=${FREE_TIER_MAX_ITEMS}.`);
    }

    const backend = resolveLlmBackendConfig();
    const processedAt = new Date().toISOString();
    let chargedText = 0;
    let chargedVideo = 0;
    let rejectedDuration = 0;
    let llmCallsUsed = 0;
    let budgetExhausted = false;

    for (const item of effectiveSlice) {
        if (budgetExhausted) break;
        const allowLlm = capInfo.isPaying || llmCallsUsed < FREE_TIER_MAX_LLM_CALLS;
        const row = await moderateItem({
            item,
            apiKey: backend.apiKey,
            baseUrl: backend.baseUrl,
            stage1Model: backend.stage1Model,
            stage2Model: backend.stage2Model,
            allowLlm,
            dryRun,
            confidenceThreshold,
            requestedAttributes,
            includeStage2,
            perspectiveCompat,
        });
        if (row.llmVerified === true) llmCallsUsed += 1;

        const enriched = {
            ...row,
            processed_at: processedAt,
            truncatedForFreeTier,
            freeTierLimit: capInfo.freeTierLimit,
        };

        const isBillable = enriched.action_succeed !== false && VALID_PPE_EVENTS.has(enriched.billingEvent);
        if (!isBillable) {
            if (enriched.verdict === 'REJECTED_DURATION_EXCEEDED') rejectedDuration += 1;
            await Actor.pushData(enriched);
            continue;
        }

        let allowPush = true;
        if (typeof Actor.charge === 'function') {
            const chargeRes = enriched.billingEvent === 'multimodal-video-gate'
                ? await Actor.charge({ eventName: 'multimodal-video-gate', count: 1 })
                : await Actor.charge({ eventName: 'perspective-text-gate', count: 1 });
            if (typeof chargeRes?.chargedCount === 'number' && chargeRes.chargedCount < 1) {
                allowPush = false;
            }
            if (chargeRes?.eventChargeLimitReached) {
                budgetExhausted = true;
            }
        }

        if (allowPush) {
            await Actor.pushData(enriched);
            if (enriched.billingEvent === PPE_EVENTS.VIDEO) chargedVideo += 1;
            else chargedText += 1;
        }
    }

    let statusMessage = `Completed: ${chargedText} text gates, ${chargedVideo} video gates, ${rejectedDuration} rejected (>300s).`;
    if (budgetExhausted) {
        statusMessage += ' Stopped cleanly at user max charge limit.';
    } else if (truncatedForFreeTier) {
        statusMessage += ` (Free tier limit: ${FREE_TIER_MAX_ITEMS} items).`;
    }
    await Actor.exit({ statusMessage });
} catch (error) {
    log.error('Safety Gate Actor execution failed', { message: error.message });
    await Actor.fail(error.message);
}
