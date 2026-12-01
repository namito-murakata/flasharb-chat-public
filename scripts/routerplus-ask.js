#!/usr/bin/env node
'use strict';

// Minimal RouterPlus chat call: one prompt in, one model answer out, through
// the OpenAI-compatible gateway. Read-only, no wallet or chain access.
// Docs: https://app.routerplus.com/docs/agent-integration

const OpenAI = require('openai');

const DEFAULT_BASE_URL = 'https://api.routerplus.com/v1';
const DEFAULT_MODEL = 'gpt-4o-mini';
const MAX_TOKENS = 1024;

let apiKey = (process.env.ROUTERPLUS_API_KEY || '').trim();
// Set this to another OpenAI-compatible endpoint to switch back to the
// provider you used before, without editing code.
const baseURL = (process.env.ROUTERPLUS_BASE_URL || DEFAULT_BASE_URL).trim();
// Must exist in https://app.routerplus.com/api/models.json — it is never aliased.
const model = (process.env.ROUTERPLUS_MODEL || DEFAULT_MODEL).trim();
const prompt = process.argv.slice(2).join(' ') || 'Reply with OK';

// Never let the API key reach stdout/stderr.
function redact(value) {
  const text = String(value);
  return apiKey ? text.split(apiKey).join('***') : text;
}

async function main() {
  if (!apiKey) {
    console.error(
      'ROUTERPLUS_API_KEY is not set. Put it in .env.local and run `npm run routerplus:ask` (see ROUTERPLUS.md).'
    );
    process.exitCode = 1;
    return;
  }

  const client = new OpenAI({
    baseURL,
    apiKey,
    timeout: 630_000,
    defaultHeaders: { 'X-Title': 'FlashArb' },
  });

  try {
    // max_tokens is required on every RouterPlus request.
    const { data: reply, response } = await client.chat.completions
      .create({
        model,
        max_tokens: MAX_TOKENS,
        messages: [{ role: 'user', content: prompt }],
      })
      .withResponse();

    const answer = String(reply.choices?.[0]?.message?.content || '').trim();
    const usage = reply.usage || {};
    console.log(answer || '(empty answer)');
    console.log(`\nmodel: ${reply.model || model}  base: ${baseURL}`);
    console.log(
      `tokens: ${usage.prompt_tokens ?? '?'} in / ${usage.completion_tokens ?? '?'} out  cost: ${usage.cost ?? 'unknown'} USD`
    );
    console.log(
      `request-id: ${response.headers.get('x-request-id') || '?'}  provider: ${response.headers.get('x-tm-provider') || '?'}`
    );
  } finally {
    apiKey = '';
  }
}

main().catch((error) => {
  const type = error && (error.code || error.type || error.error_type);
  if (type === 'insufficient_quota') {
    console.error('routerplus request failed: insufficient_quota — top up the RouterPlus balance or use another key.');
  } else {
    console.error(`routerplus request failed: ${redact(error && error.message ? error.message : error)}`);
  }
  process.exitCode = 1;
});
