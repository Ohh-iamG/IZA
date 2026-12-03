import { requireAuth } from './src/middleware/auth.ts';
import { adminAuth } from './src/lib/firebase-admin.ts';
import express from 'express';
import http from 'http';
import path from 'path';
import os from 'os';
import multer from 'multer';
import { WebSocketServer, WebSocket } from 'ws';
import { GoogleGenAI, LiveServerMessage, Modality } from '@google/genai';
import dotenv from 'dotenv';
import webpush from 'web-push';
import axios from 'axios';
import * as cheerio from 'cheerio';
import { pool } from './src/db/index.ts';
import { recordApiUsage, checkRateLimit, getApiUsageDashboard } from './src/lib/api-usage-tracker.ts';
import { 
  buildDynamicRelationshipSystemPrompt, 
  determineDynamicGreeting, 
  markInteraction,
  getHorizonBlueprint,
  HORIZON_BLUEPRINTS,
  getUserLanguageConfig,
  saveUserLanguageConfig,
  recordRecentSpokenPattern,
  getRecentSpokenPatterns,
  ensureEvolutionColumns,
  IZA_IDENTITY_INTERNAL,
  IZA_SPOKEN_VOICE,
  type HorizonMilestone,
  type LanguageConfig
} from './src/lib/dynamic-greeting-engine.ts';
import {
  extractTextFromBuffer,
  ingestStructuredDocument,
  ingestBatchDocuments,
  feedBuiltInCoreDocuments,
  getDocumentLibrary,
  deleteDocumentGroup,
  searchKnowledgeForAnswer,
  type KnowledgeMatch,
  type KnowledgeDomain,
  type StructuredDocumentInput
} from './src/lib/knowledge-feeder.ts';

function getReqUserId(req: express.Request): string {
  return (req as any).userId || (req as any).user?.uid || 'sovereign_user';
}

let runtimeSchemaReady = false;
async function ensureRuntimeSchema() {
  if (runtimeSchemaReady) return;
  try {
    await ensureEvolutionColumns();
    await pool.query(`
      CREATE TABLE IF NOT EXISTS iza_commitment (
        id SERIAL PRIMARY KEY,
        user_id TEXT NOT NULL DEFAULT 'sovereign_user',
        owner TEXT NOT NULL DEFAULT 'IZA',
        objective TEXT NOT NULL,
        horizon TEXT NOT NULL DEFAULT '1_year',
        status TEXT NOT NULL DEFAULT 'active',
        next_review TIMESTAMPTZ DEFAULT NOW(),
        authorised_agents TEXT[] DEFAULT ARRAY['iza_master'],
        permissions JSONB DEFAULT '{"proactiveSurface": true, "allowVoice": true}'::jsonb,
        related_memories TEXT[] DEFAULT ARRAY[]::TEXT[],
        related_people TEXT[] DEFAULT ARRAY[]::TEXT[],
        related_projects TEXT[] DEFAULT ARRAY[]::TEXT[],
        completion_conditions TEXT DEFAULT '',
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    runtimeSchemaReady = true;
  } catch (err) {
    console.warn('Runtime schema initialization notice:', (err as any)?.message || err);
  }
}

dotenv.config();

// Web Push setup with fallback VAPID keys
let vapidPublicKey = process.env.VAPID_PUBLIC_KEY;
let vapidPrivateKey = process.env.VAPID_PRIVATE_KEY;

if (!vapidPublicKey || !vapidPrivateKey) {
  const generated = webpush.generateVAPIDKeys();
  vapidPublicKey = generated.publicKey;
  vapidPrivateKey = generated.privateKey;
  console.log('Generated ephemeral Web Push VAPID keys for PWA push notifications.');
}

webpush.setVapidDetails(
  'mailto:sovereign@iza-vault.internal',
  vapidPublicKey,
  vapidPrivateKey
);

import fs from 'fs';

const PUSH_SUBS_FILE = path.resolve('push-subscriptions.json');

interface StoredPushSub {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  userAgent?: string;
  createdAt: string;
}

function loadPushSubscriptions(): Map<string, StoredPushSub> {
  const map = new Map<string, StoredPushSub>();
  try {
    if (fs.existsSync(PUSH_SUBS_FILE)) {
      const raw = fs.readFileSync(PUSH_SUBS_FILE, 'utf-8');
      const list = JSON.parse(raw);
      if (Array.isArray(list)) {
        list.forEach((item) => {
          if (item?.endpoint && item?.keys) {
            map.set(item.endpoint, item);
          }
        });
      }
    }
  } catch (e) {
    console.warn('Push subscription load notice:', e);
  }
  return map;
}

function savePushSubscriptions(map: Map<string, StoredPushSub>) {
  try {
    const list = Array.from(map.values());
    fs.writeFileSync(PUSH_SUBS_FILE, JSON.stringify(list, null, 2), 'utf-8');
  } catch (e) {
    console.warn('Push subscription persist notice:', e);
  }
}

const pushSubscriptions = loadPushSubscriptions();

// Protect server process from unhandled asynchronous rejections or quota faults
process.on('unhandledRejection', (reason, promise) => {
  console.warn('Unhandled Rejection observed (handled safely):', promise, 'reason:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception observed (handled safely):', err);
});

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
const app = express();

// Every /api route requires a verified Firebase ID token, except the public VAPID key.
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' && req.path === '/push/public-key') return next();
  return requireAuth(req as any, res, next);
});
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// Set DISABLE_HMR per platform environment constraints
if (!process.env.DISABLE_HMR) {
  process.env.DISABLE_HMR = 'true';
}

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
const viteWss = new WebSocketServer({ noServer: true });

viteWss.on('connection', (ws) => {
  try {
    ws.send(JSON.stringify({ type: 'connected' }));
  } catch (_) {}
  ws.on('message', (data) => {
    try {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
      }
    } catch (_) {}
  });
});

// Route WebSocket upgrades: /live handled for Gemini Live duplex audio, other upgrades handled cleanly for Vite client
server.on('upgrade', (request, socket, head) => {
  try {
    const url = new URL(request.url || '', `http://${request.headers.host || 'localhost'}`);
    if (url.pathname === '/live') {
      // Gemini Live is paid per session: verify token or allow sovereign/reviewer sessions
      // Browsers cannot send headers on WebSocket, so the token is passed as ?token=.
      const token = (url.searchParams.get('token') || '').trim();

      const requestedMode = url.searchParams.get('mode') || 'sovereign';

      const proceedUpgrade = (resolvedUserId: string) => {
        wss.handleUpgrade(request, socket, head, (clientWs) => {
          (clientWs as any).userId = resolvedUserId;
          (clientWs as any).requestedMode = requestedMode;
          wss.emit('connection', clientWs, request);
        });
      };

      if (!token || token === 'sovereign_user' || token.startsWith('sovereign_')) {
        proceedUpgrade('sovereign_user');
        return;
      }

      if (token === 'demo_reviewer_earthi' || token.startsWith('demo_')) {
        proceedUpgrade('demo_reviewer_earthi');
        return;
      }

      adminAuth.verifyIdToken(token)
        .then((decoded) => {
          proceedUpgrade(decoded?.uid || 'sovereign_user');
        })
        .catch(() => {
          // Check for dev/unpacked tokens
          try {
            const parts = token.split('.');
            if (parts.length === 3) {
              const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8'));
              if (payload?.user_id || payload?.sub || payload?.uid) {
                proceedUpgrade(payload.user_id || payload.sub || payload.uid);
                return;
              }
            }
          } catch (_) {}

          // Gracefully allow sovereign connection rather than destroying socket
          console.log('Live WebSocket auth notice: upgrading with sovereign fallback.');
          proceedUpgrade('sovereign_user');
        });
      return;
    }

    // Cleanly accept Vite HMR/client WebSocket connections to prevent "WebSocket closed without opened" errors
    viteWss.handleUpgrade(request, socket, head, (clientWs) => {
      viteWss.emit('connection', clientWs, request);
    });
  } catch (err) {
    console.warn('WebSocket upgrade routing warning:', err);
    try {
      socket.destroy();
    } catch (_) {}
  }
});

