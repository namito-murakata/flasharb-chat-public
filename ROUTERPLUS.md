# RouterPlus LLM gateway

`scripts/routerplus-ask.js` sends one prompt to a model through the RouterPlus
gateway, using the official `openai` SDK with its base URL pointed at
`https://api.routerplus.com/v1`. The API key comes from the `ROUTERPLUS_API_KEY`
environment variable; it is never hardcoded. No wallet or chain access.

## Setup

1. Create an API key at https://app.routerplus.com/console/keys.
2. Put it in the git-ignored env file:
   ```bash
   cp .env.example .env.local
   ```
   ```
   ROUTERPLUS_API_KEY=your-key-here
   ```
3. Install dependencies (already in `package.json`):
   ```bash
   npm ci
   ```

## Run

```bash
npm run routerplus:ask -- "Explain in one sentence what an ERC-6551 account is"
```

`npm run routerplus:ask` loads `.env.local` with Node's `--env-file-if-exists`,
so no dotenv package is needed. In CI, export `ROUTERPLUS_API_KEY` directly
instead.

Expected output:

```text
<the model's answer>

model: gpt-4o-mini  base: https://api.routerplus.com/v1
tokens: 26 in / 31 out  cost: 0.0000225 USD
request-id: req_...  provider: openai
```

The script exits non-zero when the key is missing, the model id is unknown, or
the gateway refuses the call, and the key is redacted from error output.

## Configuration

| Variable | Default | Purpose |
| `ROUTERPLUS_API_KEY` | — | Required. Sent as `Authorization: Bearer <key>`. |
| `ROUTERPLUS_MODEL` | `gpt-4o-mini` | Any id from https://app.routerplus.com/api/models.json. Never invent or alias one. |
| `ROUTERPLUS_BASE_URL` | `https://api.routerplus.com/v1` | Point at another OpenAI-compatible endpoint to switch providers without a code change. |

Every request sends `max_tokens` (1024 here). Keep it between 1 and the model's
`max_output_tokens`; 32768 only when the model declares none.

## Switching back

The RouterPlus base URL is the default, not a replacement: set
`ROUTERPLUS_BASE_URL` to your previous provider's OpenAI-compatible endpoint
(for example `https://api.openai.com/v1`) and put that provider's key in
`ROUTERPLUS_API_KEY`. Unset both to keep using RouterPlus.

## Reuse in another workflow

```js
const OpenAI = require('openai');
const client = new OpenAI({
  baseURL: 'https://api.routerplus.com/v1',
  apiKey: process.env.ROUTERPLUS_API_KEY,
});
const reply = await client.chat.completions.create({
  model: 'gpt-4o-mini',
  max_tokens: 1024,
  messages: [{ role: 'user', content: 'Hello' }],
});
```

Claude ids (`claude-*`) need `/v1/messages` and the Anthropic SDK with base URL
`https://api.routerplus.com`; GPT and open-model ids work on
`/v1/chat/completions` as above. Log `usage.cost` and `x-request-id` for every
call.
