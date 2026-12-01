# Browserless managed browsers

`scripts/browserless-example.js` runs a Playwright workflow against Browserless
managed Chrome over CDP instead of a local browser. The API token comes from the
`BROWSERLESS_TOKEN` environment variable; it is never hardcoded.

## Setup

1. Create a token in the [Browserless dashboard](https://browserless.io/account/).
2. Copy the example env file and paste the token in:
   ```bash
   cp .env.example .env.local
   ```
   ```
   BROWSERLESS_TOKEN=your-token-here
   ```
3. Install dependencies (already in `package.json`):
   ```bash
   npm ci
   ```

`.env.local` is git-ignored. `npm run browserless:example` loads it with Node's
`--env-file-if-exists`, so no extra dotenv package is needed. In CI, export
`BROWSERLESS_TOKEN` directly instead.

## Run

```bash
npm run browserless:example                    # https://example.com/
npm run browserless:example -- https://example.org/
```

Expected output:

```text
browserless ok: https://example.com/ -> HTTP 200 "Example Domain"
```

The script exits non-zero when the token is missing or Browserless cannot be
reached, and the token is redacted from error output.

## Reuse in another workflow

Replace the local launch with a CDP connection and keep the rest of the workflow:

```js
const browser = await chromium.connectOverCDP(
  `wss://production-sfo.browserless.io?token=${process.env.BROWSERLESS_TOKEN}`
);
```

Set `BROWSERLESS_ENDPOINT` to use another region, e.g.
`wss://production-lon.browserless.io`.
