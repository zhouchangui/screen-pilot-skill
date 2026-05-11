#!/usr/bin/env node
/**
 * ScreenPilot V2 - Minimalist Agent Interface
 * Modes: select, observe, think, act
 */

import fs from 'fs';
import path from 'path';
import https from 'https';
import { ensureScreenPilotAvailable, ScreenPilotClient } from './lib.mjs';

// ============================================
// Minimal Config & Helpers
// ============================================

const TEMP_DIR = path.resolve(path.dirname(process.argv[1]), '../temp');
if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });
const LATEST_IMAGE_PATH = path.join(TEMP_DIR, 'latest_observe.jpg');

function parseArgs() {
    const args = process.argv.slice(2);
    const params = { mode: null };
    for (let i = 0; i < args.length; i++) {
        if (args[i].startsWith('--')) {
            const key = args[i].replace(/^--/, '');
            const value = args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true;
            params[key] = value;
        }
    }
    return params;
}

// ============================================
// LLM Service (For 'Think' Mode)
// ============================================

class LLMService {
    async chat(messages) {
        const apiKey = process.env.OPENROUTER_API_KEY;
        const model = process.env.OPENROUTER_MODEL || 'google/gemini-3-flash-preview';

        if (!apiKey) {
            throw new Error('OPENROUTER_API_KEY environment variable is required for "think" mode.');
        }

        const payload = {
            model: model,
            messages: messages,
            temperature: 0,
            response_format: { type: "json_object" }
        };

        return new Promise((resolve, reject) => {
            const req = https.request('https://openrouter.ai/api/v1/chat/completions', {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${apiKey}`,
                    'Content-Type': 'application/json'
                }
            }, (res) => {
                let body = '';
                res.on('data', c => body += c);
                res.on('end', () => {
                    if (res.statusCode >= 400) return reject(new Error(`LLM API Error ${res.statusCode}: ${body}`));
                    try {
                        const data = JSON.parse(body);
                        const content = data.choices[0]?.message?.content;
                        resolve(content);
                    } catch (e) {
                        reject(e);
                    }
                });
            });
            req.on('error', reject);
            req.write(JSON.stringify(payload));
            req.end();
        });
    }
}

// ============================================
// Command Handlers
// ============================================

async function handleSelect(client, args) {
    if (args.query && typeof args.query === 'string') {
        // Lock Specific Window
        const windows = await client.listWindows();
        const query = args.query.toLowerCase();
        const target = windows.find(w =>
            (w.title && w.title.toLowerCase().includes(query)) ||
            (w.processName && w.processName.toLowerCase().includes(query))
        );

        if (!target) {
            console.error(`Window not found matching "${args.query}"`);
            process.exit(1);
        }

        await client.lockWindow(target.id);
        console.log(`Locked window: [${target.id}] ${target.title || target.processName}`);

        // Saving ID to temp file for convenience in subsequent commands (stateless but helpful)
        fs.writeFileSync(path.join(TEMP_DIR, 'window_id'), String(target.id));

    } else {
        // List Windows
        const windows = await client.listWindows();
        console.log('Available Windows:');
        console.table(windows.map(w => ({
            ID: w.id,
            Title: w.title,
            Process: w.processName,
            Geometry: `${w.geometry.x},${w.geometry.y} ${w.geometry.width}x${w.geometry.height}`
        })));
    }
}

async function handleObserve(client, args) {
    let windowId = args.windowId;
    if (!windowId && fs.existsSync(path.join(TEMP_DIR, 'window_id'))) {
        windowId = parseInt(fs.readFileSync(path.join(TEMP_DIR, 'window_id'), 'utf-8').trim());
    }

    if (!windowId) {
        console.error('No window locked. Use --mode select --query "..." first or provide --windowId');
        process.exit(1);
    }

    console.log(`Observing window ${windowId}...`);
    const result = await client.observeWindow(windowId, true); // annotate=true

    if (result.status === 'success' && result.data.image) {
        const buffer = Buffer.from(result.data.image, 'base64');
        fs.writeFileSync(LATEST_IMAGE_PATH, buffer);
        console.log(`Observation saved to: ${LATEST_IMAGE_PATH}`);
        console.log('Review this image to see Element IDs (Tags).');
    } else {
        console.error('Observe failed:', result);
    }
}

async function handleThink(args) {
    const query = args.query;
    if (!query) {
        console.error('Please provide a query: --query "Click File Transfer"');
        process.exit(1);
    }

    if (!fs.existsSync(LATEST_IMAGE_PATH)) {
        console.error(`No observation found at ${LATEST_IMAGE_PATH}. Run --mode observe first.`);
        process.exit(1);
    }

    const base64Image = fs.readFileSync(LATEST_IMAGE_PATH, 'base64');
    const llm = new LLMService();

    console.log('Thinking...');

    const messages = [
        {
            role: "system",
            content: `你是一个 GUI 智能体。你将接收一张带有数字标签 (SoM) 的屏幕截图。
你的目标是识别与用户意图匹配的元素 ID。

请返回包含操作的 JSON 对象。
支持的操作：
- 点击: { "type": "click", "target_id": <id> }
- 输入: { "type": "type_text", "target_id": <id>, "text": "<content>" }
- 滚动: { "type": "scroll", "target_id": <id>, "direction": "down", "amount": 200 }
- 等待: { "type": "wait", "duration": 1000 }
- 按键: { "type": "key_press", "keys": ["Enter"] }

仅返回 JSON。不要包含 markdown 标记。`
        },
        {
            role: "user",
            content: [
                { type: "text", text: `User Query: ${query}` },
                { type: "image_url", image_url: { url: `data:image/jpeg;base64,${base64Image}` } }
            ]
        }
    ];

    try {
        const response = await llm.chat(messages);
        console.log(response); // Output JSON for the Agent/User to capture
    } catch (e) {
        console.error('LLM Error:', e.message);
        process.exit(1);
    }
}

async function handleAct(client, args) {
    let windowId = args.windowId;
    if (!windowId && fs.existsSync(path.join(TEMP_DIR, 'window_id'))) {
        windowId = parseInt(fs.readFileSync(path.join(TEMP_DIR, 'window_id'), 'utf-8').trim());
    }

    if (!windowId) {
        console.error('No window locked. Use --mode select first or provide --windowId');
        process.exit(1);
    }

    let instructions = [];

    if (args.json) {
        try {
            const parsed = JSON.parse(args.json);
            instructions = Array.isArray(parsed) ? parsed : [parsed];
        } catch (e) {
            console.error('Invalid JSON:', e.message);
            process.exit(1);
        }
    } else if (args.action) {
        // Construct single instruction from flags
        const inst = { type: args.action };
        if (args.target) inst.target_id = parseInt(args.target);
        if (args.text) inst.text = args.text;
        if (args.direction) inst.direction = args.direction;
        if (args.amount) inst.amount = parseInt(args.amount);
        if (args.keys) inst.keys = args.keys.split(',');
        if (args.duration) inst.duration = parseInt(args.duration);
        instructions.push(inst);
    } else {
        console.error('No action specified. Use --action <type> or --json <[...]>.');
        process.exit(1);
    }

    console.log(`Executing ${instructions.length} instructions on Window ${windowId}...`);
    await client.execute(windowId, instructions);
    console.log('Done.');
}

// ============================================
// Main Entry
// ============================================

async function main() {
    const args = parseArgs();
    const client = new ScreenPilotClient();

    try {
        if (args.mode !== 'think') {
            await ensureScreenPilotAvailable();
        }

        switch (args.mode) {
            case 'select':
                await handleSelect(client, args);
                break;
            case 'observe':
                await handleObserve(client, args);
                break;
            case 'think':
                await handleThink(args);
                break;
            case 'act':
                await handleAct(client, args);
                break;
            default:
                console.log(`
Usage:
  node query.mjs --mode select [--query "WeChat"]
  node query.mjs --mode observe
  node query.mjs --mode think --query "Click the Send button"
  node query.mjs --mode act --target 5 --action click
  node query.mjs --mode act --json '[{"type":"click","target_id":5}]'
`);
                break;
        }
    } catch (err) {
        console.error('Error:', err.message);
        process.exit(1);
    }
}

main();
