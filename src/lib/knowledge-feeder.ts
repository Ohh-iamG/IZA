import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { pool } from '../db/index.ts';
import { insertMemory, upsertEntity, createLink } from '../db/users.ts';

export type KnowledgeDomain = 'personal' | 'health' | 'work' | 'study';

export interface StructuredDocumentInput {
  title: string;
  content: string;
  domain?: KnowledgeDomain;
  fileName?: string;
  horizonTag?: string; // 1Y | 5Y | 10Y | 20Y | 30Y | lifetime
  docGroupId?: string;
  replaceExisting?: boolean;
  source?: string;
}

export interface IngestedDocumentSummary {
  docGroupId: string;
  title: string;
  fileName: string;
  domain: KnowledgeDomain;
  horizonTag: string;
  chunkCount: number;
  skippedSecretChunks: number;
  firstMemoryId: number | null;
}

export interface DocumentLibraryEntry {
  docGroupId: string;
  title: string;
  fileName: string;
  domain: KnowledgeDomain;
  horizonTag: string;
  chunkCount: number;
  snippet: string;
  capturedAt: string;
}

export interface KnowledgeMatch {
  id: number;
  title: string;
  fileName: string;
  sourceChunk: string;
  content: string;
  summary: string;
  kind: string;
  domain: string;
  horizonTag: string;
  capturedAt: string;
  score: number;
  isOldHistorical: boolean;
}

// ---------------------------------------------------------------------------
// MEM-INGEST-003 Secret Protection Guard (Never leak raw credentials into RAG)
// ---------------------------------------------------------------------------
const PROHIBITED_SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/i,
  /\bsk-[A-Za-z0-9_-]{24,}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\b(?:bank\s*pin|atm\s*pin|cvv\s*code)\s*[:=]\s*\d{3,8}\b/i,
  /\bseed\s*phrase\s*[:=]\s*(?:[a-z]+\s+){11,}/i,
];

export function containsProhibitedSecret(text: string): boolean {
  if (!text) return false;
  return PROHIBITED_SECRET_PATTERNS.some((rx) => rx.test(text));
}

