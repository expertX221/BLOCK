# OPEN TRACE
**Every Contribution Counts. Every Distribution Is Transparent.**

OPEN TRACE is an open-source contribution intelligence and blockchain fund distribution platform. Organisers manually record project, organisation and developer data; the trusted backend calculates contribution-based allocations; and authorised users can settle token payouts through MetaMask and the `OpenTraceDistribution` Solidity contract on Ethereum Sepolia.

## Runtime and deployment

The repository includes `bun.lock` and `.bun-version` for deterministic installs. On Render, use:

- **Root Directory:** leave empty (the `package.json` and `bun.lock` are in the repository root).
- **Build Command:** `bun install --frozen-lockfile && bun run lint && bun run build`
- **Start Command:** `bun run start`

The Express server binds to `0.0.0.0` and uses Render's `PORT` environment variable. Use the checked-in Bun lockfile consistently; do not mix npm/Yarn lockfiles or package-manager commands.

## Environment variables

Copy `.env.example` and fill the values on your deployment provider:

- `PORT`: server port (Render supplies this automatically).
- `OPEN_TRACE_GEMINI_API_KEY`: server-side Gemini API key.
- `OPEN_TRACE_GEMINI_MODEL`: optional Gemini model ID available to your Google AI Studio project.
- `ELEVENLABS_API_KEY`, `ELEVENLABS_VOICE_ID`, `ELEVENLABS_STT_MODEL`: optional speech services.
- `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`: recommended persistent storage. The service-role key is server-only.
- `SUPABASE_STATE_TABLE`: defaults to `open_trace_app_state`.
- `APP_ACCESS_USERNAME`, `APP_ACCESS_PASSWORD`: optional HTTP Basic protection for the single shared workspace API. Configure both for a public deployment.
- `SEPOLIA_RPC_URL`: optional Sepolia JSON-RPC endpoint override.
- `SEPOLIA_DISTRIBUTION_CONTRACT_ADDRESS`, `SEPOLIA_TEST_TOKEN_CONTRACT_ADDRESS`: deployed Sepolia addresses (leave empty until deployment).

### Supabase persistence

Run `supabase/schema.sql` in the Supabase SQL editor before setting the Supabase environment variables. The backend stores one application snapshot in `open_trace_app_state`, serialises writes, and keeps an atomic local snapshot as a fallback. This version is a **single-workspace prototype**, not a multi-tenant production SaaS: add user authentication and tenant-level row ownership before sharing it with multiple independent customers.

If Supabase is not configured, records are stored in `.data/opentrace-db.json`. On hosted platforms, local files may be ephemeral unless a persistent disk is attached. The `/api/health` endpoint reports the active storage driver and any fallback warning.

## Gemini quota behavior

The backend uses `OPEN_TRACE_GEMINI_API_KEY` only. Configure `OPEN_TRACE_GEMINI_MODEL` to a model enabled for that key's Google project. Local request pacing reduces request bursts but cannot increase Google's quota. When Google returns a 429 quota error, the application preserves manual entry and ElevenLabs functionality instead of fabricating a response.

## Local setup

```bash
bun install --frozen-lockfile
bun run dev       # Express + Vite at http://localhost:3000
bun run lint      # TypeScript check
bun run build     # Production frontend build
bun run test      # Calculation, API helper, voice and integration tests
bun run start     # Production Express server (after build)
```

## Smart contracts

- `contracts/OpenTraceDistribution.sol`: escrow and manifest-committed payout contract.
- `contracts/OpenTraceTestToken.sol`: ERC-20 Sepolia demo token (`OTINR`), with no real-world monetary value.

Deploy both contracts to Ethereum Sepolia (Chain ID `11155111`) and enter the returned addresses in application settings / Render secrets. The backend verifies transaction receipts against the expected contract events before marking recipients paid; do not treat an arbitrary successful transaction hash as proof of payout.

## Important deployment/security notes

- Never commit `.env`, API keys, the Supabase service-role key, MetaMask private keys or seed phrases.
- Optional `APP_ACCESS_USERNAME` / `APP_ACCESS_PASSWORD` protects API access for a single shared organiser workspace. Configure both on a public deployment; all users share this access credential.
- Do not use the local JSON fallback for important hosted data unless the host has a persistent disk.
- This hackathon prototype has not undergone an independent security audit. Review access control, privacy, database tenancy, contract deployment and payout procedures before handling real funds.
