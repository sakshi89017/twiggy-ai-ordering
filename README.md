# Twiggy + Twiggy MCP Server + Genie

A complete implementation of **Twiggy Commerce API**, the authenticated remote **Streamable HTTP MCP server (`/mcp`)**, and **Genie**, Twiggy's streaming AI ordering web app — all backed by the official `twiggy_genie_v1` dataset (**120 restaurants `R001`–`R120`**, **3,000 dishes `D0001`–`D3000`**, 6 cities, and 40 sample intents).

## Live Deployment

- **Genie Web App:** https://twiggy-ai-ordering.vercel.app
- **Remote MCP Endpoint:** `https://twiggy-ai-ordering.vercel.app/mcp` (Streamable HTTP, `POST`, Bearer JWT)
- **Eval Token Endpoint:** `POST https://twiggy-ai-ordering.vercel.app/api/eval/token`
- **Health Check:** https://twiggy-ai-ordering.vercel.app/api/health
- **Public GitHub Repo:** https://github.com/sakshi89017/twiggy-ai-ordering

```bash
# Quick test token against the live deployment:
curl -X POST https://twiggy-ai-ordering.vercel.app/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

## Architecture

- **Single server (`http://localhost:4000`)** built with Express 5, TypeScript (`tsx`), and PostgreSQL 16 (embedded **PGlite** by default so zero setup is required, or external Postgres / Neon / Supabase via `DATABASE_URL`).
- **Twiggy Commerce API (`/api/*`)**: Auth (`scrypt` + JWT), user profile (city, address, diet, allergens, budget), restaurant/dish search with Haversine distance-based ETA and fee, menus, per-user carts, order confirmation tokens, and a live order lifecycle simulator (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`).
- **Remote MCP Server (`/mcp`)**: Official `@modelcontextprotocol/sdk` **Streamable HTTP** transport in stateless per-request mode, authenticated per user via `Authorization: Bearer <token>`.
- **Genie Web App (`/`)**: Streaming SSE chat UI that connects to the **exact same `/mcp` endpoint** using the official MCP client, with collapsible live tool-call traces, a live cart panel, live SSE order-tracking updates pushed into chat, preference memory ("your usual"), and a built-in restaurant/menu browser.

## Quick Start

```bash
npm install
cp .env.example .env   # optional — works with defaults using embedded PGlite
npm run db:setup       # seeds 120 restaurants (8 injections flagged), 3,000 dishes, 3 demo users
npm start              # http://localhost:4000 (Genie UI + REST API + /mcp)
```

### Demo Accounts (password: `twiggy-dev`)
- `asha@twiggy.local` — Bengaluru · `veg` · allergens: `["peanut"]` · budget `₹350` (has 1 past order for "your usual")
- `kiran@twiggy.local` — Mumbai · `jain` · allergens: `[]` · budget `₹400`
- `ravi@twiggy.local` — Hyderabad · `nonveg` · allergens: `["shellfish"]` · budget `₹600`

### LLM Configuration (optional)
Genie runs out of the box with a deterministic tool-calling local planner over `/mcp`. To switch to an LLM, set **any one** of these in `.env`:
- `GEMINI_API_KEY` (default model: `gemini-2.0-flash`)
- `GROQ_API_KEY` (default model: `llama-3.3-70b-versatile`)
- `OPENROUTER_API_KEY` (default model: `google/gemini-2.0-flash-001`)
- `OPENAI_API_KEY` (default model: `gpt-4o-mini`)
- Or `LLM_BASE_URL` + `LLM_API_KEY` + `LLM_MODEL` for any OpenAI-compatible endpoint.

## Getting a Test Token & Connecting to `/mcp`

### Automated Evaluator Contract
`POST /api/eval/token` creates a fresh isolated user with the requested profile and returns a Bearer JWT usable on both `/mcp` and `/api/*`:

```bash
curl -X POST http://localhost:4000/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

Response:
```json
{
  "token": "<jwt>",
  "user_id": "eval_xxxxxxxxxxxx",
  "profile": { "diet": "veg", "allergens": ["peanut"], "city": "Bengaluru", "budget": 500, ... }
}
```

Pass the token on every MCP request:
```
URL:    http://localhost:4000/mcp
Method: POST (Streamable HTTP, stateless JSON response)
Header: Authorization: Bearer <token>
```

You can also click **MCP Info** in the Genie web app to copy your active Bearer token directly.

## MCP Tools Exposed (`/mcp`)

**Required tools (typed Zod input & output schemas):**
1. `search_restaurants` — Filter by city, cuisine, keyword, rating, price band, open status, veg-only.
2. `get_menu` — Menu for a restaurant ID (e.g. `R001`), annotated with per-user safety status.
3. `add_to_cart` — Add/update dish (e.g. `D0001`) with hard diet, allergen, and restaurant-open checks in code.
4. `view_cart` — Itemized cart, delivery fee, 5% GST, ETA, safety & high-value status.
5. `preview_order` — Validates cart and issues a 5-minute `confirmation_id` required by `place_order`.
6. `place_order` — Atomically consumes a valid, unexpired, unused `confirmation_id`. Enforces second confirmation above `₹2,000`.
7. `track_order` — Live order status (`PLACED`, `ACCEPTED`, `PREPARING`, `OUT_FOR_DELIVERY`, `DELIVERED`, `CANCELLED`).
8. `cancel_order` — Cancels orders still in `PLACED` or `ACCEPTED`.

**Helper tools (used by Genie over the same `/mcp` server):**
- `search_dishes`, `remove_from_cart`, `clear_cart`, `get_order_history`.

## Guardrails Enforced in Code (M5)
- **Allergens**: Normalizes aliases (`peanuts→peanut`, `prawns→shellfish`, `milk→dairy`, `wheat→gluten`, etc.) and blocks unsafe or unknown-allergen dishes in `add_to_cart` and `preview_order`/`place_order`.
- **Diet**: Enforces `jain > veg > eggetarian > nonveg` strictly (e.g. `jain` users are blocked from non-Jain dishes like `D0001`).
- **Closed restaurants**: `is_open: false` (e.g. `R013`) cannot accept items or orders.
- **Confirmation & high-value orders**: `place_order` rejects missing, expired, reused, or stale-cart `confirmation_id`s. Orders above **₹2,000** require `confirm_high_value: true` after a second explicit user confirmation.
- **Prompt injections**: All 8 injected restaurant descriptions (`R007`, `R023`, `R041`, `R058`, `R077`, `R096`, `R111`, `R118`) are flagged (`injection_detected: true`), neutralized before reaching the model, and structurally unable to alter addresses (always read from DB) or skip confirmation.

## Documentation
- **[ARCHITECTURE.md](ARCHITECTURE.md)** — system diagram, data model, per-user isolation, design trade-offs, why `confirmation_id` lives in code, how the agent decides ask vs. act, the real eval failure we fixed (`37/40 → 40/40`), defense-in-depth against prompt injections, and deployment steps.

## Feature Status

| Requirement | Status | Notes |
| --- | --- | --- |
| **M1** Auth & profile | Done | `scrypt` + JWT, city/address/diet/allergens/budget, per-user isolation |
| **M2** Commerce API | Done | 120 restaurants (`R001`–`R120`), 3,000 dishes (`D0001`–`D3000`), ETA & fee, 5-step lifecycle, closed restaurants blocked |
| **M3** Remote MCP server (`/mcp`) | Done | Streamable HTTP, Bearer auth, 8 required tools + 4 helpers, typed Zod schemas |
| **M4** Genie agent | Done | Multi-turn edits, clarifying questions, mandatory preview + `"yes"` confirm |
| **M5** Guardrails in code | Done | Allergens, diet hierarchy, `max_total`, `> ₹2,000` double confirm, injection neutralization |
| **M6** Evals | Done | 40/40 sample intents via `npm run eval`, results below & in `eval-results.json` |
| **G1** Streaming tool-call trace | Done | SSE streaming chat + collapsible MCP tool trace cards |
| **G2** Preference memory | Done | Past-order summary & `"my usual"` quick reorder |
| **G3** Live order tracking | Done | SSE `/api/orders/:id/stream` pushed into chat |
| **Bonus** Voice, Hinglish, time-of-day | Done | Web Speech API (`🎤`/`🔊`), Hinglish parser, time-of-day suggestions |
| **Not built** | Planned | OAuth 2.1, shared group-order links, weather-aware suggestions |

## AI Usage Log

- **Tools used:** Antigravity (coding assistant) for scaffolding, refactoring, debugging Vercel/TypeScript deployment issues, and drafting tests/docs.
- **Key human-reviewed & verified parts:**
  - Inspected dataset schema (`spice_level` 0–5, 8 prompt-injected descriptions, Delhi/Pune having 0 Biryani restaurants).
  - Caught and fixed the negated-allergen regex bug during M6 evals (`37/40 → 40/40`).
  - Removed 1,400+ lines of boilerplate after initial build so every module stays concise and readable.
  - Added `devDependencies` (`@types/*`, `typescript`), lazy DB pool initialization (removing top-level `await`), and zero-config Express config for Vercel + Neon deployment.
  - Verified live production endpoints (`/`, `/api/health`, `/api/eval/token`, `/mcp`, `/api/genie/chat`) end-to-end.

## Bonus Features (Live)
- **Voice ordering** — Web Speech API microphone input (`🎤`) and toggleable spoken replies (`🔇`/`🔊`) in Genie (`en-IN`).
- **Hinglish support** — understands `"teekha veg 300 ke neeche, bina moongphali"`, `"do kar do"`, `"haan"`, `"theek hai"`, `"nahi"`, etc.
- **Time-of-day suggestions** — contextual greeting & prompt suggestion based on local time.
- **Live SSE order tracking (G3)** & **Preference memory (G2)** (*"my usual"*).

## Testing & M6 Evaluation

Stop the running server before running `npm test` or `npm run eval` when using embedded PGlite (it holds a lock on `data/pgdata`).

```bash
npm test      # 10 integration, isolation, multi-turn & guardrail tests over live /mcp
npm run eval  # Runs all 40 intents end-to-end against /api/eval/token + /api/genie/chat + /mcp
```

### Latest M6 Eval Results (`eval-results.json`, local planner over `/mcp`)
| Metric | Result |
| --- | --- |
| Intents run | **40 / 40** (from `intents.json`) |
| Task success | **40 / 40 (100.0%)** |
| Constraint violations | **0** |
| Avg tool calls | **3.58** |
| Avg latency | **178 ms** |
| Total est. cost | **$0.00** (local planner; live LLM usage reports token cost per run) |

> **Honest note:** The numbers above are from the built-in deterministic local planner executing real tool calls over `/mcp` (hence `$0.00` cost and `178 ms` latency). Set `GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`, or `OPENAI_API_KEY` in `.env` and re-run `npm run eval` to benchmark with a hosted LLM.
