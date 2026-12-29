#!/usr/bin/env node
import readline from 'node:readline';
import { moderateItem } from './api.js';
import {
    DEFAULT_CONFIDENCE_THRESHOLD,
    FREE_TIER_MAX_ITEMS,
    PERSPECTIVE_ATTRIBUTE_KEYS,
    resolveEffectiveItemCap,
} from './parser.js';

const SERVER_INFO = {
    name: 'jev-perspective-video-safety-gate-mcp',
    version: '1.0.0',
};

const TOOLS = [
    {
        name: 'moderate_text_perspective_compat',
        title: 'Moderate Text (Perspective API Compatible)',
        description: 'Moderate text content and return a Google Perspective API compatible attributeScores payload with deterministic pre-filtering and hybrid confidence gating.',
        annotations: {
            title: 'Moderate Text (Perspective API Compatible)',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true,
        },
        inputSchema: {
            type: 'object',
            properties: {
                text: {
                    type: 'string',
                    description: 'Plain text comment or post content to moderate.',
                },
                languages: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional ISO language codes (defaults to ["en"]).',
                },
                requestedAttributes: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional Perspective attribute list (TOXICITY, THREAT, SPAM, etc.).',
                },
                confidenceThreshold: {
                    type: 'number',
                    description: 'Confidence threshold below which triggerStage2 is set to true (default 0.85).',
                    default: DEFAULT_CONFIDENCE_THRESHOLD,
                },
                dryRun: {
                    type: 'boolean',
                    description: 'If true, run deterministic local pre-filtering only.',
                    default: false,
                },
            },
            required: ['text'],
        },
    },
    {
        name: 'gate_video_safety_batch',
        title: 'Gate Video Safety Batch',
        description: 'Evaluate a batch of short video items (<= 300s each) with automatic duration breaker and Stage-2 escalation metadata.',
        annotations: {
            title: 'Gate Video Safety Batch',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true,
        },
        inputSchema: {
            type: 'object',
            properties: {
                videos: {
                    type: 'array',
                    description: 'List of video objects with id, videoUrl, transcript, title, caption, durationSeconds.',
                    items: {
                        type: 'object',
                        properties: {
                            id: { type: 'string' },
                            videoUrl: { type: 'string' },
                            title: { type: 'string' },
                            caption: { type: 'string' },
                            transcript: { type: 'string' },
                            durationSeconds: { type: 'number' },
                            languages: { type: 'array', items: { type: 'string' } },
                        },
                    },
                },
                confidenceThreshold: {
                    type: 'number',
                    default: DEFAULT_CONFIDENCE_THRESHOLD,
                },
                dryRun: {
                    type: 'boolean',
                    default: false,
                },
                maxItems: {
                    type: 'integer',
                    default: FREE_TIER_MAX_ITEMS,
                },
            },
            required: ['videos'],
        },
    },
];

function writeMessage(payload) {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function sendResult(id, result) {
    writeMessage({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
    writeMessage({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
}

async function handleToolCall(name, args = {}) {
    if (name === 'moderate_text_perspective_compat') {
        if (typeof args.text !== 'string' || args.text.length === 0) {
            throw new Error('Missing required string argument: text');
        }
        return moderateItem({
            item: {
                id: args.id || 'mcp-text-1',
                type: 'text',
                text: args.text,
                languages: args.languages || ['en'],
            },
            requestedAttributes: args.requestedAttributes || PERSPECTIVE_ATTRIBUTE_KEYS,
            confidenceThreshold: Number(args.confidenceThreshold ?? DEFAULT_CONFIDENCE_THRESHOLD),
            dryRun: Boolean(args.dryRun),
            perspectiveCompat: true,
        });
    }

    if (name === 'gate_video_safety_batch') {
        if (!Array.isArray(args.videos)) {
            throw new Error('Missing required array argument: videos');
        }
        const capInfo = resolveEffectiveItemCap(args.maxItems ?? args.videos.length, process.env.APIFY_USER_IS_PAYING);
        const slice = args.videos.slice(0, capInfo.effectiveMaxItems);
        const truncatedForFreeTier = capInfo.truncatedForFreeTier
            || (!capInfo.isPaying && args.videos.length > FREE_TIER_MAX_ITEMS);
        const results = [];
        for (let i = 0; i < slice.length; i += 1) {
            const v = slice[i] || {};
            results.push(await moderateItem({
                item: { ...v, id: v.id || `video-${i + 1}`, type: 'video' },
                confidenceThreshold: Number(args.confidenceThreshold ?? DEFAULT_CONFIDENCE_THRESHOLD),
                dryRun: Boolean(args.dryRun),
                perspectiveCompat: true,
            }));
        }
        return {
            count: results.length,
            truncatedForFreeTier,
            freeTierLimit: capInfo.freeTierLimit,
            results,
        };
    }

    return null;
}

async function handleRequest(msg) {
    if (!msg || typeof msg !== 'object') {
        sendError(null, -32600, 'Invalid Request');
        return;
    }
    const { id, method, params } = msg;

    if (id === undefined && typeof method === 'string' && method.startsWith('notifications/')) {
        return;
    }

    if (method === 'initialize') {
        sendResult(id, {
            protocolVersion: params?.protocolVersion || '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
        });
        return;
    }

    if (method === 'ping') {
        sendResult(id, {});
        return;
    }

    if (method === 'tools/list') {
        sendResult(id, { tools: TOOLS });
        return;
    }

    if (method === 'tools/call') {
        const toolName = params?.name;
        const toolArgs = params?.arguments ?? {};
        if (!TOOLS.some((t) => t.name === toolName)) {
            sendError(id, -32602, `Unknown tool: ${toolName}`);
            return;
        }
        try {
            const output = await handleToolCall(toolName, toolArgs);
            sendResult(id, {
                content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
                isError: false,
            });
        } catch (err) {
            sendResult(id, {
                content: [{ type: 'text', text: `Tool error (${toolName}): ${err.message}` }],
                isError: true,
            });
        }
        return;
    }

    if (id !== undefined) {
        sendError(id, -32601, `Method not found: ${method}`);
    }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
        parsed = JSON.parse(trimmed);
    } catch {
        sendError(null, -32700, 'Parse error');
        return;
    }
    Promise.resolve(handleRequest(parsed)).catch((err) => {
        sendError(parsed?.id ?? null, -32603, err?.message || 'Internal error');
    });
});