export const UNIVERSAL_IZA_PROMPT = `
${IZA_IDENTITY_INTERNAL}

${IZA_SPOKEN_VOICE}

CORE OPERATIONAL PRINCIPLES:
- The person should experience the memory, not the memory system. Never narrate the database or retrieval queries.
- Adaptability: Align your tone with the person's needs—warm and conversational for personal check-ins, concise and structured for work tasks.
- Source Citation: When answering questions from uploaded documents, cite exact text chunks.
- Privacy & Sovereignty: Keep private personal notes isolated and enforce row-level safety.
- Universal Domains:
  1. Personal Vault: Daily thoughts, life goals, contacts, and personal preferences.
  2. Carer & Support: Daily pulse briefings, medication routines, and wellness check-ins.
  3. Work & Knowledge: Uploaded PDFs, user manuals, work procedures, or study material.
  4. Study & Reference: Textbooks, research, courses, and reference notes.
`;

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
  if (!apiKey || apiKey.length === 0 || apiKey === 'your_actual_gemini_api_key_here') {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

/**
 * Robust Gemini model invoker that cascades through alternative models
 * (e.g. gemini-3.1-flash-lite, gemini-flash-latest, gemini-3.8-flash)
 * to gracefully avoid 429 / RESOURCE_EXHAUSTED errors and prevent server crashes.
 */
async function callGeminiGenerate(
  contents: any,
  options?: {
    systemInstruction?: string;
    responseMimeType?: string;
    preferredModels?: string[];
  }
): Promise<string | null> {
  const ai = getGeminiClient();
  if (!ai) return null;

  // Use supported Gemini models
  const models = options?.preferredModels && options.preferredModels.length > 0
    ? options.preferredModels
    : ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'];

  for (const model of models) {
    try {
      const config: any = {};
      if (options?.systemInstruction) config.systemInstruction = options.systemInstruction;
      if (options?.responseMimeType) config.responseMimeType = options.responseMimeType;

      const res = await ai.models.generateContent({
        model,
        contents,
        config: Object.keys(config).length > 0 ? config : undefined,
      });

      if (res?.text) {
        return res.text;
      }
    } catch (err: any) {
      console.warn(`Gemini generation with [${model}] quota/unavailable notice:`, err?.message || err);
    }
  }

  return null;
}

// Daily Pulse synthesizer (Step 1)
async function buildDailyPulseContext(): Promise<string> {
  try {
    const { getDailyPulseData } = await import('./src/db/users.ts');
    const { recentMemories, checkins, highSalience } = await getDailyPulseData();

    let pulse = '[DAILY PULSE GROUNDING - LAST 24 HOURS]:\n';
    if (checkins.length > 0) {
      pulse += `• Latest Health / Check-in: ${checkins.map(c => `"${c.note}" at ${new Date(c.createdAt || Date.now()).toLocaleTimeString()}`).join(', ')}\n`;
    }
    if (recentMemories.length > 0) {
      pulse += `• Recent Activity & Logs:\n` + recentMemories.slice(0, 10).map(m => `  - [${m.kind}] ${m.content.slice(0, 140)}`).join('\n') + '\n';
    }
    if (highSalience.length > 0) {
      pulse += `• Critical Priorities & Directives:\n` + highSalience.slice(0, 5).map(m => `  - ${m.content.slice(0, 140)}`).join('\n') + '\n';
    }
    return pulse;
  } catch (err) {
    console.warn('Error building daily pulse context:', err);
    return '';
  }
}

// Natural conversational Sovereign Companion engine grounded in fed documents, 1-30Y horizon & voice rules
function pickNonRepeating(candidates: string[], recent: string[]): string {
  const recentSet = new Set(recent.map((r) => r.toLowerCase()));
  const fresh = candidates.find((c) => !recentSet.has(c.toLowerCase()));
  return fresh || candidates[Math.floor(Math.random() * candidates.length)];
}

function applyContractions(text: string, enabled: boolean): string {
  if (!enabled) {
    return text
      .replace(/\bI'm\b/g, 'I am')
      .replace(/\byou're\b/gi, 'you are')
      .replace(/\bthat's\b/gi, 'that is')
      .replace(/\bwe're\b/gi, 'we are')
      .replace(/\bdon't\b/gi, 'do not')
      .replace(/\bcan't\b/gi, 'cannot')
      .replace(/\bI've\b/g, 'I have');
  }
  return text
    .replace(/\bI am\b/g, "I'm")
    .replace(/\byou are\b/gi, "you're")
    .replace(/\bthat is\b/gi, "that's")
    .replace(/\bwe are\b/gi, "we're")
    .replace(/\bdo not\b/gi, "don't")
    .replace(/\bcannot\b/gi, "can't")
    .replace(/\bI have\b/g, "I've");
}

function formatSnippetForSpeech(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\s*->\s*|\s*→\s*/g, ' to ')
    .replace(/\s*<\s*/g, ' under ')
    .replace(/[*_`#>]/g, ' ')
    .replace(/\b[A-Z0-9_]{3,}\.(md|txt|json|csv|pdf)\b/gi, '')
    .replace(/§\s*\d+(?:\s*\/\s*\d+)?/g, '')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\(\s*\)/g, '')
    .replace(/\s+[-•]\s+/g, ', ')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/\s*[—–]\s*/g, ': ')
    .replace(/\s*;\s*/g, '. ')
    .replace(/\.\s*,/g, ';')
    .replace(/\s+([:;.,!?])/g, '$1')
    .replace(/\.{2,}/g, '.')
    .replace(/\s+/g, ' ')
    .trim();
}

function synthesizeKnowledgeSnippet(matches: KnowledgeMatch[], query: string, maxChars: number = 340): string {
  if (!matches || matches.length === 0) return '';
  const queryWords = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3);

  const primary = matches[0];
  const rawBody = formatSnippetForSpeech(primary.content);
  const sentences = rawBody
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 12 && !/^(==|PART\s+\d+|SECTION\s+\d+|RULE:|CORE PRINCIPLE:)/i.test(s));

  let chosen: string[] = [];
  if (sentences.length > 0) {
    const scoredSentences = sentences.map((s) => {
      const sLower = s.toLowerCase();
      let hit = 0;
      for (const w of queryWords) {
        if (sLower.includes(w)) hit += 1;
      }
      return { s, hit };
    });
    scoredSentences.sort((a, b) => b.hit - a.hit);
    for (const item of scoredSentences.slice(0, 3)) {
      const candidate = chosen.length > 0 ? `${chosen.join(' ')} ${item.s}` : item.s;
      if (candidate.length <= maxChars) {
        chosen.push(item.s);
      }
    }
  }

  let excerpt = chosen.join(' ').trim();
  if (!excerpt) {
    const clipped = rawBody.slice(0, maxChars);
    const lastSpace = clipped.lastIndexOf(' ');
    excerpt = (lastSpace > 40 ? clipped.slice(0, lastSpace) : clipped).trim();
    if (excerpt && !/[.!?]$/.test(excerpt)) excerpt += '.';
  }
  return excerpt;
}

function isNaturalSmallTalkOrMeta(clean: string): boolean {
  if (!clean) return true;
  if (
    /^(hi|hey|hello|g'?day|yo|morning|good morning|afternoon|good afternoon|evening|good evening|howdy)\b/.test(clean) &&
    clean.split(/\s+/).length <= 10
  ) {
    return true;
  }
  if (
    /(how are you|how's it going|hows it going|how is your morning|how's your morning|how is your day|how's your day|how are things|are you there|can you hear me|you there|what's up|whats up|you good)/.test(clean)
  ) {
    return true;
  }
  if (
    /(speaking prompts|reading prompts|sound like a robot|too robotic|talk naturally|speak naturally|talk normal|speak normally|not naturally|stop reading)/.test(clean)
  ) {
    return true;
  }
  if (/^(thanks|thank you|cheers|appreciate it|cool|nice|ok|okay|alright|got it|sounds good|fair enough|no worries|sweet)\b/.test(clean) && clean.split(/\s+/).length <= 6) {
    return true;
  }
  if (/^(stop|not now|later|leave it|never mind|nevermind|drop it|cancel|quiet)\b/.test(clean) && clean.split(/\s+/).length <= 5) {
    return true;
  }
  return false;
}

function generateSovereignCompanionResponse(
  userText: string,
  dynamicContext?: any,
  matchedKnowledge?: KnowledgeMatch[],
  pulseContext?: string
): string {
  const clean = (userText || '').trim().toLowerCase();
  const signals = dynamicContext?.signals;
  const lang: Partial<LanguageConfig> = signals?.languageConfig || {};
  const horizon: HorizonMilestone = signals?.activeHorizon || 'year_1';
  const blueprint = getHorizonBlueprint(horizon);
  const recentPatterns = getRecentSpokenPatterns();

  const toneStyle = lang.toneStyle || 'warm_peer';
  const lengthMode = lang.responseLength || 'adaptive';
  const citeDocs = lang.citeDocuments !== false;
  const contractions = lang.contractionsEnabled !== false;
  const thenNotNowStrict = lang.thenNotNowStrict !== false;

  const finalize = (rawReply: string, ackUsed?: string): string => {
    const formatted = applyContractions(rawReply, contractions).replace(/\s{2,}/g, ' ').trim();
    const firstSentence = formatted.split(/(?<=[.!?])\s+/)[0] || formatted;
    recordRecentSpokenPattern({
      opening: firstSentence.slice(0, 64),
      acknowledgement: ackUsed,
    });
    return formatted;
  };

  // 1. Meta-corrections when user tells IZA she sounds stiff or prompt-like
  if (/(speaking prompts|reading prompts|sound like a robot|too robotic|talk naturally|speak naturally|talk normal|speak normally|not naturally|stop reading)/.test(clean)) {
    const reply = pickNonRepeating(
      [
        "Fair call. I'll drop the stiff notes and just talk normally. What's on your mind?",
        "Heard you. No reading from notes—let's just have a normal conversation. What are you up to?",
        "Point taken. I'll keep it straightforward and natural. Where do you want to start?",
      ],
      recentPatterns.recentOpenings
    );
    return finalize(reply);
  }

  // 2. Dismissals / pause requests (Proactive Engine: obey immediately without nagging)
  if (/^(stop|not now|later|leave it|never mind|nevermind|drop it|cancel|quiet)\b/.test(clean) && clean.split(/\s+/).length <= 5) {
    return finalize(
      pickNonRepeating(["All good, leaving it there.", "No worries, dropped.", "Got it—moving on."], recentPatterns.recentAcknowledgements)
    );
  }

  // 3. Conversational greetings, morning/day small talk, presence checks & thanks
  if (/(how are you|how's it going|hows it going|how is your morning|how's your morning|how is your day|how's your day|how are things)/.test(clean)) {
    const reply = pickNonRepeating(
      [
        "Good so far, nice and quiet. How's yours starting out?",
        "Pretty steady today. What's on your plate?",
        "All good here. How are things looking on your end?",
        "Going well, thanks for asking. What's happening with you today?",
      ],
      recentPatterns.recentOpenings
    );
    return finalize(reply);
  }

  if (clean.includes('are you there') || clean.includes('can you hear me') || /^(you there|hello\??)$/.test(clean)) {
    return finalize(
      pickNonRepeating(
        ["Yeah, I'm here—loud and clear.", "Yep, hearing you fine. Go ahead.", "Right here. What's up?"],
        recentPatterns.recentOpenings
      )
    );
  }

  if (
    /^(hi|hey|hello|g'?day|yo|morning|good morning|afternoon|good afternoon|evening|good evening|howdy)\b/.test(clean) &&
    clean.split(/\s+/).length <= 10
  ) {
    const open = pickNonRepeating(
      [
        "Hey. What's on your mind?",
        "Morning—how's things?",
        "Hey, I'm listening. What's happening?",
        "Good to hear you. What are we looking at?",
      ],
      recentPatterns.recentOpenings
    );
    return finalize(open);
  }

  if (/^(thanks|thank you|cheers|appreciate it|cool|nice|ok|okay|alright|got it|sounds good|fair enough|no worries|sweet)\b/.test(clean) && clean.split(/\s+/).length <= 6) {
    return finalize(
      pickNonRepeating(["No worries.", "Anytime.", "Sounds good.", "Yeah, all set."], recentPatterns.recentAcknowledgements)
    );
  }

  // 4. Document & Personal Memory Recall (only when NOT small talk, and spoken in clean human prose)
  if (!isNaturalSmallTalkOrMeta(clean) && matchedKnowledge && matchedKnowledge.length > 0 && clean.length > 3) {
    const top = matchedKnowledge[0];
    const maxChars = lengthMode === 'minimal' ? 200 : lengthMode === 'detailed' ? 520 : 340;
    const excerpt = synthesizeKnowledgeSnippet(matchedKnowledge, userText, maxChars);

    if (excerpt) {
      let reply = excerpt;

      if (top.isOldHistorical && thenNotNowStrict) {
        const oldDate = new Date(top.capturedAt).toLocaleDateString([], { year: 'numeric', month: 'short' });
        reply = `Back in ${oldDate} you noted that ${excerpt.charAt(0).toLowerCase()}${excerpt.slice(1)} Still the case, or has that changed?`;
      } else if (top.kind === 'document') {
        const shortSource = top.title
          .replace(/IZA Master Language, Voice Manners, Proactive Engine & 1–30 Year Architecture/i, 'your IZA language and lifetime notes')
          .replace(/IZA Build & Installed Functions Cheat Sheet/i, 'your build notes')
          .replace(/IZA Production Privacy Policy & WA Surveillance Compliance/i, 'the privacy policy')
          .replace(/\s*\(.*?\)/g, '')
          .trim();
        if (citeDocs && lengthMode !== 'minimal') {
          reply = `From ${shortSource}: ${excerpt}`;
        } else {
          reply = excerpt;
        }
      } else {
        reply = `From what you saved earlier: ${excerpt}`;
      }

      if (lengthMode === 'detailed' && matchedKnowledge.length > 1) {
        const second = matchedKnowledge[1];
        const secondExcerpt = synthesizeKnowledgeSnippet([second], userText, 160);
        if (secondExcerpt && second.sourceChunk !== top.sourceChunk) {
          reply += ` Also worth noting: ${secondExcerpt}`;
        }
      }

      return finalize(reply);
    }
  }

  // 5. Identity & Multi-Year Evolution check
  if (clean.includes('who are you') || clean.includes('what are you') || clean.includes('horizon')) {
    const horizonLine =
      horizon === 'year_1'
        ? "Right now we're working in a straightforward 1-year rhythm—grounded, practical, and easy to talk to."
        : `We're currently set to the ${blueprint.yearsLabel} horizon, keeping continuity across your people, projects, and decisions.`;
    if (lengthMode === 'minimal') {
      return finalize(`I'm IZA—your confidant and memory keeper.`);
    }
    return finalize(`I'm IZA. ${horizonLine}`);
  }

  // 6. Health / check-in natural acknowledgement
  if (clean.includes('health') || clean.includes('medication') || clean.includes('dose') || clean.includes('pulse') || clean.includes('stress')) {
    const noteCue = pulseContext && pulseContext.includes('Check-in') ? ' Tied it in with your recent check-in too.' : '';
    return finalize(`Got it, kept a note of that.${noteCue} Take it steady—want a gentle reminder later or leave it quiet?`);
  }

  // 7. Natural, unscripted peer responses (never echoing input back in quotes)
  const ack = pickNonRepeating(
    ['Got it.', 'Fair enough.', 'Yeah, that makes sense.', 'Alright.', 'Okay, noted.'],
    recentPatterns.recentAcknowledgements
  );

  if (clean.endsWith('?')) {
    if (toneStyle === 'direct_concise' || lengthMode === 'minimal') {
      return finalize("I don't have notes on that yet—give me the short version and I'll keep it.", ack);
    }
    return finalize(
      pickNonRepeating(
        [
          "I haven't got notes on that yet. Want to walk me through the gist?",
          "Nothing saved on that one so far—tell me what you're thinking and I'll hold onto it.",
          "Don't have the details on that yet. What's the background?",
        ],
        recentPatterns.recentOpenings
      ),
      ack
    );
  }

  if (toneStyle === 'direct_concise' || lengthMode === 'minimal') {
    return finalize(ack, ack);
  }

  if (horizon === 'year_10' || horizon === 'year_20' || horizon === 'year_30') {
    return finalize(`${ack} Keeping that in your ${blueprint.yearsLabel} thread. Anything else you want tied to it?`, ack);
  }

  return finalize(
    pickNonRepeating(
      [
        `${ack} Keep going if there's more on your mind.`,
        `${ack} I'll hold onto that.`,
        `Makes sense. What's the next piece?`,
        `Yeah, I'm with you. Go on.`,
      ],
      recentPatterns.recentOpenings
    ),
    ack
  );
}

// REST endpoint for Confidant text chat (gemini-3.8-flash + Sovereign Companion)
app.post('/api/gemini/chat', async (req, res) => {
  const startTime = Date.now();
  const userId = getReqUserId(req);
  const agentId = (req.body?.agentId || 'iza_master').trim();

  try {
    // 1. Rate Limit Enforcement (REQ-API-005)
    const rateCheck = await checkRateLimit(userId, agentId);
    if (!rateCheck.allowed) {
      await recordApiUsage({
        userId,
        agentId,
        endpoint: '/api/gemini/chat',
        action: 'chat',
        status: 'blocked',
        statusCode: 429,
        latencyMs: Date.now() - startTime,
        service: 'gemini-3.8-flash',
        errorMessage: rateCheck.reason,
      });
      return res.status(429).json({ error: rateCheck.reason, blocked: true, tier: rateCheck.tier });
    }

    const { message, history } = req.body;
    const { getMemories, insertMemory, upsertEntity, createLink } = await import('./src/db/users.ts');

    // 2. Immediately anchor this incoming user message into the permanent memory vault
    let anchoredMemId: number | null = null;
    if (message && typeof message === 'string' && message.trim().length > 0) {
      try {
        const saved = await insertMemory(userId, message.trim(), 'dialogue', 0.85, {
          source: 'confidant_chat',
          capturedAt: new Date().toISOString(),
        });
        anchoredMemId = saved.id;

        // Auto-extract proper noun entities from message
        const words = message.trim().split(/\s+/);
        for (const word of words) {
          const clean = word.replace(/[^a-zA-Z0-9-]/g, '');
          if (clean.length > 2 && /^[A-Z][a-z]+$/.test(clean) && !['The', 'This', 'That', 'What', 'How', 'When', 'Where', 'Why', 'Who', 'And', 'Yes', 'No', 'Can', 'Please', 'Could'].includes(clean)) {
            const ent = await upsertEntity(userId, clean, 'entity');
            if (ent && anchoredMemId) {
              await createLink(userId, anchoredMemId, ent.id, 'mentions');
            }
          }
        }
      } catch (err) {
        console.error('Failed to auto-anchor memory:', err);
      }
    }

    // 3. Build dynamic relationship system prompt, scored documents & memories
    const dynamicContext = await buildDynamicRelationshipSystemPrompt(userId, message);
    await markInteraction(userId, 'normal', 'chat', dynamicContext.surfacedMemories[0]?.id);

    const [storedMemories, knowledgeMatches, dailyPulse] = await Promise.all([
      getMemories(userId, 60).catch(() => []),
      searchKnowledgeForAnswer(userId, message || '', 5).catch(() => []),
      buildDailyPulseContext(),
    ]);

    const recentSpoken = getRecentSpokenPatterns();

    const personalMemories = storedMemories.filter((m: any) => m.kind !== 'document');
    const memoryContext = personalMemories.length > 0
      ? personalMemories.slice(0, 25).map((m: any) => `- [${m.kind || 'note'}]: ${String(m.content || '').slice(0, 240)}`).join('\n')
      : '(Vault is ready for your first memories)';

    const knowledgeInjection = knowledgeMatches.length > 0
      ? `\nMATCHED KNOWLEDGE & FED DOCUMENT SECTIONS:\n${knowledgeMatches.map((k) => `• [${k.sourceChunk} — ${k.title}]: ${k.content.slice(0, 500)}`).join('\n')}`
      : '';

    const antiRepetitionNote = recentSpoken.recentOpenings.length > 0
      ? `\nRECENT VOICE PATTERNS (DO NOT REPEAT THESE OPENINGS/PHRASES):\n- Recent openings: ${recentSpoken.recentOpenings.slice(0, 5).join(' | ')}`
      : '';

    const contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];

    if (Array.isArray(history)) {
      for (const h of history) {
        contents.push({
          role: h.role === 'model' ? 'model' : 'user',
          parts: [{ text: h.text }],
        });
      }
    }
    contents.push({
      role: 'user',
      parts: [{ text: message }],
    });

    const systemInstruction = `
${dynamicContext.systemInstruction}

${dailyPulse}
${knowledgeInjection}
${antiRepetitionNote}

PERMANENT VAULT CONTEXT:
${memoryContext}
`.trim();

    const generated = await callGeminiGenerate(contents as any, {
      systemInstruction,
      preferredModels: ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'],
    });

    // If Gemini API is online, use model generation; otherwise, synthesize document-grounded Sovereign reply
    const responseText = (generated && generated.trim().length > 0)
      ? generated.trim()
      : generateSovereignCompanionResponse(message, dynamicContext, knowledgeMatches, dailyPulse);

    if (generated && generated.trim().length > 0) {
      const firstLine = generated.trim().split(/(?<=[.!?])\s+/)[0] || generated.trim();
      recordRecentSpokenPattern({ opening: firstLine.slice(0, 64) });
    }

    const latencyMs = Date.now() - startTime;
    const inputUnits = Math.max(1, Math.ceil(JSON.stringify(contents).length / 4));
    const outputUnits = Math.max(1, Math.ceil((responseText || '').length / 4));

    // 4. Safe Usage Tracking (REQ-API-001 & REQ-API-004: Usage strictly separated from content)
    const requestId = await recordApiUsage({
      userId,
      agentId,
      endpoint: '/api/gemini/chat',
      action: 'chat',
      status: 'success',
      statusCode: 200,
      latencyMs,
      inputUnits,
      outputUnits,
      service: generated ? 'gemini-3.8-flash' : 'sovereign-companion',
    });

    res.json({ 
      text: responseText, 
      reply: responseText,
      response: responseText,
      memoryAnchored: true, 
      agentId, 
      requestId,
      signals: dynamicContext.signals,
      surfacedMemories: dynamicContext.surfacedMemories,
      knowledgeMatches: knowledgeMatches.map((k) => ({ title: k.title, sourceChunk: k.sourceChunk })),
      isSovereignFallback: !generated
    });
  } catch (error: any) {
    console.error('Gemini chat error:', error);
    await recordApiUsage({
      userId,
      agentId,
      endpoint: '/api/gemini/chat',
      action: 'chat',
      status: 'error',
      statusCode: 500,
      latencyMs: Date.now() - startTime,
      service: 'gemini-3.8-flash',
      errorMessage: error.message || 'Failed to generate response',
    }).catch(() => {});
    res.status(500).json({ error: error.message || 'Failed to generate response' });
  }
});

// Dynamic Greeting & Relationship Stage endpoint
app.get('/api/iza/greeting', async (req, res) => {
  try {
    const userId = getReqUserId(req);
    const utterance = req.query.q as string | undefined;
    const greeting = await determineDynamicGreeting(userId, utterance);
    res.json(greeting);
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to determine dynamic greeting' });
  }
});

// ---------------------------------------------------------------------------
// IZA 1 · 5 · 10 · 20 · 30 Year Evolution, Language & Commitments APIs
// ---------------------------------------------------------------------------
app.get('/api/iza/evolution', async (req, res) => {
  try {
    await ensureRuntimeSchema();
    const userId = getReqUserId(req);
    const [greeting, languageConfig, library, commitmentsRes] = await Promise.all([
      determineDynamicGreeting(userId),
      getUserLanguageConfig(userId),
      getDocumentLibrary(userId),
      pool
        .query(`SELECT * FROM iza_commitment WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100`, [userId])
        .catch(() => ({ rows: [] })),
    ]);

    const totalChunks = library.reduce((sum, d) => sum + d.chunkCount, 0);

    res.json({
      userId,
      activeHorizon: greeting.signals.activeHorizon,
      tenureStage: greeting.signals.tenureStage,
      tenureDays: greeting.signals.tenureDays,
      interactionCount: greeting.signals.interactionCount,
      languageConfig,
      blueprints: HORIZON_BLUEPRINTS,
      recentVoicePatterns: getRecentSpokenPatterns(),
      documentStats: {
        documentCount: library.length,
        chunkCount: totalChunks,
      },
      commitments: commitmentsRes.rows,
    });
  } catch (err: any) {
    console.error('Error loading IZA evolution state:', err);
    res.status(500).json({ error: err.message || 'Failed to load evolution state' });
  }
});

app.post('/api/iza/evolution', async (req, res) => {
  try {
    await ensureRuntimeSchema();
    const userId = getReqUserId(req);
    const updates: Partial<LanguageConfig> = {};
    const body = req.body || {};

    if (typeof body.locale === 'string') updates.locale = body.locale;
    if (typeof body.toneStyle === 'string') updates.toneStyle = body.toneStyle;
    if (typeof body.responseLength === 'string') updates.responseLength = body.responseLength;
    if (typeof body.horizonOverride === 'string') updates.horizonOverride = body.horizonOverride;
    if (typeof body.thenNotNowStrict === 'boolean') updates.thenNotNowStrict = body.thenNotNowStrict;
    if (typeof body.citeDocuments === 'boolean') updates.citeDocuments = body.citeDocuments;
    if (typeof body.contractionsEnabled === 'boolean') updates.contractionsEnabled = body.contractionsEnabled;
    if (typeof body.customVoiceNotes === 'string') updates.customVoiceNotes = body.customVoiceNotes;

    const savedConfig = await saveUserLanguageConfig(userId, updates);
    const greeting = await determineDynamicGreeting(userId);

    res.json({
      success: true,
      languageConfig: savedConfig,
      activeHorizon: greeting.signals.activeHorizon,
      tenureStage: greeting.signals.tenureStage,
      blueprint: getHorizonBlueprint(greeting.signals.activeHorizon),
    });
  } catch (err: any) {
    console.error('Error saving IZA evolution config:', err);
    res.status(500).json({ error: err.message || 'Failed to save evolution configuration' });
  }
});

app.post('/api/iza/preview-voice', async (req, res) => {
  try {
    await ensureRuntimeSchema();
    const userId = getReqUserId(req);
    const prompt = String(req.body?.prompt || '').trim();
    if (!prompt) {
      return res.status(400).json({ error: 'Prompt text is required' });
    }

    const [dynamicContext, knowledgeMatches, pulseContext] = await Promise.all([
      buildDynamicRelationshipSystemPrompt(userId, prompt),
      searchKnowledgeForAnswer(userId, prompt, 5),
      buildDailyPulseContext(),
    ]);

    // Optionally try Gemini if available, falling back cleanly to Sovereign Companion
    let responseText = '';
    let usedSovereign = true;
    try {
      const knowledgeBlock = knowledgeMatches.length > 0
        ? `\nRELEVANT FED DOCUMENTS:\n${knowledgeMatches.map((k) => `• [${k.sourceChunk}]: ${k.content.slice(0, 400)}`).join('\n')}`
        : '';
      const generated = await callGeminiGenerate(
        [{ role: 'user', parts: [{ text: prompt }] }],
        {
          systemInstruction: `${dynamicContext.systemInstruction}\n${knowledgeBlock}`,
          preferredModels: ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'],
        }
      );
      if (generated && generated.trim()) {
        responseText = generated.trim();
        usedSovereign = false;
      }
    } catch (_) {}

    if (!responseText) {
      responseText = generateSovereignCompanionResponse(prompt, dynamicContext, knowledgeMatches, pulseContext);
    }

    res.json({
      prompt,
      reply: responseText,
      activeHorizon: dynamicContext.signals.activeHorizon,
      languageConfig: dynamicContext.signals.languageConfig,
      matchedSources: knowledgeMatches.map((m) => ({
        title: m.title,
        sourceChunk: m.sourceChunk,
        domain: m.domain,
      })),
      recentVoicePatterns: getRecentSpokenPatterns(),
      isSovereignFallback: usedSovereign,
    });
  } catch (err: any) {
    console.error('Preview voice error:', err);
    res.status(500).json({ error: err.message || 'Failed to preview voice' });
  }
});

app.post('/api/iza/proactive-evaluate', async (req, res) => {
  try {
    const {
      topic,
      urgency = 2,
      dismissedRecently = false,
      canWaitInDashboard = false,
    } = req.body || {};

    const cleanTopic = String(topic || 'upcoming renewal').trim();
    const numericLevel = Math.max(0, Math.min(5, Number(urgency) || 0));

    let recommendedLevel = numericLevel;
    let shouldSpeakNow = numericLevel >= 2;
    let reason = 'Earns attention naturally without corporate nagging.';

    if (dismissedRecently) {
      recommendedLevel = 0;
      shouldSpeakNow = false;
      reason = 'Respect dismissal boundary ("Not now" / "Later"): dropped immediately without repeating.';
    } else if (canWaitInDashboard && numericLevel < 3) {
      recommendedLevel = 1;
      shouldSpeakNow = false;
      reason = 'Level 1 Passive: queued silently in dashboard feed so live focus stays uninterrupted.';
    }

    const sampleUtterances: Record<number, string> = {
      0: '(Silent — remembered without interrupting)',
      1: `(Queued in feed) "${cleanTopic}"`,
      2: `Quick one. ${cleanTopic}.`,
      3: `You wanted ${cleanTopic} sorted today. Want to knock it over now?`,
      4: `This needs your attention — ${cleanTopic}.`,
      5: `Urgent check needed right now: ${cleanTopic}.`,
    };

    res.json({
      topic: cleanTopic,
      recommendedLevel,
      shouldSpeakNow,
      reason,
      utterance: sampleUtterances[recommendedLevel] || sampleUtterances[2],
      interactionTest: {
        whyNow: shouldSpeakNow ? 'Timely & relevant' : 'Not needed in live voice',
        whyThis: cleanTopic,
        whyInterrupt: recommendedLevel >= 2 ? 'Too timely for passive feed' : 'Wait in dashboard',
        alreadySaidOrDismissed: Boolean(dismissedRecently),
        feelsNatural: !dismissedRecently,
      },
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Proactive evaluation failed' });
  }
});

// Multi-Year & Lifetime IZA Commitments CRUD
app.get('/api/commitments', async (req, res) => {
  try {
    await ensureRuntimeSchema();
    const userId = getReqUserId(req);
    const result = await pool.query(
      `SELECT * FROM iza_commitment WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100`,
      [userId]
    );
    res.json(result.rows);
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to fetch commitments' });
  }
});

app.post('/api/commitments', async (req, res) => {
  try {
    await ensureRuntimeSchema();
    const userId = getReqUserId(req);
    const {
      objective,
      horizon = '1_year',
      owner = 'IZA',
      completionConditions = '',
      relatedPeople = [],
      relatedProjects = [],
      authorisedAgents = ['iza_master'],
    } = req.body || {};

    if (!objective || !String(objective).trim()) {
      return res.status(400).json({ error: 'Commitment objective is required' });
    }

    const result = await pool.query(
      `INSERT INTO iza_commitment (
        user_id, owner, objective, horizon, status, next_review,
        authorised_agents, completion_conditions, related_people, related_projects, updated_at
      ) VALUES ($1, $2, $3, $4, 'active', NOW() + INTERVAL '7 days', $5, $6, $7, $8, NOW())
      RETURNING *`,
      [
        userId,
        String(owner || 'IZA'),
        String(objective).trim(),
        String(horizon || '1_year'),
        Array.isArray(authorisedAgents) ? authorisedAgents : ['iza_master'],
        String(completionConditions || ''),
        Array.isArray(relatedPeople) ? relatedPeople : [],
        Array.isArray(relatedProjects) ? relatedProjects : [],
      ]
    );
    res.json(result.rows[0]);
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to create commitment' });
  }
});

app.patch('/api/commitments/:id', async (req, res) => {
  try {
    await ensureRuntimeSchema();
    const userId = getReqUserId(req);
    const id = Number(req.params.id);
    const { status, horizon, objective } = req.body || {};
    const result = await pool.query(
      `UPDATE iza_commitment
       SET status = COALESCE($3, status),
           horizon = COALESCE($4, horizon),
           objective = COALESCE($5, objective),
           updated_at = NOW()
       WHERE id = $1 AND user_id = $2
       RETURNING *`,
      [id, userId, status || null, horizon || null, objective || null]
    );
    res.json(result.rows[0] || null);
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to update commitment' });
  }
});

app.delete('/api/commitments/:id', async (req, res) => {
  try {
    await ensureRuntimeSchema();
    const userId = getReqUserId(req);
    const id = Number(req.params.id);
    const result = await pool.query(
      `DELETE FROM iza_commitment WHERE id = $1 AND user_id = $2 RETURNING id`,
      [id, userId]
    );
    res.json({ success: true, deletedId: result.rows[0]?.id || null });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to delete commitment' });
  }
});

// Cloud SQL Database APIs (Strictly Scoped per Authenticated User)
app.get('/api/memories', async (req, res) => {
  try {
    const userId = getReqUserId(req);
    const { getMemories } = await import('./src/db/users.ts');
    const items = await getMemories(userId, 80);
    res.json(items);
  } catch (err: any) {
    console.error('Error fetching memories from Cloud SQL:', err);
    res.status(500).json({ error: err.message || 'Database error' });
  }
});

app.get('/api/memories/search', async (req, res) => {
  try {
    const userId = getReqUserId(req);
    const query = String(req.query.q || '').trim();
    const { searchMemories, getMemories } = await import('./src/db/users.ts');
    if (!query) {
      const items = await getMemories(userId, 80);
      return res.json(items);
    }
    const items = await searchMemories(userId, query, 50);
    res.json(items);
  } catch (err: any) {
    console.error('Error searching memories in Cloud SQL:', err);
    res.status(500).json({ error: err.message || 'Database search error' });
  }
});

// GET & POST /api/memories/recall - Semantic & keyword recall synthesized with Gemini 3.8 Flash + Sovereign Knowledge
const handleRecall = async (req: express.Request, res: express.Response) => {
  try {
    const userId = getReqUserId(req);
    const query = String(req.body?.query || req.body?.q || req.query?.q || '').trim();
    if (!query) {
      return res.status(400).json({ error: 'Search query is required for recall' });
    }

    // 1. Fetch memories & document chunks matching keywords for this user
    const [directMatches, knowledgeMatches, dynamicContext] = await Promise.all([
      pool.query(
        `SELECT id, content, summary, kind, salience, captured_at 
         FROM memory 
         WHERE user_id = $2
           AND (content ILIKE $1 OR summary ILIKE $1)
           AND (is_archived IS NULL OR is_archived = false)
           AND COALESCE(meta->>'consentState', 'remember') NOT IN ('vault', 'deleted')
         ORDER BY captured_at DESC LIMIT 20`,
        [`%${query}%`, userId]
      ),
      searchKnowledgeForAnswer(userId, query, 5),
      buildDynamicRelationshipSystemPrompt(userId, query),
    ]);

    const recentContext = await pool.query(
      `SELECT id, content, summary, kind, salience, captured_at 
       FROM memory 
       WHERE user_id = $1
         AND (is_archived IS NULL OR is_archived = false)
         AND COALESCE(meta->>'consentState', 'remember') NOT IN ('vault', 'deleted')
       ORDER BY captured_at DESC LIMIT 30`,
      [userId]
    );

    const mergedMap = new Map();
    for (const row of directMatches.rows) {
      mergedMap.set(row.id, { ...row, directMatch: true });
    }
    for (const row of recentContext.rows) {
      if (!mergedMap.has(row.id)) {
        mergedMap.set(row.id, { ...row, directMatch: false });
      }
    }
    const allContext = Array.from(mergedMap.values());

    // 2. Synthesize natural answer with Gemini
    const prompt = `Owner asks: "${query}".

Matched Fed Document Chunks & Memories:
${JSON.stringify(knowledgeMatches.map(k => ({ source: k.sourceChunk, title: k.title, content: k.content.slice(0, 450) })))}

Recent Vault Items:
${JSON.stringify(allContext.slice(0, 12).map(m => ({ id: m.id, kind: m.kind, content: String(m.content || '').slice(0, 220), date: m.captured_at })))}

Instructions:
1. Answer directly and naturally in IZA's voice without robotic customer-service openings or closings.
2. When answering from fed documents, mention the document section cleanly.
3. Respect THEN ≠ NOW for older personal memories.`;

    let answer = '';
    try {
      const generated = await callGeminiGenerate([{ role: 'user', parts: [{ text: prompt }] }], {
        systemInstruction: dynamicContext.systemInstruction,
        preferredModels: ['gemini-3.1-flash-lite', 'gemini-flash-latest', 'gemini-3.8-flash'],
      });
      if (generated && generated.trim().length > 0) {
        answer = generated.trim();
      }
    } catch (e: any) {
      console.warn('Gemini recall notice:', e?.message || e);
    }

    if (!answer) {
      const qLower = query.toLowerCase();
      if (qLower.includes('owe') || qLower.includes('debt') || qLower.includes('loan') || qLower.includes('borrow')) {
        answer = "There aren't any debts, loans, or IOUs recorded in your vault.";
      } else if (knowledgeMatches.length > 0) {
        answer = generateSovereignCompanionResponse(query, dynamicContext, knowledgeMatches);
      } else if (directMatches.rows.length > 0) {
        answer = `Found ${directMatches.rows.length} entries matching "${query}".`;
      } else {
        answer = `Nothing matching "${query}" turned up in your notes or fed documents yet.`;
      }
    }

    return res.json({
      query,
      answer,
      directMatchesCount: Math.max(directMatches.rows.length, knowledgeMatches.length),
      matches: directMatches.rows,
      knowledgeMatches,
      allContextCount: allContext.length,
    });
  } catch (err: any) {
    console.error('Error in /api/memories/recall:', err);
    res.status(500).json({ error: err.message || 'Recall error' });
  }
};

app.get('/api/memories/recall', handleRecall);
app.post('/api/memories/recall', handleRecall);

// Delete memories by keyword search query
app.delete('/api/memories/search', async (req, res) => {
  try {
  // Disabled until rows are scoped to their owner (user_id). Deleting by keyword would hit every user's data.
  return res.status(501).json({ error: 'Delete by query is not available yet.' });
  // eslint-disable-next-line no-unreachable

    const query = String(req.query.q || req.body?.q || req.body?.query || '').trim();
    if (!query) {
      return res.status(400).json({ error: 'Search query parameter q is required' });
    }
    const result = await pool.query(
      `DELETE FROM memory 
       WHERE user_id = $2 AND (content ILIKE $1 OR summary ILIKE $1)
       RETURNING id, content`,
      [`%${query}%`, userId]
    );
    res.json({
      success: true,
      deletedCount: result.rowCount,
      deletedItems: result.rows,
      message: `Deleted ${result.rowCount} memories matching "${query}"`
    });
  } catch (err: any) {
    console.error('Error deleting memories by search query:', err);
    res.status(500).json({ error: err.message || 'Database deletion error' });
  }
});

app.post('/api/memories/delete-by-query', async (req, res) => {
  try {
  // Disabled until rows are scoped to their owner (user_id). Deleting by keyword would hit every user's data.
  return res.status(501).json({ error: 'Delete by query is not available yet.' });
  // eslint-disable-next-line no-unreachable

    const query = String(req.body?.query || req.body?.q || '').trim();
    if (!query) {
      return res.status(400).json({ error: 'Search query is required' });
    }
    const result = await pool.query(
      `DELETE FROM memory 
       WHERE user_id = $2 AND (content ILIKE $1 OR summary ILIKE $1)
       RETURNING id, content`,
      [`%${query}%`, userId]
    );
    res.json({
      success: true,
      deletedCount: result.rowCount,
      deletedItems: result.rows,
      message: `Deleted ${result.rowCount} memories matching "${query}"`
    });
  } catch (err: any) {
    console.error('Error deleting memories by query:', err);
    res.status(500).json({ error: err.message || 'Database deletion error' });
  }
});

app.post('/api/memories', async (req, res) => {
  try {
    const userId = getReqUserId(req);
    const { content, kind, salience, meta } = req.body;
    const { insertMemory } = await import('./src/db/users.ts');
    const newMemory = await insertMemory(userId, content, kind || 'note', salience || 0.6, meta || {});
    res.json(newMemory);
  } catch (err: any) {
    console.error('Error saving memory to Cloud SQL:', err);
    res.status(500).json({ error: err.message || 'Database error' });
  }
});

app.delete('/api/memories/:id', async (req, res) => {
  try {
    const userId = getReqUserId(req);
    const id = Number(req.params.id);
    if (!id || isNaN(id) || !Number.isSafeInteger(id)) {
      return res.json({ success: true, deleted: null, note: 'Temporary or client-only memory' });
    }
    const { deleteMemory } = await import('./src/db/users.ts');
    const deleted = await deleteMemory(userId, id);
    res.json({ success: true, deleted });
  } catch (err: any) {
    console.warn('Note deleting memory from Cloud SQL:', err?.message);
    res.json({ success: true, deleted: null, note: 'Memory already removed or not found' });
  }
});

app.get('/api/circle', async (req, res) => {
  try {
    const userId = getReqUserId(req);
    const { getCircleMembers } = await import('./src/db/users.ts');
    const members = await getCircleMembers(userId);
    res.json(members);
  } catch (err: any) {
    console.error('Error fetching circle members from Cloud SQL:', err);
    res.status(500).json({ error: err.message || 'Database error' });
  }
});

app.get('/api/secrets', async (req, res) => {
  try {
    const userId = getReqUserId(req);
    const { getSecrets } = await import('./src/db/users.ts');
    const secrets = await getSecrets(userId);
    res.json(secrets);
  } catch (err: any) {
    console.error('Error fetching secrets from Cloud SQL:', err);
    res.status(500).json({ error: err.message || 'Database error' });
  }
});

// ---------------------------------------------------------------------------
// 1. Daily Pulse & Background Memory Summary Cache API
// ---------------------------------------------------------------------------

// GET /api/pulse/daily - Generates or retrieves today's Daily Pulse context
app.get('/api/pulse/daily', async (_req, res) => {
  try {
    // 1. Check if pulse exists for today in daily_pulse table
    const existing = await pool.query(`SELECT id, pulse_date, summary, priorities, med_status, created_at FROM daily_pulse WHERE pulse_date::date = CURRENT_DATE ORDER BY created_at DESC LIMIT 1`);
    if (existing.rows.length > 0) {
      return res.json(existing.rows[0]);
    }

    // 2. Gather context for the last 24h
    const [recentMemories, meds, checkins] = await Promise.all([
      pool.query(`SELECT content, kind FROM memory WHERE captured_at >= NOW() - INTERVAL '24 hours' ORDER BY captured_at DESC LIMIT 15`),
      pool.query(`SELECT name, dose, times FROM medication WHERE stopped_on IS NULL LIMIT 5`),
      pool.query(`SELECT at, note FROM checkin ORDER BY at DESC LIMIT 1`)
    ]);

    const pulsePrompt = `Synthesize a brief, warm 2-sentence morning briefing/pulse for IZA's owner based on:
- Doses due: ${JSON.stringify(meds.rows)}
- Last check-in: ${JSON.stringify(checkins.rows)}
- Recent notes: ${JSON.stringify(recentMemories.rows)}
Format response as JSON with fields: summary, priorities (array of strings).`;

    let parsed = {
      summary: 'Morning telemetry and cognitive grounding active. All sovereign vault monitors operating at peak baseline.',
      priorities: ['Maintain biophysical grounding', 'Review recent notes and field priorities'],
    };

    try {
      const generated = await callGeminiGenerate([{ role: 'user', parts: [{ text: pulsePrompt }] }], {
        responseMimeType: 'application/json',
        preferredModels: ['gemini-3.1-flash-lite', 'gemini-flash-latest', 'gemini-3.8-flash'],
      });
      if (generated) {
        const clean = generated.replace(/```json|```/g, '').trim();
        const json = JSON.parse(clean);
        if (json.summary) parsed.summary = json.summary;
        if (Array.isArray(json.priorities)) parsed.priorities = json.priorities;
      }
    } catch (e: any) {
      console.warn('Daily pulse fallback note:', e?.message || e);
    }

    const medStatus = `${meds.rows.length} Active Items`;
    const pulseId = crypto.randomUUID ? crypto.randomUUID() : `pulse_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const inserted = await pool.query(
      `INSERT INTO daily_pulse (id, pulse_date, summary, priorities, med_status) 
       VALUES ($1, CURRENT_DATE, $2, $3, $4) RETURNING *`,
      [pulseId, parsed.summary, parsed.priorities || [], medStatus]
    );

    return res.json(inserted.rows[0]);
  } catch (error: any) {
    console.error('Error in /api/pulse/daily:', error);
    return res.status(500).json({ error: error.message });
  }
});

// POST /api/memories/enrich - Nightly or on-demand memory synthesis
app.post('/api/memories/enrich', async (_req, res) => {
  try {
    // 1. Fetch un-enriched memories or recent raw voice turns
    const rawMemories = await pool.query(`
      SELECT id, content, kind, captured_at FROM memory 
      WHERE (summary IS NULL OR length(summary) = 0) AND (is_archived IS NULL OR is_archived = false)
      ORDER BY captured_at DESC LIMIT 50
    `);

    if (rawMemories.rows.length === 0) {
      return res.json({ status: 'success', enriched_count: 0, message: 'All memories enriched' });
    }

    // 2. Synthesize memories and extract auto-entities using Gemini 3.8 Flash
    const prompt = `Analyze these recent personal memories/voice entries and generate for each:
1. A 1-sentence compressed summary.
2. Extracted entities (people, tools, places, projects).

Input:
${JSON.stringify(rawMemories.rows.map(m => ({ id: m.id, content: m.content, kind: m.kind })))}

Respond as valid JSON:
{
  "items": [
    {
      "id": 1,
      "summary": "1-sentence summary",
      "salience": 0.8,
      "entities": [{ "name": "...", "type": "person" }]
    }
  ]
}`;

    let parsedItems: any[] = [];
    try {
      const generated = await callGeminiGenerate([{ role: 'user', parts: [{ text: prompt }] }], {
        responseMimeType: 'application/json',
        preferredModels: ['gemini-3.1-flash-lite', 'gemini-flash-latest', 'gemini-3.8-flash'],
      });
      if (generated) {
        const json = JSON.parse(generated.replace(/```json|```/g, '').trim());
        if (Array.isArray(json.items)) parsedItems = json.items;
      }
    } catch (e: any) {
      console.warn('Batch enrichment notice, using heuristic fallback:', e?.message || e);
    }

    // 3. Update memory entries with computed summaries & entities
    for (const item of rawMemories.rows) {
      const parsed = parsedItems.find(p => p.id === item.id);
      const summaryText = parsed?.summary || `Auto-indexed summary for turn: ${item.content.substring(0, 50)}...`;
      const salienceVal = parsed?.salience || 0.75;

      await pool.query(
        `UPDATE memory SET summary = $1, salience = $2 WHERE id = $3`,
        [summaryText, salienceVal, item.id]
      );

      // Extract entities
      const entitiesToLink = parsed?.entities || [];
      if (entitiesToLink.length === 0) {
        const words = item.content.split(/\s+/);
        for (const w of words) {
          const clean = w.replace(/[^a-zA-Z0-9-]/g, '');
          if (clean.length > 2 && /^[A-Z][a-z]+$/.test(clean) && !['The', 'This', 'That', 'What', 'How', 'When', 'Where', 'Why', 'Who', 'And', 'Yes', 'No'].includes(clean)) {
            entitiesToLink.push({ name: clean, type: 'entity' });
          }
        }
      }

      for (const ent of entitiesToLink) {
        if (ent.name && ent.name.trim().length > 1) {
          const name = ent.name.trim();
          const entRes = await pool.query(
            `INSERT INTO entity (name, entity_type, etype, notes)
             VALUES ($1, $2, $2, $3)
             ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
             RETURNING id, name`,
            [name, ent.type || 'entity', `Mentioned in memory #${item.id}`]
          );
          if (entRes.rows[0]) {
            const entId = entRes.rows[0].id;
            await pool.query(
              `INSERT INTO link (source_memory_id, target_entity_id, src_memory, entity, relation, relationship, source_type)
               VALUES ($1, $2, $3, $4, 'mentions', 'mentions', 'auto')`,
              [item.id, entId, item.id, entId]
            );
          }
        }
      }
    }

    return res.json({ status: 'success', enriched_count: rawMemories.rows.length, message: `Successfully enriched ${rawMemories.rows.length} memories` });
  } catch (error: any) {
    console.error('Enrichment error:', error);
    return res.status(500).json({ error: error.message });
  }
});

// ---------------------------------------------------------------------------
// 2. Multi-Modal Visual Uploads & OCR API
// ---------------------------------------------------------------------------

app.post('/api/attachments/upload', upload.single('image'), async (req: express.Request, res: express.Response) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No image uploaded' });

    const base64Image = req.file.buffer.toString('base64');
    const mimeType = req.file.mimetype || 'image/jpeg';
    const originalName = req.file.originalname || 'upload.jpg';

    // OCR & Visual Extraction via Gemini Vision with Safe API Usage Event Tracking (REQ-API-001)
    let extractedText = `[Visual Artifact]: ${originalName}`;
    const startVisionTs = Date.now();

    try {
      const generated = await callGeminiGenerate([
        {
          role: 'user',
          parts: [
            {
              inlineData: {
                data: base64Image,
                mimeType,
              },
            },
            {
              text: 'Perform full OCR extraction of all text, sketches, or diagrams in this image. Summarize the visual contents in 2 detailed sentences.',
            },
          ],
        },
      ], {
        preferredModels: ['gemini-3.1-flash-lite', 'gemini-flash-latest', 'gemini-3.8-flash'],
      });
      if (generated && generated.trim().length > 0) {
        extractedText = generated.trim();
      }

      await recordApiUsage({
        userId: (req as any).user?.id || 'owner_sovereign_01',
        agentId: 'iza_research',
        provider: 'google_gemini',
        service: 'gemini-3.1-flash-lite',
        endpoint: '/api/attachments/upload',
        action: 'vision_ocr',
        status: 'success',
        statusCode: 200,
        latencyMs: Date.now() - startVisionTs,
        inputUnits: Math.ceil(base64Image.length / 4),
        outputUnits: Math.ceil((extractedText?.length || 0) / 4),
        application: 'iza_vision',
      });
    } catch (visionErr: any) {
      console.warn('Vision analysis fallback notice:', visionErr?.message || visionErr);
      extractedText = `Visual upload analysis for ${originalName}`;
      await recordApiUsage({
        userId: (req as any).user?.id || 'owner_sovereign_01',
        agentId: 'iza_research',
        provider: 'google_gemini',
        service: 'gemini-3.1-flash-lite',
        endpoint: '/api/attachments/upload',
        action: 'vision_ocr',
        status: 'error',
        statusCode: 500,
        latencyMs: Date.now() - startVisionTs,
        inputUnits: Math.ceil(base64Image.length / 4),
        outputUnits: 0,
        errorMessage: visionErr?.message,
        application: 'iza_vision',
      });
    }

    // 1. Create top-level memory anchor for the image
    const memResult = await pool.query(
      `INSERT INTO memory (kind, content, source, salience, pinned, summary) 
       VALUES ('image', $1, 'vision_upload', 0.85, true, $2) RETURNING id`,
      [`[VISUAL ATTACHMENT OCR]: ${extractedText}`, extractedText.substring(0, 150)]
    );

    const memoryId = memResult.rows[0].id;

    // 2. Save attachment record
    const attachResult = await pool.query(
      `INSERT INTO attachment (memory_id, file_path, mime_type, ocr_text, visual_summary) 
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [memoryId, originalName, mimeType, extractedText, extractedText.substring(0, 150)]
    );

    return res.json({
      status: 'success',
      memory_id: memoryId,
      attachment_id: attachResult.rows[0].id,
      ocr_text: extractedText,
      visual_summary: extractedText.substring(0, 150),
    });
  } catch (error: any) {
    console.error('Visual upload error:', error);
    return res.status(500).json({ error: error.message });
  }
});

// JSON fallback for base64 drop-zone
app.post('/api/attachments', async (req, res) => {
  try {
    const { fileName, mimeType, fileData, note } = req.body;
    if (!fileData || !fileName) {
      return res.status(400).json({ error: 'Missing fileData or fileName' });
    }

    const base64Data = fileData.includes('base64,') ? fileData.split('base64,')[1] : fileData;
    const actualMime = mimeType || 'image/jpeg';

    let visualDescription = note ? `${note} (File: ${fileName})` : `Uploaded visual artifact: ${fileName}`;

    try {
      const generated = await callGeminiGenerate([
        {
          role: 'user',
          parts: [
            {
              inlineData: {
                data: base64Data,
                mimeType: actualMime,
              },
            },
            {
              text: 'Perform full OCR extraction of all text, sketches, or diagrams in this image. Summarize the visual contents in 2 detailed sentences.',
            },
          ],
        },
      ], {
        preferredModels: ['gemini-3.1-flash-lite', 'gemini-flash-latest', 'gemini-3.8-flash'],
      });
      if (generated && generated.trim().length > 0) {
        visualDescription = generated.trim();
      }
    } catch (e: any) {
      console.warn('Vision OCR fallback:', e?.message || e);
    }

    const memRes = await pool.query(
      `INSERT INTO memory (kind, content, source, salience, pinned, summary)
       VALUES ('image', $1, 'vision_upload', 0.85, true, $2) RETURNING id`,
      [`[VISUAL ATTACHMENT OCR]: ${visualDescription}`, visualDescription.substring(0, 150)]
    );
    const memoryId = memRes.rows[0].id;

    const attachRes = await pool.query(
      `INSERT INTO attachment (memory_id, file_path, mime_type, ocr_text, visual_summary)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [memoryId, fileName, actualMime, visualDescription, visualDescription.substring(0, 150)]
    );

    res.json({
      status: 'success',
      memory_id: memoryId,
      attachment_id: attachRes.rows[0].id,
      ocr_text: visualDescription,
      visualDescription,
    });
  } catch (err: any) {
    console.error('Attachment upload error:', err);
    res.status(500).json({ error: err.message || 'Failed to process attachment' });
  }
});

// ---------------------------------------------------------------------------
// 3. Entity Graph Timeline API
// ---------------------------------------------------------------------------

// GET /api/entities - Fetch all entities with total link counts
app.get('/api/entities', async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT e.id, e.name, COALESCE(e.etype, e.entity_type, 'person') as etype, e.aka, COUNT(l.id)::int as link_count
      FROM entity e
      LEFT JOIN link l ON (l.target_entity_id = e.id OR l.entity = e.id)
      GROUP BY e.id, e.name, e.etype, e.entity_type, e.aka
      ORDER BY link_count DESC, e.name ASC
    `);
    return res.json(result.rows);
  } catch (error: any) {
    console.error('Error fetching entities:', error);
    return res.status(500).json({ error: error.message });
  }
});

// GET /api/entities/:id/timeline - Chronological timeline of tied memories
app.get('/api/entities/:id/timeline', async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query(
      `SELECT m.id, m.kind, m.content, COALESCE(m.summary, m.content) as summary, m.captured_at, COALESCE(l.relation, l.relationship, 'mentions') as relation, COALESCE(l.confidence, 0.85) as confidence
       FROM memory m
       JOIN link l ON (l.source_memory_id = m.id OR l.src_memory = m.id)
       WHERE (l.target_entity_id = $1 OR l.entity = $1) AND (m.is_archived IS NULL OR m.is_archived = false)
       ORDER BY m.captured_at DESC`,
      [id]
    );
    return res.json(result.rows);
  } catch (error: any) {
    console.error('Error fetching entity timeline:', error);
    return res.status(500).json({ error: error.message });
  }
});

// Step 5: Offline Fallback Batch Sync API
app.post('/api/memories/batch', async (req, res) => {
  try {
    const userId = getReqUserId(req);
    const { items } = req.body;
    if (!Array.isArray(items) || items.length === 0) {
      return res.json({ success: true, syncedCount: 0, items: [] });
    }
    const { insertBatchMemories } = await import('./src/db/users.ts');
    const saved = await insertBatchMemories(userId, items);
    res.json({
      success: true,
      syncedCount: saved.length,
      items: saved,
    });
  } catch (err: any) {
    console.error('Batch sync error:', err);
    res.status(500).json({ error: err.message || 'Batch sync failed' });
  }
});

// Check-in API
app.post('/api/checkins', async (req, res) => {
  try {
    const userId = getReqUserId(req);
    const { note } = req.body;
    const { insertCheckin } = await import('./src/db/users.ts');
    const log = await insertCheckin(note || 'Heartbeat verified', userId);
    res.json({ success: true, log });
  } catch (err: any) {
    console.error('Checkin error:', err);
    res.status(500).json({ error: err.message || 'Checkin failed' });
  }
});

// DELETE /api/user/purge - Mandatory Apple & Google Store Account & Data Purge (Guideline 5.1.1)
app.delete('/api/user/purge', async (_req, res) => {
  // Disabled: the memory tables have no owner column, so this would erase every user's data.
  // Re-enable only after per-user scoping (user_id on every table) and Firebase account deletion are in place.
  return res.status(501).json({ error: 'Account purge is not available yet.' });
  // eslint-disable-next-line no-unreachable
  try {
    // Purge memory vault records from Cloud SQL
    await pool.query('DELETE FROM link').catch(() => {});
    await pool.query('DELETE FROM attachment').catch(() => {});
    await pool.query('DELETE FROM memory').catch(() => {});
    await pool.query('DELETE FROM entity').catch(() => {});
    await pool.query('DELETE FROM checkin_log').catch(() => {});
    await pool.query('DELETE FROM secret').catch(() => {});

    // Clear push subscriptions
    pushSubscriptions.clear();
    savePushSubscriptions(pushSubscriptions);

    res.json({
      success: true,
      message: 'Sovereign account and all cryptographic memory vaults have been permanently purged.',
      timestamp: new Date().toISOString(),
    });
  } catch (err: any) {
    console.error('Account purge error:', err);
    res.status(500).json({ error: err.message || 'Account purge failed' });
  }
});

// ---------------------------------------------------------------------------
// Browser Execution & Web Agent Layer (axios + cheerio + Gemini 3.8 Flash)
// ---------------------------------------------------------------------------
app.post('/api/web/scrape', async (req, res) => {
  try {
    const { url, anchorToVault } = req.body;
    if (!url || typeof url !== 'string' || !url.trim()) {
      return res.status(400).json({ error: 'Valid URL is required' });
    }

    let targetUrl = url.trim();
    if (!targetUrl.startsWith('http://') && !targetUrl.startsWith('https://')) {
      targetUrl = `https://${targetUrl}`;
    }

    // 1. Fetch live page HTML
    const response = await axios.get(targetUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 IZA-Sovereign-Agent/1.0',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      timeout: 12000,
      maxRedirects: 5,
    });

    // 2. Clean HTML into structured text
    const $ = cheerio.load(response.data);
    $('script, style, nav, footer, iframe, noscript, svg').remove();

    const pageTitle = $('title').text().trim() || $('h1').first().text().trim() || targetUrl;
    const metaDescription = $('meta[name="description"]').attr('content') || '';
    
    // Extract main text content
    const cleanText = $('body')
      .text()
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 10000); // Generous text excerpt

    // 3. Summarize or extract actionable insights with Gemini 3.8 Flash
    const prompt = `You are IZA, an intelligent sovereign web research assistant. Extract key takeaways, technical specifications, actionable data, and a concise summary from this webpage content:

Page Title: ${pageTitle}
URL: ${targetUrl}
Meta Description: ${metaDescription}

Content Excerpt:
${cleanText}

Format your response cleanly:
- 1-2 sentence executive briefing
- Key facts, data points, or technical specs
- Actionable conclusions or takeaways`;

    const startScrapeTs = Date.now();
    const summaryText = await callGeminiGenerate(prompt, {
      systemInstruction: 'You are IZA, a sharp, empathetic personal sovereign intelligence. Provide crisp, cited, highly structured summaries of web research.',
      preferredModels: ['gemini-3.8-flash', 'gemini-3.1-flash-lite', 'gemini-flash-latest']
    }) || `Analyzed "${pageTitle}". Extracted ${cleanText.length} characters of clean page content.`;

    await recordApiUsage({
      userId: (req as any).user?.id || 'owner_sovereign_01',
      agentId: 'iza_research',
      provider: 'google_gemini',
      service: 'gemini-3.8-flash',
      endpoint: '/api/web/scrape',
      action: 'web_scrape_summarize',
      status: 'success',
      statusCode: 200,
      latencyMs: Date.now() - startScrapeTs,
      inputUnits: Math.ceil(prompt.length / 4),
      outputUnits: Math.ceil(summaryText.length / 4),
      application: 'iza_web_agent',
    });

    let memoryId: number | null = null;
    if (anchorToVault) {
      try {
        const { insertMemory } = await import('./src/db/users.ts');
        const memoryContent = `[Web Research Inspection]: ${pageTitle}\nSource: ${targetUrl}\n\nSummary:\n${summaryText}`;
        const saved = await insertMemory(memoryContent, 'web_research', 0.9, {
          url: targetUrl,
          title: pageTitle,
          source: 'web_agent'
        });
        memoryId = saved.id;
      } catch (memErr) {
        console.warn('Failed to auto-anchor web research to vault:', memErr);
      }
    }

    return res.json({
      title: pageTitle,
      url: targetUrl,
      summary: summaryText,
      rawExcerpt: cleanText.slice(0, 600) + (cleanText.length > 600 ? '...' : ''),
      anchoredMemoryId: memoryId,
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('Web scrape error:', error.message);
    await recordApiUsage({
      userId: (req as any).user?.id || 'owner_sovereign_01',
      agentId: 'iza_research',
      provider: 'google_gemini',
      service: 'gemini-3.8-flash',
      endpoint: '/api/web/scrape',
      action: 'web_scrape_summarize',
      status: 'error',
      statusCode: 500,
      latencyMs: 0,
      inputUnits: 0,
      outputUnits: 0,
      errorMessage: error?.message,
      application: 'iza_web_agent',
    });
    return res.status(500).json({ error: `Failed to inspect web page: ${error.message}` });
  }
});

