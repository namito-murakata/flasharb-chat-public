#!/usr/bin/env node
'use strict';

// Minimal Exa web search: run exa.search with highlights and print the
// relevant pages for a query. Read-only, no wallet or chain access.
// Docs: https://exa.ai/docs/sdks/javascript-sdk

const { Exa } = require('exa-js');

const NUM_RESULTS = 5;
const HIGHLIGHTS_PER_RESULT = 2;

let apiKey = (process.env.EXA_API_KEY || '').trim();
const query = process.argv.slice(2).join(' ') || 'latest Exa web search API highlights';

// Never let the API key reach stdout/stderr.
function redact(value) {
  const text = String(value);
  return apiKey ? text.split(apiKey).join('***') : text;
}

async function main() {
  if (!apiKey) {
    console.error(
      'EXA_API_KEY is not set. Put it in .env.local and run `npm run exa:search` (see EXA.md).'
    );
    process.exitCode = 1;
    return;
  }

  const exa = new Exa(apiKey);
  try {
    const result = await exa.search(query, {
      type: 'auto',
      numResults: NUM_RESULTS,
      contents: { highlights: true },
    });

    const items = result.results || [];
    console.log(`exa search: "${query}" -> ${items.length} result(s)`);
    for (const item of items) {
      console.log(`\n${item.title || '(no title)'}\n  ${item.url}`);
      if (item.publishedDate) console.log(`  published: ${item.publishedDate}`);
      for (const highlight of (item.highlights || []).slice(0, HIGHLIGHTS_PER_RESULT)) {
        console.log(`  - ${String(highlight).replace(/\s+/g, ' ').trim()}`);
      }
    }
    if (!items.length) console.log('(no results)');
  } finally {
    apiKey = '';
  }
}

main().catch((error) => {
  console.error(`exa search failed: ${redact(error && error.message ? error.message : error)}`);
  process.exitCode = 1;
});
