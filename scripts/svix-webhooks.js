#!/usr/bin/env node
'use strict';

// Reliable outbound webhooks for FlashArb, delivered by Svix.
// Game and shooting events are posted with svix.message.create; Svix signs every
// request with the Standard Webhooks scheme (svix-id / svix-timestamp /
// svix-signature), retries failed deliveries with backoff and keeps the delivery
// log, so there is no retry loop here.
// Docs: https://docs.svix.com/quickstart

const { randomUUID } = require('node:crypto');
const { Svix } = require('svix');

const APP_NAME = 'FlashArb';
// One Svix application per customer. Use your own customer id as the uid.
const APP_UID = (process.env.SVIX_APP_UID || 'flasharb-game').trim();

const EVENT_TYPES = {
  'arb.fill': 'A flash-loan route was filled: venues, net %, gas and the resulting balance.',
  'arb.game_over': 'An arbitrage game finished: final balance, turns and whether the target was hit.',
};

let apiKey = (process.env.SVIX_API_KEY || '').trim();
let client = null;
const bootstrapped = new Map(); // appUid -> Promise<ApplicationOut>
const pending = new Set();

// Never let the API key reach stdout/stderr.
function redact(value) {
  const text = String(value);
  return apiKey ? text.split(apiKey).join('***') : text;
}

function enabled() {
  return Boolean(apiKey);
}

function svixClient() {
  if (!client) client = new Svix(apiKey);
  return client;
}

// The application and its event types are created/updated once per process,
// so a fresh Svix account works without any dashboard setup.
function ensureApp(appUid) {
  if (!bootstrapped.has(appUid)) {
    const run = (async () => {
      const svix = svixClient();
      const app = await svix.application.getOrCreate({ name: APP_NAME, uid: appUid });
      for (const [name, description] of Object.entries(EVENT_TYPES)) {
        await svix.eventType.upsert(name, { description, groupName: APP_NAME });
      }
      return app;
    })();
    run.catch(() => bootstrapped.delete(appUid));
    bootstrapped.set(appUid, run);
  }
  return bootstrapped.get(appUid);
}

async function sendEvent(eventType, payload, options = {}) {
  if (!apiKey) return null;
  const appUid = options.appUid || APP_UID;
  await ensureApp(appUid);
  return svixClient().message.create(appUid, {
    eventType,
    eventId: options.eventId || `${eventType}-${randomUUID()}`,
    payload: { type: eventType, ...payload },
  });
}

// Fire-and-forget: a webhook problem must never interrupt a game or a shot.
// Call flush() before the process exits so in-flight sends are not dropped.
function emit(eventType, payload, options = {}) {
  if (!apiKey) return Promise.resolve(null);
  const sent = sendEvent(eventType, payload, options)
    .catch((error) => {
      const reason = error && error.message ? String(error.message).split('\n')[0] : error;
      console.error(`webhook ${eventType} failed: ${redact(reason)}`);
      return null;
    })
    .then((message) => {
      pending.delete(sent);
      return message;
    });
  pending.add(sent);
  return sent;
}

async function flush(timeoutMs = 3000) {
  if (!pending.size) return;
  const all = Promise.allSettled([...pending]);
  await Promise.race([all, new Promise((resolve) => setTimeout(resolve, timeoutMs).unref())]);
}

function sampleFill() {
  return {
    gameId: `cli-${randomUUID()}`,
    mode: 'sim',
    turn: 1,
    buy: 'V3-5',
    sell: 'SUSHI',
    gapPct: 0.42,
    feePct: 0.65,
    netPct: 0.16,
    gasEth: 0.00012,
    profitEth: 0.00148,
    balanceEth: 0.05148,
    at: new Date().toISOString(),
  };
}

async function main() {
  if (!apiKey) {
    console.error(
      'SVIX_API_KEY is not set. Put it in .env.local and run `npm run webhooks:test` (see SVIX.md).'
    );
    process.exitCode = 1;
    return;
  }

  const eventType = (process.argv[2] || 'arb.fill').trim();
  const message = await sendEvent(eventType, sampleFill());
  console.log(`svix: sent ${eventType} to app "${APP_UID}"`);
  console.log(`message: ${message.id}  at: ${message.timestamp.toISOString()}`);
  console.log('signature: standard-webhooks (svix-id / svix-timestamp / svix-signature)');
  console.log('delivery log + retries: https://dashboard.svix.com');
}

module.exports = { APP_UID, EVENT_TYPES, enabled, emit, flush, sendEvent, redact };

if (require.main === module) {
  main()
    .catch((error) => {
      const code = error && error.code;
      if (code === 401 || code === 403) {
        console.error(`svix auth failed (${code}): check SVIX_API_KEY — ${redact(error.message)}`);
      } else {
        console.error(`svix request failed: ${redact(error && error.message ? error.message : error)}`);
      }
      process.exitCode = 1;
    })
    .finally(() => {
      apiKey = '';
    });
}