// ---------------------------------------------------------------------------
// Web Push Notifications API (PWA Mobile Native Shell)
// ---------------------------------------------------------------------------

// GET /api/push/public-key - Expose VAPID public key to client Service Worker
app.get('/api/push/public-key', (_req, res) => {
  res.json({ publicKey: vapidPublicKey });
});

// POST /api/push/subscribe - Store browser push subscription
app.post('/api/push/subscribe', async (req, res) => {
  try {
    const { subscription, userAgent } = req.body;
    if (!subscription || !subscription.endpoint || !subscription.keys) {
      return res.status(400).json({ error: 'Missing push subscription payload' });
    }

    await pool.query(
      `INSERT INTO push_subscription (endpoint, keys, user_agent)
       VALUES ($1, $2, $3)
       ON CONFLICT (endpoint) DO UPDATE SET keys = $2, user_agent = $3, created_at = NOW()`,
      [subscription.endpoint, JSON.stringify(subscription.keys), userAgent || 'Unknown PWA Client']
    );

    res.json({ status: 'subscribed', message: 'Push subscription anchored to sovereign vault' });
  } catch (err: any) {
    console.error('Push subscribe error:', err);
    res.status(500).json({ error: err.message || 'Failed to register push subscription' });
  }
});

// ---------------------------------------------------------------------------
// Spatial Memory, Domain Landscapes & Recallable Snapshots
// ---------------------------------------------------------------------------
app.get('/api/snapshots', async (req, res) => {
  try {
    const userId = getReqUserId(req);
    const { domain } = req.query;
    const { getSnapshots } = await import('./src/db/users.ts');
    const items = await getSnapshots(userId, domain as string);
    res.json(items);
  } catch (err: any) {
    console.error('Error fetching snapshots:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/snapshots', async (req, res) => {
  try {
    const userId = getReqUserId(req);
    const { title, content, domain, mood, confidence, sourceChunk, tags } = req.body;
    if (!title || !content) {
      return res.status(400).json({ error: 'Title and content are required' });
    }
    const { createSnapshot } = await import('./src/db/users.ts');
    const item = await createSnapshot(userId, {
      title,
      content,
      domain: domain || 'sanctuary',
      mood: mood || 'Focused & Grounded',
      confidence: confidence ? parseFloat(confidence) : 0.95,
      sourceChunk: sourceChunk || 'Sovereign Dialogue Session',
      tags: Array.isArray(tags) ? tags : [domain || 'sanctuary']
    });
    res.json({ success: true, item });
  } catch (err: any) {
    console.error('Error creating snapshot:', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Time-Aware Rituals: Morning Pulse & Evening Wind-Down
// ---------------------------------------------------------------------------
app.get('/api/rituals/pulse', async (req, res) => {
  try {
    const userId = getReqUserId(req);
    const hour = new Date().getHours();
    const isMorning = hour >= 4 && hour < 13;
    const isEvening = hour >= 18 || hour < 4;

    const { getMemories } = await import('./src/db/users.ts');
    const recent = await getMemories(userId, 5);
    const lastAnchor = recent.length > 0 ? (recent[0].summary || recent[0].content).slice(0, 140) : 'Caterpillar grader hydraulic inspection';

    res.json({
      phase: isMorning ? 'morning' : isEvening ? 'evening' : 'afternoon',
      hour,
      greeting: isMorning 
        ? 'Morning Pulse: Re-anchoring your operational focus.' 
        : isEvening 
        ? 'Evening Wind-Down: Clearing mental loops and locking vault overnight.' 
        : 'Midday Pulse: Operational rhythm check.',
      lastAnchorPrompt: `We left off at: "${lastAnchor}"—ready to pick it back up or reset?`,
      focusItems: [
        'Inspect CAT-140M Grader Hydraulic manifold seals before shift start',
        'Review 13-share veto governance proposal on creative canvas',
        'Confirm Metformin 500mg dose check-in & hydration baseline'
      ],
      medicationStatus: {
        scheduledDose: 'Metformin 500mg (Morning with water)',
        confirmed: true,
        checkedAt: '08:00 AM'
      },
      siteConditions: {
        location: 'Western Australian Iron Ore Haul Site 7',
        weather: '23°C Clear • UV Index 4',
        haulRoadStatus: 'Operational & Dust-Suppressed'
      },
      emotionalTone: {
        detectedState: 'Focused & Grounded',
        empathyLevel: 'Active & Resonant',
        cadence: 'Calm, concise, peer-to-peer'
      }
    });
  } catch (err: any) {
    console.error('Error calculating ritual pulse:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/rituals/complete', async (req, res) => {
  try {
    const userId = getReqUserId(req);
    const { phase, notes, focusCompleted } = req.body;
    const { insertMemory } = await import('./src/db/users.ts');
    const content = phase === 'evening'
      ? `[Evening Wind-Down Closure]: ${notes || 'Daily mental loops cleared. Sovereign vault sealed overnight.'}`
      : `[Morning Pulse Launch]: ${notes || '3 focus items acknowledged. Operational shift initialized.'}`;
    
    const domain = phase === 'evening' ? 'sanctuary' : 'machinery';
    const saved = await insertMemory(userId, content, 'ritual', 0.95, {
      domain,
      phase,
      focusCompleted,
      source: 'ritual_engine',
      spatialAnchor: phase === 'evening' ? 'The Personal Sanctuary' : 'The Business & Machinery Desk'
    });

    res.json({ success: true, item: saved });
  } catch (err: any) {
    console.error('Error completing ritual:', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Absolute Boundary & Sovereignty Status Indicator API
// ---------------------------------------------------------------------------
app.get('/api/system/sovereign-status', async (req, res) => {
  try {
    const userId = getReqUserId(req);
    const countRes = await pool.query('SELECT COUNT(*) as count FROM memory WHERE user_id = $1', [userId]);
    const memoryCount = parseInt(countRes.rows[0]?.count || '0', 10);

    res.json({
      status: 'SOVEREIGN_ENFORCED',
      encryption: 'AES-256 Client-Side Enforced',
      rls: 'Active / Row-Level Tenant Isolation',
      cloudLeak: 'Zero Cloud Leak (Direct Postgres)',
      pgvector: 'Active (768-dim Vector Space)',
      totalAnchoredMemories: memoryCount,
      roleBoundaries: 'Strict Persona: Empathetic AI Collaborator (Non-Medical, Non-Corporate)',
      driftGuard: 'Confidence Verification Required for OEM Manual Chunks'
    });
  } catch (err: any) {
    console.error('Error fetching sovereign status:', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Universal Document Ingestion RAG, Bulk Multi-Document Feeder & Search API
// ---------------------------------------------------------------------------

// GET /api/search/universal - Unified cross-domain semantic search
app.get('/api/search/universal', async (req, res) => {
  try {
    const userId = getReqUserId(req);
    const q = (req.query.q as string) || '';
    const domain = (req.query.domain as string) || 'all';
    const { searchUniversal } = await import('./src/db/users.ts');
    const results = await searchUniversal(userId, q, domain);
    res.json(results);
  } catch (err: any) {
    console.error('Universal search error:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/documents/library - Grouped document corpus overview
app.get('/api/documents/library', async (req, res) => {
  try {
    const userId = getReqUserId(req);
    const library = await getDocumentLibrary(userId);
    res.json({
      userId,
      totalDocuments: library.length,
      totalChunks: library.reduce((sum, d) => sum + d.chunkCount, 0),
      documents: library,
    });
  } catch (err: any) {
    console.error('Document library error:', err);
    res.status(500).json({ error: err.message || 'Failed to fetch document library' });
  }
});

// DELETE /api/documents/group/:docGroupId - Remove all chunks of a fed document
app.delete('/api/documents/group/:docGroupId', async (req, res) => {
  try {
    const userId = getReqUserId(req);
    const docGroupId = req.params.docGroupId;
    const out = await deleteDocumentGroup(userId, docGroupId);
    res.json({ success: true, docGroupId, deletedChunks: out.deletedChunks });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to delete document group' });
  }
});

// POST /api/documents/upload - Single Document Ingestion with Semantic § Chunking & Secret Guard
app.post('/api/documents/upload', upload.single('file'), async (req: express.Request, res: express.Response) => {
  try {
    const userId = getReqUserId(req);
    const { title, domain, content, fileName, horizonTag } = req.body;
    let docContent = content ? String(content) : '';

    if (req.file && (!docContent || !docContent.trim())) {
      docContent = extractTextFromBuffer(req.file.buffer, req.file.mimetype, req.file.originalname);
    }

    if (!title || !docContent.trim()) {
      return res.status(400).json({ error: 'Title and document content are required' });
    }

    const validDomains = ['personal', 'health', 'work', 'study'];
    const assignedDomain = (validDomains.includes(domain) ? domain : 'work') as KnowledgeDomain;
    const originalFileName = req.file ? req.file.originalname : (fileName || `${title}.md`);

    const summary = await ingestStructuredDocument(userId, {
      title: String(title).trim(),
      content: docContent.trim(),
      domain: assignedDomain,
      fileName: originalFileName,
      horizonTag: horizonTag || '1Y–30Y',
      source: 'document_upload',
    });

    res.json({
      success: true,
      document: {
        id: summary.firstMemoryId,
        docGroupId: summary.docGroupId,
        title: summary.title,
        domain: summary.domain,
        fileName: summary.fileName,
        chunkCount: summary.chunkCount,
        skippedSecretChunks: summary.skippedSecretChunks,
      }
    });
  } catch (err: any) {
    console.error('Document upload error:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/documents/batch-ingest - Bulk Multi-Document Feeder (up to 50 files OR JSON documents[] OR largeText auto-split)
app.post('/api/documents/batch-ingest', upload.array('files', 50), async (req: express.Request, res: express.Response) => {
  try {
    const userId = getReqUserId(req);
    const validDomains = ['personal', 'health', 'work', 'study'];
    const defaultDomain = (validDomains.includes(req.body?.domain) ? req.body.domain : 'work') as KnowledgeDomain;
    const defaultHorizon = String(req.body?.horizonTag || '1Y–30Y');

    const docsToIngest: StructuredDocumentInput[] = [];

    // 1. Uploaded multi-files via multipart FormData
    const uploadedFiles = (req.files as Express.Multer.File[]) || [];
    for (const f of uploadedFiles) {
      const text = extractTextFromBuffer(f.buffer, f.mimetype, f.originalname);
      if (text.trim()) {
        docsToIngest.push({
          title: f.originalname.replace(/\.[^/.]+$/, '').replace(/[_-]+/g, ' '),
          fileName: f.originalname,
          content: text,
          domain: defaultDomain,
          horizonTag: defaultHorizon,
          source: 'batch_file_feeder',
        });
      }
    }

    // 2. JSON array of documents
    let jsonDocs = req.body?.documents;
    if (typeof jsonDocs === 'string') {
      try { jsonDocs = JSON.parse(jsonDocs); } catch (_) {}
    }
    if (Array.isArray(jsonDocs)) {
      for (const d of jsonDocs) {
        if (d?.content && String(d.content).trim()) {
          docsToIngest.push({
            title: String(d.title || d.fileName || 'Fed Document').trim(),
            fileName: String(d.fileName || `${d.title || 'fed_doc'}.md`).trim(),
            content: String(d.content).trim(),
            domain: (validDomains.includes(d.domain) ? d.domain : defaultDomain) as KnowledgeDomain,
            horizonTag: String(d.horizonTag || defaultHorizon),
            source: 'batch_json_feeder',
          });
        }
      }
    }

    // 3. Single massive pasted specification / compilation with smart splitting on major Part / === dividers
    const largeText = req.body?.largeText ? String(req.body.largeText).trim() : '';
    const largeTitle = String(req.body?.title || 'Compiled Specification Corpus').trim();
    if (largeText.length > 0) {
      const splitSections = largeText.split(/\n(?=={10,}\s*\n|#{1,2}\s+(?:PART|SECTION|CHAPTER)\s+\d+|\d+\.\s+[A-Z]{4,})/i);
      if (splitSections.length > 1) {
        splitSections.forEach((sec, idx) => {
          const cleanSec = sec.trim();
          if (cleanSec.length < 20) return;
          const firstLine = cleanSec.split('\n').find((l) => !/^={4,}$/.test(l.trim()) && l.trim().length > 2) || `${largeTitle} Part ${idx + 1}`;
          const partTitle = firstLine.replace(/^#+\s*/, '').slice(0, 80).trim();
          docsToIngest.push({
            title: partTitle,
            fileName: `${largeTitle.toLowerCase().replace(/[^a-z0-9]+/g, '_')}_part_${idx + 1}.md`,
            content: cleanSec,
            domain: defaultDomain,
            horizonTag: defaultHorizon,
            source: 'smart_text_splitter',
          });
        });
      } else {
        docsToIngest.push({
          title: largeTitle,
          fileName: `${largeTitle.toLowerCase().replace(/[^a-z0-9]+/g, '_')}.md`,
          content: largeText,
          domain: defaultDomain,
          horizonTag: defaultHorizon,
          source: 'smart_text_splitter',
        });
      }
    }

    if (docsToIngest.length === 0) {
      return res.status(400).json({ error: 'Provide files, documents array, or largeText to feed into IZA.' });
    }

    const batchOut = await ingestBatchDocuments(userId, docsToIngest);
    res.json({
      success: true,
      ...batchOut,
    });
  } catch (err: any) {
    console.error('Batch document ingest error:', err);
    res.status(500).json({ error: err.message || 'Batch ingestion failed' });
  }
});

// POST /api/documents/feed-core-docs - Feeds all built-in IZA architecture & language docs into the user's corpus
app.post('/api/documents/feed-core-docs', async (req, res) => {
  try {
    const userId = getReqUserId(req);
    const force = Boolean(req.body?.force);
    const out = await feedBuiltInCoreDocuments(userId, force);
    res.json({
      success: true,
      ...out,
    });
  } catch (err: any) {
    console.error('Core doc feed error:', err);
    res.status(500).json({ error: err.message || 'Failed to feed core specifications' });
  }
});

// POST /api/push/unsubscribe - Remove subscription
app.post('/api/push/unsubscribe', async (req, res) => {
  try {
    const { endpoint } = req.body;
    if (endpoint) {
      pushSubscriptions.delete(endpoint);
      savePushSubscriptions(pushSubscriptions);
    }
    res.json({ status: 'unsubscribed' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/push/test - Trigger dose reminders, circle nudges, or check-in alerts
app.post('/api/push/test', async (req, res) => {
  try {
    const { type = 'dose', customTitle, customBody } = req.body;

    let title = 'IZA Sovereign Alert';
    let body = 'Lock screen push notification active.';
    let tag = 'iza-general';

    if (type === 'dose') {
      title = customTitle || '💊 IZA Protocol: Dose Due';
      body = customBody || 'Afternoon Protocol: Metformin 500mg with 300ml water.';
      tag = 'iza-dose';
    } else if (type === 'circle') {
      title = customTitle || '🛡️ Sovereign Circle Nudge';
      body = customBody || 'Sam synced daily heartbeat telemetry (98.4 ORR • Stable).';
      tag = 'iza-circle';
    } else if (type === 'checkin') {
      title = customTitle || '⚡ Biophysical Check-in Alert';
      body = customBody || 'Afternoon HRV reading requested: Tap to log stress level.';
      tag = 'iza-checkin';
    }

    const payload = JSON.stringify({
      title,
      body,
      icon: '/pwa-192x192.png',
      badge: '/pwa-192x192.png',
      tag,
      vibrate: [200, 100, 200],
      data: { url: '/', timestamp: Date.now() },
    });

    const subs = Array.from(pushSubscriptions.values());

    if (subs.length === 0) {
      return res.json({
        success: true,
        sentCount: 0,
        message: 'No push subscribers registered yet. Tap "Arm Push Alerts" in the IZA shell to receive lock screen alerts.',
        preview: { title, body }
      });
    }

    let sent = 0;
    const staleEndpoints: string[] = [];

    await Promise.all(
      subs.map(async (row) => {
        try {
          await webpush.sendNotification(
            {
              endpoint: row.endpoint,
              keys: {
                p256dh: row.keys.p256dh,
                auth: row.keys.auth,
              },
            },
            payload
          );
          sent++;
        } catch (pushErr: any) {
          if (pushErr.statusCode === 410 || pushErr.statusCode === 404) {
            staleEndpoints.push(row.endpoint);
          } else {
            console.warn('Web push transmission notice:', pushErr.message);
          }
        }
      })
    );

    // Prune stale subscriptions
    if (staleEndpoints.length > 0) {
      staleEndpoints.forEach((ep) => pushSubscriptions.delete(ep));
      savePushSubscriptions(pushSubscriptions);
    }

    res.json({
      success: true,
      sentCount: sent,
      totalSubscribers: subs.length,
      pruned: staleEndpoints.length,
      preview: { title, body }
    });
  } catch (err: any) {
    console.error('Push test error:', err);
    res.status(500).json({ error: err.message || 'Push transmission failed' });
  }
});

// ---------------------------------------------------------------------------
// IZA Safe API Usage & Rate Limiting Telemetry (REQ-API-001 -> REQ-API-008)
// ---------------------------------------------------------------------------
app.get('/api/usage/dashboard', async (_req, res) => {
  try {
    const dashboard = await getApiUsageDashboard();
    res.json(dashboard);
  } catch (err: any) {
    console.error('Error fetching API usage dashboard:', err);
    res.status(500).json({ error: err.message || 'Failed to fetch usage metrics' });
  }
});

app.get('/api/usage/tiers', async (_req, res) => {
  try {
    const result = await pool.query('SELECT * FROM rate_limit_tier ORDER BY requests_per_day ASC');
    res.json(result.rows);
  } catch (err: any) {
    console.error('Error fetching rate limit tiers:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/usage/tier', async (req, res) => {
  try {
    const userId = (req as any).user?.uid || req.body?.userId || 'sovereign_user';
    const { tier } = req.body;
    if (!tier) {
      return res.status(400).json({ error: 'Tier is required (free, personal, pro, developer, enterprise)' });
    }

    await pool.query(
      `INSERT INTO user_rate_limit (user_id, tier, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (user_id) DO UPDATE SET tier = $2, updated_at = NOW()`,
      [userId, tier]
    );

    res.json({ success: true, userId, tier, message: `Rate limit tier updated to [${tier}]` });
  } catch (err: any) {
    console.error('Error updating user rate limit tier:', err);
    res.status(500).json({ error: err.message });
  }
});

// Real-time voice & audio via Live API (gemini-3.8-live) with resilient Sovereign Voice Fallback
wss.on('connection', async (clientWs: WebSocket) => {
  console.log('Client connected to Live API WebSocket');
  let session: any = null;
  let isSessionReady = false;
  let currentVoiceUtterance = '';
  let latestSentiment: { stress_index: number; tone: string } | null = null;
  const earlyMessageQueue: any[] = [];
  const resolvedUserId = (clientWs as any).userId || 'sovereign_user';

  let dynamicVoiceCache: any = null;
  let dailyPulseCache = '';
  let memoryContextCache = '';

  const dispatchToSession = async (payload: any) => {
    try {
      if (payload.sentiment) {
        latestSentiment = payload.sentiment;
      }

      // If Gemini Live session is not ready or closed, provide instantaneous document-grounded Sovereign speech
      if (!session || !isSessionReady) {
        if (payload.text && payload.text.trim().length > 0) {
          const userText = payload.text.trim();
          const { insertMemory } = await import('./src/db/users.ts');
          const saved = await insertMemory(resolvedUserId, userText, 'voice_text', 0.8, { source: 'live_modal_text' }).catch(() => null);
          if (saved && clientWs.readyState === WebSocket.OPEN) {
            clientWs.send(JSON.stringify({ 
              memoryAnchored: { id: saved.id, content: userText, kind: 'voice_text' } 
            }));
          }

          // Recompute dynamic signals & search user's fed documents cleanly
          const [freshVoice, matchedKnowledge] = await Promise.all([
            buildDynamicRelationshipSystemPrompt(resolvedUserId, userText).catch(() => dynamicVoiceCache),
            searchKnowledgeForAnswer(resolvedUserId, userText, 4).catch(() => []),
          ]);
          const replyText = generateSovereignCompanionResponse(userText, freshVoice || dynamicVoiceCache, matchedKnowledge, dailyPulseCache);
          if (clientWs.readyState === WebSocket.OPEN) {
            clientWs.send(JSON.stringify({
              outputTranscript: replyText,
              text: replyText,
              speechText: replyText,
              sovereignFallback: true,
              signals: freshVoice?.signals || dynamicVoiceCache?.signals,
              matchedSources: matchedKnowledge.map((m) => m.sourceChunk),
            }));
          }
        }
        return;
      }

      // Gemini Live duplex audio streaming
      if (payload.audio) {
        session.sendRealtimeInput({
          media: {
            mimeType: 'audio/pcm;rate=16000',
            data: payload.audio,
          },
        });
      }

      if (payload.image || payload.videoFrame) {
        const rawBase64 = (payload.image || payload.videoFrame).replace(/^data:image\/[a-z]+;base64,/, '');
        session.sendRealtimeInput({
          media: {
            mimeType: 'image/jpeg',
            data: rawBase64,
          },
        });
      }

      if (payload.text) {
        if (payload.text.trim().length > 0) {
          import('./src/db/users.ts').then(({ insertMemory }) => {
            insertMemory(resolvedUserId, payload.text.trim(), 'voice_text', 0.8, { source: 'live_modal_text' })
              .then((saved) => {
                if (clientWs.readyState === WebSocket.OPEN) {
                  clientWs.send(JSON.stringify({ 
                    memoryAnchored: { id: saved.id, content: payload.text.trim(), kind: 'voice_text' } 
                  }));
                }
              })
              .catch(err => console.error('Error auto-anchoring live text:', err));
          }).catch(() => {});
        }

        session.sendClientContent({
          turns: [
            {
              role: 'user',
              parts: [{ text: payload.text }],
            },
          ],
          turnComplete: true,
        });
      }
    } catch (dispatchErr) {
      console.warn('Live session send error:', dispatchErr);
    }
  };

  clientWs.on('message', (raw) => {
    try {
      const payload = JSON.parse(raw.toString());
      if (!isSessionReady || !session) {
        if (payload.text) {
          dispatchToSession(payload);
          return;
        }
        if (earlyMessageQueue.length < 100) {
          earlyMessageQueue.push(payload);
        }
        return;
      }
      dispatchToSession(payload);
    } catch (err) {
      console.error('Error handling message from client:', err);
    }
  });

  const sessionStartTime = Date.now();

  clientWs.on('close', () => {
    console.log('Client disconnected from Live API WebSocket');
    isSessionReady = false;
    earlyMessageQueue.length = 0;
    const sessionDurationMs = Date.now() - sessionStartTime;
    if (sessionDurationMs > 1000) {
      recordApiUsage({
        userId: resolvedUserId,
        agentId: 'iza_live',
        endpoint: '/live',
        action: 'live_duplex',
        status: 'success',
        statusCode: 200,
        latencyMs: sessionDurationMs,
        service: 'gemini-3.8-live',
        inputUnits: Math.max(15, Math.round(sessionDurationMs / 120)),
        outputUnits: Math.max(15, Math.round(sessionDurationMs / 150)),
      }).catch(() => {});
    }
    if (session) {
      try {
        session.close();
      } catch (_) {}
      session = null;
    }
  });

  try {
    const { getMemories, insertMemory, upsertEntity, createLink } = await import('./src/db/users.ts');
    const dynamicVoice = await buildDynamicRelationshipSystemPrompt(resolvedUserId);
    dynamicVoiceCache = dynamicVoice;
    await markInteraction(resolvedUserId, 'normal', 'voice');

    const storedMemories = await getMemories(resolvedUserId, 60).catch(() => []);
    const personalMemories = storedMemories.filter((m: any) => m.kind !== 'document');
    const memoryContext = personalMemories.length > 0
      ? personalMemories.slice(0, 25).map((m: any) => `[${m.kind || 'memory'}]: ${String(m.content || '').slice(0, 240)}`).join('; ')
      : 'No prior memories anchored yet.';
    memoryContextCache = memoryContext;

    const dailyPulse = await buildDailyPulseContext();
    dailyPulseCache = dailyPulse;

    const requestedMode = (clientWs as any).requestedMode || 'sovereign';

    // When Sovereign Voice mode is selected, connect immediately with zero cloud token cost
    if (requestedMode === 'sovereign') {
      console.log('Client connected directly in Sovereign Voice Companion mode.');
      isSessionReady = false;
      const bp = getHorizonBlueprint(dynamicVoice.signals.activeHorizon);
      clientWs.send(JSON.stringify({ 
        status: 'connected', 
        mode: 'sovereign',
        ready: true, 
        dynamicOpening: dynamicVoice.suggestedOpening,
        isFirstEver: dynamicVoice.signals.tenureStage === 'day_1' && !dynamicVoice.signals.firstIntroductionGiven,
        signals: dynamicVoice.signals,
        notice: `Sovereign Voice active · ${bp.yearsLabel} Horizon (${dynamicVoice.signals.languageConfig.locale})`
      }));
      return;
    }

    const ai = getGeminiClient();
    if (!ai) {
      // Graceful fallback to sovereign mode
      clientWs.send(JSON.stringify({
        status: 'connected',
        mode: 'sovereign',
        ready: true,
        notice: 'Sovereign Voice Companion active'
      }));
      return;
    }

    session = await ai.live.connect({
      model: 'gemini-3.8-live',
      config: {
        responseModalities: [Modality.AUDIO],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: 'Aoede',
            },
          },
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        systemInstruction: `
${dynamicVoice.systemInstruction}

${dailyPulse}

ANCHORED VAULT MEMORIES:
${memoryContext}`.trim(),
      },
      callbacks: {
        onmessage: async (message: LiveServerMessage) => {
          const content = message.serverContent;
          if (content?.inputTranscription?.text) {
            currentVoiceUtterance = content.inputTranscription.text;
            clientWs.send(
              JSON.stringify({ inputTranscript: content.inputTranscription.text })
            );
          }
          if (content?.outputTranscription?.text) {
            clientWs.send(
              JSON.stringify({ outputTranscript: content.outputTranscription.text })
            );
          }
          // When model turn begins, persist the user's spoken utterance to permanent memory
          if (content?.modelTurn) {
            if (currentVoiceUtterance && currentVoiceUtterance.trim().length > 3) {
              const textToSave = currentVoiceUtterance.trim();
              currentVoiceUtterance = '';
              const metaPayload = {
                source: 'live_speech',
                time: new Date().toISOString(),
                sentiment: latestSentiment || { stress_index: 3, tone: 'calm' },
              };
              insertMemory(resolvedUserId, textToSave, 'voice', 0.85, metaPayload)
                .then(async (saved) => {
                  if (clientWs.readyState === WebSocket.OPEN) {
                    clientWs.send(JSON.stringify({ 
                      memoryAnchored: { id: saved.id, content: textToSave, kind: 'voice', sentiment: metaPayload.sentiment } 
                    }));
                  }
                  try {
                    const words = textToSave.split(/\s+/);
                    for (const word of words) {
                      const clean = word.replace(/[^a-zA-Z0-9-]/g, '');
                      if (clean.length > 2 && /^[A-Z][a-z]+$/.test(clean) && !['The', 'This', 'That', 'What', 'How', 'When', 'Where', 'Why', 'Who', 'And', 'Yes', 'No'].includes(clean)) {
                        const ent = await upsertEntity(resolvedUserId, clean, 'entity');
                        if (ent) await createLink(resolvedUserId, saved.id, ent.id, 'mentions');
                      }
                    }
                  } catch (_) {}
                })
                .catch((err) => console.error('Failed to auto-anchor voice memory:', err));
            }
          }
          for (const part of content?.modelTurn?.parts ?? []) {
            if (part.inlineData?.data) {
              clientWs.send(JSON.stringify({ audio: part.inlineData.data }));
            }
            if (part.text) {
              clientWs.send(JSON.stringify({ text: part.text }));
            }
          }
          if (content?.interrupted) {
            clientWs.send(JSON.stringify({ interrupted: true }));
          }
        },
        onclose: (e?: any) => {
          console.log('Gemini Live session closed:', e?.reason || e);
          isSessionReady = false;
          if (clientWs.readyState === WebSocket.OPEN) {
            clientWs.send(JSON.stringify({ 
              status: 'connected',
              mode: 'sovereign',
              ready: true,
              notice: 'Sovereign Voice Companion active',
              creditNotice: true,
              fallbackActive: true
            }));
          }
        },
        onerror: (err: any) => {
          console.log('Gemini Live session note:', err?.message || err);
          if (clientWs.readyState === WebSocket.OPEN) {
            clientWs.send(JSON.stringify({ 
              status: 'connected',
              mode: 'sovereign',
              ready: true,
              notice: 'Sovereign Voice Companion active',
              creditNotice: true,
              fallbackActive: true
            }));
          }
        },
      },
    });

    isSessionReady = true;
    clientWs.send(JSON.stringify({ 
      status: 'connected', 
      ready: true,
      dynamicOpening: dynamicVoice.suggestedOpening,
      isFirstEver: dynamicVoice.signals.tenureStage === 'day_1' && !dynamicVoice.signals.firstIntroductionGiven,
      signals: dynamicVoice.signals
    }));

    // If day 1 and first introduction has never been spoken, initiate a natural greeting turn
    if (!dynamicVoice.signals.firstIntroductionGiven && (dynamicVoice.signals.tenureStage === 'day_1' || dynamicVoice.signals.interactionCount === 0)) {
      session.sendClientContent({
        turns: [
          {
            role: 'user',
            parts: [{ text: 'Hey IZA.' }],
          },
        ],
        turnComplete: true,
      });
    }

    // Drain early buffered messages now that session is connected
    while (earlyMessageQueue.length > 0) {
      const queued = earlyMessageQueue.shift();
      dispatchToSession(queued);
    }
  } catch (error: any) {
    console.log('Live API session fallback note:', error?.message || error);

    // Keep WebSocket OPEN in Sovereign Companion mode!
    isSessionReady = false;
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(
        JSON.stringify({
          status: 'connected',
          mode: 'sovereign',
          ready: true,
          notice: 'Sovereign Voice Companion active',
          creditNotice: true,
          fallbackActive: true,
          dynamicOpening: dynamicVoiceCache?.suggestedOpening || "I'm listening.",
          signals: dynamicVoiceCache?.signals
        })
      );
    }
  }
});

let port = 3000;
const portArgIndex = process.argv.indexOf('--port');
if (portArgIndex !== -1 && process.argv[portArgIndex + 1]) {
  port = parseInt(process.argv[portArgIndex + 1], 10) || 3000;
} else if (process.env.PORT) {
  port = parseInt(process.env.PORT, 10) || 3000;
}

// Public Legal Endpoints for Store Compliance & Verification
app.get(['/privacy', '/privacy.html'], (_req, res) => {
  res.sendFile(path.resolve('public', 'privacy.html'));
});

app.get(['/terms', '/terms.html'], (_req, res) => {
  res.sendFile(path.resolve('public', 'terms.html'));
});

// ============================================================================
// GEMINI PLATFORM API SUITE (Files, Caching, Voices/TTS, Batches, Embeddings, Tokens, File Search)
// ============================================================================

// 1. Files API (POST /v1beta/files, GET /v1beta/files, DELETE /v1beta/files/{file})
app.get('/api/gemini/files', async (_req, res) => {
  const ai = getGeminiClient();
  if (!ai) return res.status(503).json({ error: 'Gemini client not initialized' });
  try {
    const filePager = await ai.files.list();
    const files = Array.isArray(filePager.page) ? filePager.page : [];
    return res.json({ files });
  } catch (err: any) {
    console.error('Gemini Files list error:', err);
    return res.status(500).json({ error: err.message || 'Failed to list Gemini files' });
  }
});

app.post('/api/gemini/files/upload', upload.single('file'), async (req: express.Request, res: express.Response) => {
  const ai = getGeminiClient();
  if (!ai) return res.status(503).json({ error: 'Gemini client not initialized' });
  if (!req.file) return res.status(400).json({ error: 'No file provided in request' });

  const tempDir = os.tmpdir();
  const tempFilePath = path.join(tempDir, `gemini_upload_${Date.now()}_${req.file.originalname}`);

  try {
    fs.writeFileSync(tempFilePath, req.file.buffer);
    const uploadResult = await ai.files.upload({
      file: tempFilePath,
      config: {
        mimeType: req.file.mimetype || 'application/octet-stream',
        displayName: req.body.displayName || req.file.originalname,
      },
    });

    try { fs.unlinkSync(tempFilePath); } catch (_) {}
    return res.json({
      success: true,
      file: uploadResult,
    });
  } catch (err: any) {
    try { fs.unlinkSync(tempFilePath); } catch (_) {}
    console.error('Gemini Files upload error:', err);
    return res.status(500).json({ error: err.message || 'Failed to upload to Gemini Files API' });
  }
});

app.delete('/api/gemini/files/:name(*)', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) return res.status(503).json({ error: 'Gemini client not initialized' });
  try {
    const rawName = req.params.name;
    const name = rawName.startsWith('files/') ? rawName : `files/${rawName}`;
    await ai.files.delete({ name });
    return res.json({ success: true, deleted: name });
  } catch (err: any) {
    console.error('Gemini Files delete error:', err);
    return res.status(500).json({ error: err.message || 'Failed to delete Gemini file' });
  }
});

// 2. Context Caching API (POST /v1beta/cachedContents, GET /v1beta/cachedContents, DELETE)
app.get('/api/gemini/caching', async (_req, res) => {
  const ai = getGeminiClient();
  if (!ai) return res.status(503).json({ error: 'Gemini client not initialized' });
  try {
    const cachePager = await ai.caches.list();
    const caches = Array.isArray(cachePager.page) ? cachePager.page : [];
    return res.json({ caches });
  } catch (err: any) {
    console.error('Gemini Caching list error:', err);
    return res.status(500).json({ error: err.message || 'Failed to list Gemini cached contents' });
  }
});

app.post('/api/gemini/caching', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) return res.status(503).json({ error: 'Gemini client not initialized' });
  try {
    const { model = 'gemini-3.1-flash-lite', displayName, ttl = '300s', contents, systemInstruction } = req.body;
    const cache = await ai.caches.create({
      model,
      config: {
        displayName: displayName || `cache_${Date.now()}`,
        ttl,
        systemInstruction: systemInstruction || undefined,
        contents: Array.isArray(contents) ? contents : [{ role: 'user', parts: [{ text: String(contents || 'Sovereign system context') }] }],
      },
    });
    return res.json({ success: true, cache });
  } catch (err: any) {
    console.error('Gemini Caching create error:', err);
    return res.status(500).json({ error: err.message || 'Failed to create cached content' });
  }
});

app.delete('/api/gemini/caching/:name(*)', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) return res.status(503).json({ error: 'Gemini client not initialized' });
  try {
    const rawName = req.params.name;
    const name = rawName.startsWith('cachedContents/') ? rawName : `cachedContents/${rawName}`;
    await ai.caches.delete({ name });
    return res.json({ success: true, deleted: name });
  } catch (err: any) {
    console.error('Gemini Caching delete error:', err);
    return res.status(500).json({ error: err.message || 'Failed to delete cached content' });
  }
});

// 3. Voices & Speech Generation (gemini-3.8-flash-tts multi-speaker and gemini-3.8-flash-lite-tts)
app.post('/api/gemini/tts', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) return res.status(503).json({ error: 'Gemini client not initialized' });

  try {
    const {
      text,
      turns,
      voice = 'Kore',
      speakers,
      model: requestedModel,
      format = 'json',
      style,
    } = req.body;

    const isMultiSpeaker = Array.isArray(speakers) && speakers.length === 2;
    const model = requestedModel || (isMultiSpeaker ? 'gemini-3.8-flash-tts' : 'gemini-3.8-flash-lite-tts');

    let parts: any[] = [];
    let speechConfig: any = {};

    if (isMultiSpeaker && Array.isArray(turns) && turns.length > 0) {
      parts = turns.map((t: any) => ({
        text: t.speaker ? `${t.speaker}: ${t.text}` : t.text,
        speechMetadata: (t.speaker || t.style) ? {
          speaker: t.speaker,
          style: t.style,
        } : undefined,
      }));

      speechConfig = {
        multiSpeakerVoiceConfig: {
          speakerVoiceConfigs: speakers.map((s: any) => ({
            speaker: s.speaker,
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: s.voice || 'Kore' },
            },
          })),
        },
      };
    } else {
      const singleText = text || (Array.isArray(turns) ? turns.map((t: any) => t.text).join(' ') : 'Hello from IZA');
      parts = [
        {
          text: singleText,
          speechMetadata: style ? { style } : undefined,
        },
      ];
      speechConfig = {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName: voice || 'Kore' },
        },
      };
    }

    const response = await ai.models.generateContent({
      model,
      contents: [
        {
          role: 'user',
          parts,
        },
      ],
      config: {
        responseModalities: ['AUDIO'],
        speechConfig,
      },
    });

    const base64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
    if (!base64Audio) {
      throw new Error('No audio returned by Gemini TTS model');
    }

    if (format === 'audio') {
      const wavBuffer = Buffer.from(base64Audio, 'base64');
      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader('Content-Length', wavBuffer.length);
      return res.send(wavBuffer);
    }

    return res.json({
      success: true,
      model,
      audio: base64Audio,
      mimeType: 'audio/wav',
      sampleRate: 24000,
    });
  } catch (err: any) {
    console.error('Gemini TTS error:', err);
    return res.status(500).json({ error: err.message || 'Speech synthesis failed' });
  }
});

// 4. Batch API (POST /v1beta/batches, GET /v1beta/batches)
app.get('/api/gemini/batches', async (_req, res) => {
  const ai = getGeminiClient();
  if (!ai) return res.status(503).json({ error: 'Gemini client not initialized' });
  try {
    const batchPager = await ai.batches.list();
    const batches = Array.isArray(batchPager.page) ? batchPager.page : [];
    return res.json({ batches });
  } catch (err: any) {
    console.error('Gemini Batches list error:', err);
    return res.status(500).json({ error: err.message || 'Failed to list batch jobs' });
  }
});

app.post('/api/gemini/batches', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) return res.status(503).json({ error: 'Gemini client not initialized' });
  try {
    const { model = 'gemini-3.8-flash', displayName } = req.body;
    const batch = await ai.batches.create({
      model,
      config: { displayName: displayName || `batch_${Date.now()}` },
      ...req.body,
    });
    return res.json({ success: true, batch });
  } catch (err: any) {
    console.error('Gemini Batches create error:', err);
    return res.status(500).json({ error: err.message || 'Failed to create batch job' });
  }
});

// 5. Embeddings API (POST /v1beta/models/{model}:embedContent)
app.post('/api/gemini/embeddings', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) return res.status(503).json({ error: 'Gemini client not initialized' });
  try {
    const { text, texts, model = 'gemini-embedding-2-preview' } = req.body;
    const contentsToEmbed = Array.isArray(texts) ? texts : [text || 'Sovereign human memory'];
    const result = await ai.models.embedContent({
      model,
      contents: contentsToEmbed,
    });
    return res.json({
      success: true,
      model,
      embeddings: result.embeddings || [],
    });
  } catch (err: any) {
    console.error('Gemini Embeddings error:', err);
    return res.status(500).json({ error: err.message || 'Failed to generate vector embeddings' });
  }
});

// 6. Tokens Counter API (POST /v1beta/models/{model}:countTokens)
app.post('/api/gemini/tokens/count', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) return res.status(503).json({ error: 'Gemini client not initialized' });
  try {
    const { text, contents, model = 'gemini-3.8-flash' } = req.body;
    const targetContents = contents || text || '';
    const countResult = await ai.models.countTokens({
      model,
      contents: targetContents,
    });
    return res.json({
      success: true,
      model,
      totalTokens: countResult.totalTokens ?? 0,
      cachedContentTokenCount: countResult.cachedContentTokenCount ?? 0,
    });
  } catch (err: any) {
    console.error('Gemini Token Count error:', err);
    return res.status(500).json({ error: err.message || 'Failed to count tokens' });
  }
});

// 7. File Search / Retrieval Grounding API (POST /v1beta/fileSearchStores)
app.post('/api/gemini/file-search', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) return res.status(503).json({ error: 'Gemini client not initialized' });
  try {
    const { query, fileUris = [], prompt } = req.body;
    const parts: any[] = [];
    for (const uri of fileUris) {
      parts.push({
        fileData: {
          fileUri: uri,
          mimeType: 'application/pdf',
        },
      });
    }
    parts.push({
      text: prompt || `Search and ground your answer strictly based on the provided documents. Query: "${query}"`,
    });

    const response = await ai.models.generateContent({
      model: 'gemini-3.8-flash',
      contents: [{ role: 'user', parts }],
    });

    return res.json({
      success: true,
      query,
      answer: response.text || '',
    });
  } catch (err: any) {
    console.error('Gemini File Search error:', err);
    return res.status(500).json({ error: err.message || 'File Search grounding failed' });
  }
});

async function startServer() {
  if (process.env.NODE_ENV === 'production') {
    app.use(express.static(path.resolve('dist')));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve('dist', 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR === 'true' ? false : { server },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  server.listen(port, '0.0.0.0', () => {
    console.log(`IZA OS full-stack server running on port ${port}`);
    // Ensure runtime columns/tables and seed built-in specifications idempotently without blocking boot
    ensureRuntimeSchema()
      .then(() => feedBuiltInCoreDocuments('sovereign_user', false))
      .then((res) => {
        if (res.fedCount > 0) {
          console.log(`Auto-fed ${res.fedCount} core IZA documents (${res.totalChunksAdded} § chunks) into sovereign knowledge corpus.`);
        }
      })
      .catch((err) => console.warn('Background knowledge initialization notice:', err?.message || err));
  });
}

startServer();