// ---------------------------------------------------------------------------
// Multi-Format Text Extractor (Markdown, TXT, JSON, CSV, HTML, PDF streams)
// ---------------------------------------------------------------------------
export function extractTextFromBuffer(
  buffer: Buffer,
  mimeType: string = '',
  fileName: string = 'document.txt'
): string {
  if (!buffer || buffer.length === 0) return '';

  const lowerName = fileName.toLowerCase();
  const isPdf = mimeType.includes('pdf') || lowerName.endsWith('.pdf');

  if (!isPdf) {
    let raw = buffer.toString('utf-8');
    if (lowerName.endsWith('.html') || lowerName.endsWith('.htm')) {
      raw = raw
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+\n/g, '\n');
    }
    return raw.replace(/\u0000/g, '').trim();
  }

  // Lightweight readable-text extraction for uncompressed or text-stream PDFs
  const latin = buffer.toString('latin1');
  const extractedParts: string[] = [];

  // 1. Extract literal strings inside PDF text operators (Tj / TJ)
  const tjMatches = latin.match(/\(([^()\\]{3,300})\)\s*(?:Tj|'|")/g) || [];
  for (const m of tjMatches) {
    const inner = m.replace(/\)\s*(?:Tj|'|")$/, '').slice(1).trim();
    if (inner && /[a-zA-Z0-9]{2,}/.test(inner)) {
      extractedParts.push(inner);
    }
  }

  // 2. Also collect contiguous printable runs if Tj extraction is sparse
  if (extractedParts.join(' ').length < 150) {
    const printable = latin
      .replace(/[^\x20-\x7E\r\n]/g, ' ')
      .replace(/\b(?:obj|endobj|stream|endstream|xref|trailer|startxref|\/Type|\/Page|\/Font|\/Filter|\/Length|\/FlateDecode)\b/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (printable.length > 40) {
      extractedParts.push(printable.slice(0, 60000));
    }
  }

  const combined = extractedParts.join(' ').replace(/\s{2,}/g, ' ').trim();
  if (combined.length < 30) {
    return `[Uploaded PDF Document: ${fileName} (${Math.ceil(buffer.length / 1024)} KB)] — Binary compressed PDF indexed for vault reference. Paste key sections as Markdown/Text for full section § recall.`;
  }
  return combined;
}

// ---------------------------------------------------------------------------
// Semantic Section Chunker (~1,100 chars per chunk preserving headings)
// ---------------------------------------------------------------------------
export interface DocumentChunk {
  heading: string;
  body: string;
  index: number;
  total: number;
}

export function chunkDocumentContent(
  title: string,
  rawContent: string,
  maxChunkChars: number = 1100
): DocumentChunk[] {
  const clean = (rawContent || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return [];

  // Split by Markdown / numbered headings when possible
  const lines = clean.split('\n');
  const sections: Array<{ heading: string; text: string }> = [];
  let currentHeading = title;
  let bufferLines: string[] = [];

  const flushSection = () => {
    const body = bufferLines.join('\n').trim();
    if (body.length > 0) {
      sections.push({ heading: currentHeading, text: body });
    }
    bufferLines = [];
  };

  for (const line of lines) {
    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/) || line.match(/^(Part\s+\d+[:.].+|Section\s+\d+[:.].+|={4,}.+|LIFE-\d+[:.].+)$/i);
    if (headingMatch && !line.startsWith('====')) {
      flushSection();
      currentHeading = (headingMatch[2] || headingMatch[1] || title).trim().slice(0, 100);
    } else if (!/^={5,}$/.test(line.trim())) {
      bufferLines.push(line);
    }
  }
  flushSection();

  if (sections.length === 0) {
    sections.push({ heading: title, text: clean });
  }

  // Sub-split sections larger than maxChunkChars along paragraph or sentence boundaries
  const rawChunks: Array<{ heading: string; body: string }> = [];
  for (const sec of sections) {
    if (sec.text.length <= maxChunkChars) {
      rawChunks.push({ heading: sec.heading, body: sec.text });
      continue;
    }

    const paragraphs = sec.text.split(/\n{2,}/);
    let current = '';
    for (const para of paragraphs) {
      if ((current + '\n\n' + para).length <= maxChunkChars) {
        current = current ? `${current}\n\n${para}` : para;
      } else {
        if (current) {
          rawChunks.push({ heading: sec.heading, body: current });
          current = '';
        }
        if (para.length <= maxChunkChars) {
          current = para;
        } else {
          // Sentence/length fallback split
          let cursor = 0;
          while (cursor < para.length) {
            const slice = para.slice(cursor, cursor + maxChunkChars).trim();
            if (slice) rawChunks.push({ heading: sec.heading, body: slice });
            cursor += maxChunkChars - 80;
          }
        }
      }
    }
    if (current) {
      rawChunks.push({ heading: sec.heading, body: current });
    }
  }

  const total = rawChunks.length;
  return rawChunks.map((c, idx) => ({
    heading: c.heading,
    body: c.body,
    index: idx + 1,
    total,
  }));
}

function getDomainSpatialLabel(domain: KnowledgeDomain): string {
  switch (domain) {
    case 'health':
      return 'Carer & Support (Health & Care)';
    case 'study':
      return 'Study & Reference Files';
    case 'personal':
      return 'Personal Vault (Life & Reflection)';
    case 'work':
    default:
      return 'Work & Knowledge Store (Custom Document RAG)';
  }
}

function makeDocGroupId(fileName: string, title: string): string {
  const slug = (fileName || title || 'doc')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  const hash = crypto
    .createHash('sha1')
    .update(`${fileName}::${title}`)
    .digest('hex')
    .slice(0, 8);
  return `doc_${slug}_${hash}`;
}

// ---------------------------------------------------------------------------
// Structured Ingestion & Batch Multi-Document Feeder
// ---------------------------------------------------------------------------
export async function ingestStructuredDocument(
  userId: string = 'sovereign_user',
  doc: StructuredDocumentInput
): Promise<IngestedDocumentSummary> {
  const domain: KnowledgeDomain =
    doc.domain && ['personal', 'health', 'work', 'study'].includes(doc.domain)
      ? doc.domain
      : 'work';
  const title = (doc.title || doc.fileName || 'Untitled Document').trim();
  const fileName = (doc.fileName || `${title.replace(/\s+/g, '_')}.md`).trim();
  const horizonTag = doc.horizonTag || '1Y–30Y';
  const docGroupId = doc.docGroupId || makeDocGroupId(fileName, title);

  if (doc.replaceExisting !== false) {
    await pool
      .query(
        `DELETE FROM memory
         WHERE user_id = $1 AND kind = 'document'
           AND (meta->>'docGroupId' = $2 OR meta->>'fileName' = $3)`,
        [userId, docGroupId, fileName]
      )
      .catch(() => {});
  }

  const chunks = chunkDocumentContent(title, doc.content, 1100);
  let ingestedCount = 0;
  let skippedSecretChunks = 0;
  let firstMemoryId: number | null = null;
  const spatialAnchor = getDomainSpatialLabel(domain);

  for (const chunk of chunks) {
    if (containsProhibitedSecret(chunk.body)) {
      skippedSecretChunks++;
      continue;
    }

    const sourceChunk = `${fileName} §${chunk.index}/${chunk.total}`;
    const formattedContent = `[${spatialAnchor}]: ${title} — ${chunk.heading} (${sourceChunk})\n${chunk.body}`;

    const inserted = await insertMemory(userId, formattedContent, 'document', 0.92, {
      isDocument: true,
      userId,
      docGroupId,
      title,
      sectionHeading: chunk.heading,
      fileName,
      domain,
      horizonTag,
      chunkIndex: chunk.index,
      totalChunks: chunk.total,
      chunkCount: chunk.total,
      sourceChunk,
      spatialAnchor,
      source: doc.source || 'knowledge_feeder',
      confidenceState: 'confirmed',
      consentState: 'remember',
      temporalState: 'current',
    });

    if (firstMemoryId === null && inserted?.id) {
      firstMemoryId = inserted.id;
    }
    ingestedCount++;
  }

  // Link primary document entity cleanly without bloating links
  if (firstMemoryId) {
    try {
      const ent = await upsertEntity(title.slice(0, 64), 'document', [], `${fileName} (${ingestedCount} chunks)`, userId);
      if (ent) {
        await createLink(userId, firstMemoryId, ent.id, 'documents');
      }
    } catch (_) {}
  }

  return {
    docGroupId,
    title,
    fileName,
    domain,
    horizonTag,
    chunkCount: ingestedCount,
    skippedSecretChunks,
    firstMemoryId,
  };
}

export async function ingestBatchDocuments(
  userId: string = 'sovereign_user',
  docs: StructuredDocumentInput[]
): Promise<{
  totalDocuments: number;
  totalChunks: number;
  skippedSecretChunks: number;
  results: IngestedDocumentSummary[];
}> {
  const results: IngestedDocumentSummary[] = [];
  let totalChunks = 0;
  let skippedSecretChunks = 0;

  for (const doc of docs) {
    if (!doc?.content || !doc.content.trim()) continue;
    const summary = await ingestStructuredDocument(userId, doc);
    results.push(summary);
    totalChunks += summary.chunkCount;
    skippedSecretChunks += summary.skippedSecretChunks;
  }

  return {
    totalDocuments: results.length,
    totalChunks,
    skippedSecretChunks,
    results,
  };
}

// ---------------------------------------------------------------------------
// Core Built-In Architecture & Specification Feeder (Idempotent Boot + Manual)
// ---------------------------------------------------------------------------
interface CoreDocDefinition {
  relPath: string;
  title: string;
  domain: KnowledgeDomain;
  horizonTag: string;
  docGroupId: string;
}

export const BUILT_IN_CORE_DOCS: CoreDocDefinition[] = [
  {
    relPath: 'docs/IZA_MASTER_LANGUAGE_AND_LIFETIME_SPEC.md',
    title: 'IZA Master Language, Voice Manners, Proactive Engine & 1–30 Year Architecture',
    domain: 'work',
    horizonTag: '1Y–30Y',
    docGroupId: 'core_iza_master_language_lifetime_spec',
  },
  {
    relPath: 'IZA_BUILD_CHEATSHEET.md',
    title: 'IZA Build & Installed Functions Cheat Sheet',
    domain: 'work',
    horizonTag: '1Y',
    docGroupId: 'core_iza_build_cheatsheet',
  },
  {
    relPath: 'README.md',
    title: 'IZA Sovereign OS Overview & Architecture',
    domain: 'work',
    horizonTag: '1Y',
    docGroupId: 'core_iza_readme',
  },
  {
    relPath: 'docs/PRIVACY_POLICY.md',
    title: 'IZA Production Privacy Policy & WA Surveillance Compliance',
    domain: 'personal',
    horizonTag: 'lifetime',
    docGroupId: 'core_iza_privacy_policy',
  },
  {
    relPath: 'docs/APP_STORE_SUBMISSION_GUIDE.md',
    title: 'IZA App Store & Play Store Submission Guide',
    domain: 'work',
    horizonTag: '1Y',
    docGroupId: 'core_iza_app_store_guide',
  },
  {
    relPath: 'docs/APP_STORE_REVIEWER_NOTES.txt',
    title: 'IZA Store Reviewer Notes & Account Verification',
    domain: 'work',
    horizonTag: '1Y',
    docGroupId: 'core_iza_reviewer_notes',
  },
  {
    relPath: 'docs/PLATFORM_CONFIGURATIONS.md',
    title: 'IZA Platform Configurations & Native Bridge Specs',
    domain: 'work',
    horizonTag: '5Y',
    docGroupId: 'core_iza_platform_configs',
  },
  {
    relPath: 'docs/WELCOME_EMAIL.md',
    title: 'IZA Early Access & Onboarding Voice Guide',
    domain: 'personal',
    horizonTag: '1Y',
    docGroupId: 'core_iza_welcome_email',
  },
  {
    relPath: 'agents/filing-agent/README.md',
    title: 'Universal Agent Folder Standard — Filing Agent Architecture',
    domain: 'work',
    horizonTag: '10Y',
    docGroupId: 'core_iza_filing_agent_readme',
  },
  {
    relPath: 'agents/filing-agent/04_BOUNDARIES/permissions.md',
    title: 'Filing Agent Boundary Permissions & Scope Rules',
    domain: 'work',
    horizonTag: '10Y',
    docGroupId: 'core_iza_filing_agent_permissions',
  },
];

export async function feedBuiltInCoreDocuments(
  userId: string = 'sovereign_user',
  force: boolean = false
): Promise<{
  fedCount: number;
  skippedAlreadyPresent: number;
  totalChunksAdded: number;
  details: IngestedDocumentSummary[];
}> {
  let existingGroupIds = new Set<string>();
  if (!force) {
    try {
      const res = await pool.query(
        `SELECT DISTINCT meta->>'docGroupId' as doc_group_id
         FROM memory
         WHERE user_id = $1 AND kind = 'document' AND meta->>'docGroupId' IS NOT NULL`,
        [userId]
      );
      existingGroupIds = new Set(res.rows.map((r: any) => String(r.doc_group_id)));
    } catch (_) {}
  }

  let fedCount = 0;
  let skippedAlreadyPresent = 0;
  let totalChunksAdded = 0;
  const details: IngestedDocumentSummary[] = [];

  for (const def of BUILT_IN_CORE_DOCS) {
    if (!force && existingGroupIds.has(def.docGroupId)) {
      skippedAlreadyPresent++;
      continue;
    }

    const fullPath = path.resolve(def.relPath);
    if (!fs.existsSync(fullPath)) continue;

    try {
      const content = fs.readFileSync(fullPath, 'utf-8');
      if (!content || !content.trim()) continue;

      const summary = await ingestStructuredDocument(userId, {
        title: def.title,
        content,
        domain: def.domain,
        fileName: path.basename(def.relPath),
        horizonTag: def.horizonTag,
        docGroupId: def.docGroupId,
        replaceExisting: true,
        source: 'core_spec_bundle',
      });
      fedCount++;
      totalChunksAdded += summary.chunkCount;
      details.push(summary);
    } catch (err) {
      console.warn(`Notice feeding core document ${def.relPath}:`, (err as any)?.message || err);
    }
  }

  return {
    fedCount,
    skippedAlreadyPresent,
    totalChunksAdded,
    details,
  };
}

// ---------------------------------------------------------------------------
// Document Library Listing & Deletion
// ---------------------------------------------------------------------------
export async function getDocumentLibrary(userId: string = 'sovereign_user'): Promise<DocumentLibraryEntry[]> {
  try {
    const res = await pool.query(
      `SELECT id, content, summary, source, meta, captured_at
       FROM memory
       WHERE user_id = $1 AND kind = 'document' AND (is_archived IS NULL OR is_archived = false)
       ORDER BY captured_at DESC
       LIMIT 600`,
      [userId]
    );

    const groups = new Map<string, DocumentLibraryEntry>();
    for (const row of res.rows) {
      const meta = (row.meta || {}) as any;
      const docGroupId = String(meta.docGroupId || meta.fileName || `doc_${row.id}`);
      const title = String(meta.title || row.content.split('\n')[0].replace(/^\[.*?\]:\s*/, '').slice(0, 80));
      const fileName = String(meta.fileName || row.source || 'document.txt');
      const domain = (['personal', 'health', 'work', 'study'].includes(meta.domain) ? meta.domain : 'work') as KnowledgeDomain;
      const horizonTag = String(meta.horizonTag || '1Y–30Y');

      const existing = groups.get(docGroupId);
      if (existing) {
        existing.chunkCount += 1;
      } else {
        const cleanBody = String(row.content || '')
          .replace(/^\[.*?\]:.*?\n/, '')
          .trim()
          .slice(0, 180);
        groups.set(docGroupId, {
          docGroupId,
          title,
          fileName,
          domain,
          horizonTag,
          chunkCount: 1,
          snippet: cleanBody || row.summary || '',
          capturedAt: new Date(row.captured_at || Date.now()).toISOString(),
        });
      }
    }

    return Array.from(groups.values());
  } catch (err) {
    console.warn('getDocumentLibrary error:', err);
    return [];
  }
}

export async function deleteDocumentGroup(
  userId: string = 'sovereign_user',
  docGroupId: string
): Promise<{ deletedChunks: number }> {
  try {
    const res = await pool.query(
      `DELETE FROM memory
       WHERE user_id = $1 AND kind = 'document'
         AND (meta->>'docGroupId' = $2 OR id::text = $2)`,
      [userId, docGroupId]
    );
    return { deletedChunks: res.rowCount || 0 };
  } catch (err) {
    console.warn('deleteDocumentGroup error:', err);
    return { deletedChunks: 0 };
  }
}

// ---------------------------------------------------------------------------
// Knowledge & Document Search for Conversational & Voice Answers (Sovereign + Gemini)
// ---------------------------------------------------------------------------
export function isExplicitSpecOrArchitectureQuery(query: string): boolean {
  const q = (query || '').toLowerCase();
  return /\b(memory zone|zones|golden migration|proactive level|three speeds|three lifetimes|lifetime memory|privacy policy|surveillance act|build sheet|cheat sheet|app store|reviewer|filing agent|folder standard|mem-core|life-00|evolution|horizon|architecture|specification|spec|iza rule|why don'?t you say|why do you avoid|here to help|permission|consent protocol)\b/i.test(q);
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'what', 'when', 'where',
  'which', 'about', 'into', 'your', 'just', 'like', 'know', 'does', 'did', 'are', 'was',
  'were', 'will', 'would', 'could', 'should', 'can', 'how', 'why', 'who', 'you', 'iza',
  'tell', 'please', 'explain', 'give', 'show', 'am', 'is', 'be', 'do', 'say', 'saying',
  'avoid', 'never', 'always', 'mean', 'means', 'good', 'morning', 'afternoon', 'evening',
  'night', 'today', 'day', 'time', 'going', 'doing', 'getting', 'hey', 'hello', 'really',
  'talk', 'talking', 'speak', 'speaking', 'naturally', 'natural', 'prompt', 'prompts',
]);

export async function searchKnowledgeForAnswer(
  userId: string = 'sovereign_user',
  query: string,
  limit: number = 5,
  options?: { includeCoreSpecs?: boolean }
): Promise<KnowledgeMatch[]> {
  const cleanQuery = (query || '').trim().toLowerCase();
  if (!cleanQuery) return [];

  const allowCoreSpecs = options?.includeCoreSpecs ?? isExplicitSpecOrArchitectureQuery(cleanQuery);
  const allWords = cleanQuery.split(/[^a-z0-9]+/).filter((w) => w.length >= 2);
  const tokens = allWords.filter((t) => !STOPWORDS.has(t));

  if (tokens.length === 0 && cleanQuery.length < 10) {
    return [];
  }

  // Build consecutive 2-word and 3-word phrases for high-precision spec matching
  const phrases: Array<{ text: string; weight: number }> = [];
  for (let i = 0; i < allWords.length - 1; i++) {
    const two = `${allWords[i]} ${allWords[i + 1]}`;
    const hasTopicWord = !STOPWORDS.has(allWords[i]) || !STOPWORDS.has(allWords[i + 1]);
    if (two.length >= 6 && hasTopicWord) phrases.push({ text: two, weight: 2.2 });
    if (i < allWords.length - 2) {
      const three = `${allWords[i]} ${allWords[i + 1]} ${allWords[i + 2]}`;
      if (three.length >= 9 && hasTopicWord) phrases.push({ text: three, weight: 4.5 });
    }
  }

  try {
    const res = await pool.query(
      `SELECT id, content, summary, kind, salience, source, meta, captured_at
       FROM memory
       WHERE user_id = $1
         AND (is_archived IS NULL OR is_archived = false)
         AND COALESCE(meta->>'consentState', 'remember') NOT IN ('vault', 'deleted', 'forget_requested')
       ORDER BY
         CASE WHEN kind = 'document' THEN 0 ELSE 1 END,
         captured_at DESC
       LIMIT 500`,
      [userId]
    );

    const nowMs = Date.now();
    const matches: KnowledgeMatch[] = [];
    const cleanNormalized = cleanQuery.replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

    for (const row of res.rows) {
      const meta = (row.meta || {}) as any;
      const isCoreSpec =
        meta.source === 'built_in_core_spec' ||
        String(meta.docGroupId || '').startsWith('core_iza_');

      // Keep internal IZA architecture/spec docs out of ordinary personal queries unless explicitly requested
      if (isCoreSpec && !allowCoreSpecs) {
        continue;
      }

      const contentStr = String(row.content || '');
      const contentLower = contentStr.toLowerCase();
      const contentNormalized = contentLower.replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

      // Never echo back the exact prompt the user just spoke/typed
      if (row.kind !== 'document' && (contentNormalized === cleanNormalized || contentLower.trim() === cleanQuery)) {
        continue;
      }

      const title = String(meta.title || row.source || 'Vault Note');
      const titleLower = title.toLowerCase();
      const headingLower = String(meta.sectionHeading || '').toLowerCase();

      let score = 0;

      // Full phrase bonus
      if (cleanQuery.length >= 6 && contentLower.includes(cleanQuery)) {
        score += 6.0;
      }
      if (cleanQuery.length >= 6 && titleLower.includes(cleanQuery)) {
        score += 4.5;
      }

      // Consecutive n-gram phrase bonuses
      for (const p of phrases) {
        if (contentNormalized.includes(p.text)) {
          score += p.weight;
        }
      }

      // Token overlap scoring
      let matchedTokens = 0;
      for (const tok of tokens) {
        if (titleLower.includes(tok) || headingLower.includes(tok)) {
          score += 2.2;
          matchedTokens++;
        } else if (contentLower.includes(tok)) {
          score += 1.25;
          matchedTokens++;
        }
      }

      if (matchedTokens === 0 && score < 2.2) {
        continue;
      }

      // Require higher relevance before interrupting with a document quote
      if (row.kind === 'document' && score < 2.4 && matchedTokens < 2) {
        continue;
      }

      // Authoritative user-uploaded or requested documents outrank casual voice logs on ties
      if (row.kind === 'document') score += 1.5;
      if (row.kind === 'voice_text' || meta.source === 'live_modal_text') score -= 1.2;
      score += Number(row.salience || 0.5) * 0.3;

      const capturedAt = new Date(row.captured_at || nowMs);
      const ageDays = (nowMs - capturedAt.getTime()) / (1000 * 60 * 60 * 24);
      const isOldHistorical =
        row.kind !== 'document' && (ageDays > 180 || meta.temporalState === 'historical' || meta.temporalState === 'needs_reconfirmation');

      matches.push({
        id: Number(row.id),
        title,
        fileName: String(meta.fileName || row.source || 'Vault Note'),
        sourceChunk: String(meta.sourceChunk || (row.kind === 'document' ? `${meta.fileName || title} §1` : `Memory #${row.id}`)),
        content: contentStr.replace(/^\[.*?\]:.*?\n/, '').trim(),
        summary: String(row.summary || ''),
        kind: String(row.kind || 'note'),
        domain: String(meta.domain || 'personal'),
        horizonTag: String(meta.horizonTag || '1Y'),
        capturedAt: capturedAt.toISOString(),
        score,
        isOldHistorical,
      });
    }

    matches.sort((a, b) => b.score - a.score);
    return matches.slice(0, limit);
  } catch (err) {
    console.warn('searchKnowledgeForAnswer error:', err);
    return [];
  }
}
