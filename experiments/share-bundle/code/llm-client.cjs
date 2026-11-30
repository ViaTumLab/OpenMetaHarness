'use strict';
const fs = require('node:fs');
const path = require('node:path');

function loadDotEnv(envPath = fs.existsSync(path.join(__dirname, '.env')) ? path.join(__dirname, '.env') : path.resolve(__dirname, '../.env')) {
  const out = {};
  if (!fs.existsSync(envPath)) return out;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
    out[k] = v;
  }
  return out;
}

async function createDeepSeekClient() {
  const env = loadDotEnv();
  const baseUrl = String(env.URL || env.BASE_URL || env.OPENAI_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, '');
  const apiKey = String(env.KEY || env.API_KEY || env.DEEPSEEK_API_KEY || env.OPENAI_API_KEY || '').trim();
  if (!apiKey) throw new Error('Missing KEY: please copy code/.env.example to code/.env and fill in KEY');

  async function listModels() {
    const res = await fetch(`${baseUrl}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` }
    });
    if (!res.ok) throw new Error(`GET /models HTTP ${res.status}: ${await res.text()}`);
    return res.json();
  }

  async function chatCompletion({
    model = 'deepseek-chat',
    messages,
    temperature = 0,
    max_tokens = 1024,
    response_format = undefined,
    tools = undefined
  }) {
    const startedAt = Date.now();
    const body = { model, messages, temperature, max_tokens };
    if (response_format) body.response_format = response_format;
    if (tools) body.tools = tools;

    let lastErr;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(60000)
        });
        if (!res.ok) {
          const errText = await res.text();
          if (res.status >= 500 || res.status === 429) {
            lastErr = new Error(`HTTP ${res.status}: ${errText}`);
            await new Promise(r => setTimeout(r, 800 * attempt));
            continue;
          }
          throw new Error(`HTTP ${res.status}: ${errText}`);
        }
        const data = await res.json();
        const latencyMs = Date.now() - startedAt;
        return {
          content: data.choices?.[0]?.message?.content || '',
          message: data.choices?.[0]?.message || {},
          finish_reason: data.choices?.[0]?.finish_reason || '',
          usage: data.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          model: data.model || model,
          latencyMs
        };
      } catch (err) {
        lastErr = err;
        if (attempt < 3) await new Promise(r => setTimeout(r, 800 * attempt));
      }
    }
    throw lastErr;
  }

  return { baseUrl, listModels, chatCompletion };
}

if (require.main === module) {
  (async () => {
    const client = await createDeepSeekClient();
    const models = await client.listModels();
    console.log('Base URL:', client.baseUrl);
    console.log('Available models:', (models.data || []).map(m => m.id));
    const ping = await client.chatCompletion({
      model: 'deepseek-chat',
      messages: [{ role: 'user', content: 'Reply with JSON: {"ok":true}' }],
      response_format: { type: 'json_object' },
      max_tokens: 32
    });
    console.log('Ping response:', ping);
  })().catch(e => {
    console.error('Probe failed:', e.message);
    process.exit(1);
  });
}

module.exports = { loadDotEnv, createDeepSeekClient };
