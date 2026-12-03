# IZA LIFE project instructions

## Product and architecture

- IZA LIFE is a React 19 + TypeScript PWA with Capacitor 8 iOS/Android shells, an Express/WebSocket backend, PostgreSQL/pgvector storage, Firebase authentication, and Gemini-powered AI features.
- Keep the experience calm and focused: deep teal-charcoal surfaces, silver/slate text, and mint aqua reserved for the primary capture action and important highlights. Reuse existing components and styles rather than introducing a new visual system.
- Follow the active product direction in [README.md](../README.md), [docs/IZA_ARCHITECTURE_MASTER.md](../docs/IZA_ARCHITECTURE_MASTER.md), and [docs/IZA_PHASE_0_ENGINEERING_SPEC.md](../docs/IZA_PHASE_0_ENGINEERING_SPEC.md). When working on memory, voice, proactive behavior, or specialist agents, also follow the relevant specification under `docs/`.

## Repository map

- `src/App.tsx` is the main application orchestrator and currently owns much of the screen and modal state. Put reusable behavior in `src/lib/` and reusable UI in `src/components/`.
- `src/components/life/` contains the five-area IZA LIFE interface: Home, Recall, Capture, People, and Me.
- `src/lib/api.ts` is the client API boundary. Use `apiFetch`/`apiUrl` for backend requests so Firebase bearer tokens and native `VITE_API_BASE_URL` handling remain consistent.
- `server.ts` contains the Express API, Gemini integrations, document ingestion, push handling, and `/live` WebSocket handling. Backend-only secrets and `firebase-admin` usage belong here or in server-side `src/lib/` modules.
- `src/db/schema.ts` is the Drizzle model for PostgreSQL. `schema.sql`, `scripts/migrate.ts`, and the files under `supabase/` are schema/migration surfaces; keep the relevant definitions synchronized when the database shape changes.
- `src/lib/memory-consent-engine.ts`, `src/lib/memory-authorization.ts`, and `src/lib/vault-crypto.ts` enforce distinct memory-permission boundaries. Do not duplicate or weaken these policies in UI or route handlers.
- `agents/<agent-name>/` follows the versioned specialist-agent layout documented in [docs/IZA_UNIVERSAL_AGENT_STANDARD.md](../docs/IZA_UNIVERSAL_AGENT_STANDARD.md).

## Security and data-sovereignty requirements

- Treat all user memories, attachments, entities, secrets, and relationship data as isolated by user. Resolve the authenticated identity with the existing auth middleware or `getReqUserId`, and include `user_id` constraints in every read, write, delete, search, and prompt-building query. Never trust a client-supplied owner ID.
- Preserve the current distinction among ordinary memory, restricted memory, session-only memory, and vault data. High confidence or a good semantic match never overrides consent.
- Never add vault secrets to vector embeddings, semantic search, model prompts, logs, analytics, or local/offline memory stores. Keep secrets encrypted and use the existing vault crypto/policy helpers.
- Do not put API keys, service-account credentials, passphrases, or real user data in source, fixtures, snapshots, generated agent manifests, or logs. Configuration belongs in environment variables; document new variables in `.env.example`.
- Validate untrusted URLs, uploaded files, query parameters, IDs, request bodies, and limits. Preserve upload size/type restrictions and SSRF protections.
- For `/api` endpoints, retain authentication. The public VAPID-key endpoint is the intentional exception; do not broaden unauthenticated access.
- Do not convert application failures into false success responses. Keep useful status codes and concise server logs without logging secrets or sensitive content.
- Changes involving health or medical information must preserve explicit disclaimers and avoid presenting generated content as medical diagnosis or treatment.

## Implementation conventions

- Use TypeScript and ESM. Match nearby import style, including explicit `.ts` extensions in backend/direct TypeScript entry points where already used.
- Prefer clear domain types and small helpers over `any`. Existing `any` usage is not a reason to add more; introduce casts only at browser, SDK, or database boundaries.
- Reuse existing helpers before adding new endpoints or libraries. In particular, reuse `apiFetch`, memory authorization, Gemini model fallback, knowledge ingestion, date grouping, offline storage, and usage tracking.
- Keep server-side AI model calls behind `getGeminiClient`/the shared invocation helpers so missing keys, quotas, and model fallbacks behave consistently.
- Prompt construction must translate internal records into relationship language and must not expose database terms, internal scores, storage locations, or raw retrieval metadata to users.
- Preserve frontend compatibility with both same-origin web hosting and native builds. Do not hard-code `localhost` or an AI Studio URL in application requests.
- The app is PWA/offline aware. New cacheable endpoints need an explicit caching/privacy decision in `vite.config.ts`; do not cache authenticated or sensitive user-specific responses by default.
- Treat `dist/`, `android/app/src/main/assets/public/`, and `ios/App/App/public/` as generated Capacitor output. Change source and configuration, then synchronize them with the Cap commands when the task requires native artifacts.
- Keep the five-button mobile navigation and the voice/visual/write/file capture flows coherent across web and native layouts.

## Tests and validation

- Install dependencies with `npm install` and use the repository's npm scripts; the checked-in lockfile is `package-lock.json`.
- Run `npm run lint` for TypeScript validation.
- Run `npm run build` for Vite production validation.
- Run focused unit tests for affected core behavior:
  - `npm run test:vault` for vault crypto and secret-policy changes.
  - `npm run test:memory` for memory consent/authorization changes.
  - `npx tsx --test src/tests/<file>.test.ts` for another focused test file.
- Add or update `node:test` tests under `src/tests/` for security, authorization, memory, crypto, or state-machine behavior. Test externally observable decisions and failure cases rather than implementation constants.
- For schema changes, validate both the TypeScript schema and at least the migration path appropriate to the deployment. Do not run destructive database resets or production migrations unless explicitly requested.
- For Capacitor changes, use `npm run cap:build` and then test the affected native project. Do not claim native behavior is verified from a web-only build.
- Before finishing, run the smallest relevant lint, test, and build commands, and report any checks that could not run.

## Change discipline

- Keep edits surgical and preserve in-progress work. Do not rewrite generated platform projects, broad UI structure, or historical agent versions when a focused source change is sufficient.
- Update directly related documentation when commands, architecture, environment variables, security policy, or agent contracts change.
- Specialist-agent behavior is versioned. Never silently expand permissions or consent, and never modify a released snapshot under `13_EVOLUTION/versions/`; add a new version and migration notes for material behavior changes.
