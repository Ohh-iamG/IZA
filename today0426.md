# IZA LIFE — Current State Overview

IZA now has a broad working foundation across capture, memory, recall, voice, relationships, privacy, offline use, and mobile deployment. Rather than adding new features, the next phase prioritizes consolidation, security hardening, test coverage, and persistent continuity.

---

## Core Product & Navigation

* **Interface:** Calm, mobile-first personal AI interface with main themes, styling, and application orchestration in `App.tsx`.
* **Permanent Five-Button Navigation:**
  1. Home / IZA
  2. Recall
  3. Capture
  4. People
  5. Me

---

## Capture & Memory

* **Capture Channels:**
  * Voice conversation and Gemini Live audio, plus a voice/text fallback mode.
  * Visual/image capture with OCR, written notes and thoughts, audio transcription, PDF/document ingestion, and direct attachment handling.
  * Offline memory queue with later synchronization.
* **Storage & Search:** PostgreSQL memories with user ownership, `pgvector` embeddings for semantic recall, text search, and universal search.
* **Organization & Lifecycle:** Daily grouped memories, moment summaries, salience, pinning, archive state, batch memory ingestion, memory enrichment, query-based deletion, and full user purge.
* **Entities & Continuity:** People/entity extraction, relationship links, entity timelines, date grouping and continuity logic, memory consent/confidence engine, and `"Then ≠ now"` temporal rules.
* **Vault:** AES-GCM vault encryption and secret-policy helpers.

---

## Voice, Relationships & Daily Awareness

* **Voice Personality:**
  * Natural conversational voice specification, anti-robot instructions, dynamic response length, and emotional calibration.
  * Repetition tracking, natural phrasing validation/refinement, relationship-stage and long-horizon language configuration, and voice preview.
  * Gemini TTS, real-time Live integration, lower-cost sovereign fallback responses, and proactive-interaction rules with dismissal handling.
* **People & Relationships:**
  * People screen, relationship timelines, entity drawer, and spatial relationship landscape.
  * Family, Friends, Care, and Work circles.
  * Contact and check-in storage, commitment CRUD (creation, updating, listing, deletion), and relationship maturity and continuity modules.
* **Home & Awareness:**
  * Dynamic daily pulse, time-aware greeting, and relationship state.
  * Open commitments, recent moments, ritual pulse and completion, proactive-evaluation endpoint, and system sovereignty/status display.

---

## Knowledge, Security & Mobile

* **Knowledge:**
  * PDF, text, and Word-document extraction, plus structured and batch ingestion.
  * Knowledge library with source citations, core-document feeding, and document-group deletion.
  * Web-page scraping and summarization, backed by Gemini file, cache, embedding, token-count, search, and batch APIs.
* **Security & Privacy:**
  * Firebase authentication, bearer-token-backed API helper, and server-side authenticated `/api` routes.
  * User-scoped data model, Drizzle/PostgreSQL schema, RLS migration work, and Firestore security rules.
  * AES-GCM vault encryption, encrypted vault import/export, vault isolation from vector embeddings and prompts, and per-user data purge.
  * Upload restrictions, SSRF controls, medical disclaimer, and privacy and terms pages.
* **PWA & Native:**
  * Installable PWA with service worker, offline indicator, and push subscription, unsubscribe, and testing.
  * Capacitor 8 Android and iOS projects with camera and microphone support, native API-base configuration, RevenueCat purchase integration, and push notifications/app permissions.

---

## Backend, Agents & Infrastructure

* **Backend:**
  * Express API with more than 60 REST routes in `server.ts` and a WebSocket `/live` voice channel.
  * Gemini model fallback, PostgreSQL connection handling, API usage recording and cost dashboard, user tiers and request rate limits, and VAPID public key/push infrastructure.
* **Specialist Agents & Evolution:**
  * Filing Agent foundation, versioned `agent.json` manifest, and specialist-agent architecture standard.
  * Seven responsibility horizons, permission/consent/migration boundaries, and IZA evolution studio with horizons and language configuration.
* **Developer Infrastructure:**
  * React 19, TypeScript, Vite, Tailwind CSS, and Motion.
  * Node tests for vault and memory consent, TypeScript validation command, production build, Capacitor build/sync commands, PostgreSQL/Drizzle migrations, GitHub Actions Node workflow, and repository-wide Copilot instructions in `.github/copilot-instructions.md`.

---

## Priority Backlog (Unfinished Work)

1. **Consolidation & Persistence:** Consolidate competing voice and memory implementations, persist repetition profiles per authenticated user, and commit/integrate uncommitted voice, continuity, documentation, and Supabase work.
2. **Auth & Schema Hardening:** Fully connect the authorization pipeline to database metadata, remove legacy fallback/auth weaknesses, and synchronize all schema and migration surfaces.
3. **Testing & Agents:** Expand automated tests for live voice, consent, tenancy, and routes, and deploy the specialist Filing Agent beyond its initial structure.
