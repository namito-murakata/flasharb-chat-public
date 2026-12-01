# Exa web search

`scripts/exa-search.js` runs `exa.search` through the official `exa-js` SDK
with `contents: { highlights: true }`, so each result comes back with the
excerpts most relevant to the query. The API key comes from the `EXA_API_KEY`
environment variable; it is never hardcoded.

## Setup

1. Create an API key in the [Exa dashboard](https://dashboard.exa.ai/api-keys).
2. Put it in the git-ignored env file:
   ```bash
   cp .env.example .env.local
   ```
   ```
   EXA_API_KEY=your-key-here
   ```
3. Install dependencies (already in `package.json`):
   ```bash
   npm ci
   ```

## Run

```bash
npm run exa:search -- "ethereum erc-6551 account bound tokens"
```

`npm run exa:search` loads `.env.local` with Node's `--env-file-if-exists`, so
no dotenv package is needed. In CI, export `EXA_API_KEY` directly instead.

Expected output:

```text
exa search: "ethereum erc-6551 account bound tokens" -> 5 result(s)

<page title>
  https://example.com/page
  published: 2025-04-01
  - <highlight relevant to the query>
```

The script exits non-zero when the key is missing or Exa cannot be reached,
and the key is redacted from error output.

## Reuse in another workflow

```js
const { Exa } = require('exa-js');
const exa = new Exa(process.env.EXA_API_KEY);
const { results } = await exa.search('query', { contents: { highlights: true } });
```
