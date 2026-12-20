# moonto-vercel-proxy

OpenAI-compatible API relay designed for Vercel Hobby (free, no card required).

## Deploy

1. Push this repo to GitHub.
2. Import it on Vercel (Hobby plan).
3. Add environment variables:

| Key | Value |
| --- | --- |
| `TARGET_API_URL` | `https://openrouter.ai/api/v1` |
| `API_KEY` | your real upstream key |
| `PUBLIC_KEY` | the key you publish to others, e.g. `sk-moonto-plus` |

4. Deploy.

Base URL: `https://your-domain/proxy`  
API Key: your `PUBLIC_KEY`

No sleep / no cold-minute wake-up like Render free tier.
