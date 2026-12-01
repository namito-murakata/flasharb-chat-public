#!/usr/bin/env node
'use strict';

// Minimal Browserless run: connect Playwright over CDP to a managed browser
// and read the title of a public page.
// Docs: https://docs.browserless.io/baas/quick-start

const { chromium } = require('playwright-core');

const DEFAULT_ENDPOINT = 'wss://production-sfo.browserless.io';
const TIMEOUT_MS = 30_000;

const targetUrl = process.argv[2] || 'https://example.com/';
let token = (process.env.BROWSERLESS_TOKEN || '').trim();

function browserlessEndpoint(apiToken) {
  const url = new URL(process.env.BROWSERLESS_ENDPOINT || DEFAULT_ENDPOINT);
  url.searchParams.set('token', apiToken);
  return url.toString();
}

// Never let the API token reach stdout/stderr.
function redact(value) {
  const text = String(value);
  return token ? text.split(token).join('***') : text;
}

async function main() {
  if (!token) {
    console.error(
      'BROWSERLESS_TOKEN is not set. Put it in .env.local and run `npm run browserless:example` (see BROWSERLESS.md).'
    );
    process.exitCode = 1;
    return;
  }

  const browser = await chromium.connectOverCDP(browserlessEndpoint(token), {
    timeout: TIMEOUT_MS,
  });

  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const response = await page.goto(targetUrl, {
      waitUntil: 'domcontentloaded',
      timeout: TIMEOUT_MS,
    });
    const status = response ? response.status() : 'no response';
    console.log(`browserless ok: ${targetUrl} -> HTTP ${status} "${await page.title()}"`);
  } finally {
    token = '';
    await browser.close();
  }
}

main().catch((error) => {
  console.error(`browserless example failed: ${redact(error && error.message ? error.message : error)}`);
  process.exitCode = 1;
});
