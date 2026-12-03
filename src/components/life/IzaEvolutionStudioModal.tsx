import React, { useState, useEffect, useRef } from 'react';
import {
  X,
  Clock,
  Volume2,
  BookOpen,
  UploadCloud,
  Check,
  Loader2,
  Trash2,
  Plus,
  Play,
  Sparkles,
  FileText,
  Sliders,
  CheckCircle2,
  Send,
  Layers,
} from 'lucide-react';
import { apiFetch } from '../../lib/api';
import { GeminiLiveClient } from '../../lib/live-audio';

export interface HorizonBlueprintView {
  id: 'year_1' | 'year_5' | 'year_10' | 'year_20' | 'year_30';
  yearsLabel: string;
  title: string;
  subtitle: string;
  minDays: number;
  memoryDepth: number;
  languageSignature: string;
  thenVsNowRule: string;
  abilities: string[];
  sampleLine: string;
}

export interface LanguageConfigView {
  locale: string;
  toneStyle: 'warm_peer' | 'grounded_calm' | 'direct_concise' | 'reflective_wise';
  responseLength: 'minimal' | 'adaptive' | 'detailed';
  horizonOverride: 'auto' | 'year_1' | 'year_5' | 'year_10' | 'year_20' | 'year_30';
  thenNotNowStrict: boolean;
  citeDocuments: boolean;
  contractionsEnabled: boolean;
  customVoiceNotes: string;
}

interface CommitmentItem {
  id: number;
  owner: string;
  objective: string;
  horizon: string;
  status: string;
  completion_conditions?: string;
  created_at?: string;
}

interface DocLibraryEntry {
  docGroupId: string;
  title: string;
  fileName: string;
  domain: string;
  horizonTag: string;
  chunkCount: number;
  snippet: string;
  capturedAt: string;
}

interface IzaEvolutionStudioModalProps {
  isOpen: boolean;
  initialTab?: 'horizons' | 'language' | 'feed';
  onClose: () => void;
  onKnowledgeUpdated?: () => void;
}

const DEFAULT_CONFIG: LanguageConfigView = {
  locale: 'en-AU',
  toneStyle: 'warm_peer',
  responseLength: 'adaptive',
  horizonOverride: 'auto',
  thenNotNowStrict: true,
  citeDocuments: true,
  contractionsEnabled: true,
  customVoiceNotes: '',
};

export const IzaEvolutionStudioModal: React.FC<IzaEvolutionStudioModalProps> = ({
  isOpen,
  initialTab = 'horizons',
  onClose,
  onKnowledgeUpdated,
}) => {
  const [activeTab, setActiveTab] = useState<'horizons' | 'language' | 'feed'>(initialTab);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const [blueprints, setBlueprints] = useState<HorizonBlueprintView[]>([]);
  const [activeHorizon, setActiveHorizon] = useState<string>('year_1');
  const [tenureDays, setTenureDays] = useState<number>(0);
  const [config, setConfig] = useState<LanguageConfigView>(DEFAULT_CONFIG);
  const [recentVoicePatterns, setRecentVoicePatterns] = useState<{
    recentOpenings: string[];
    recentAcknowledgements: string[];
  }>({ recentOpenings: [], recentAcknowledgements: [] });

  // Commitments
  const [commitments, setCommitments] = useState<CommitmentItem[]>([]);
  const [newCommitmentText, setNewCommitmentText] = useState('');
  const [newCommitmentHorizon, setNewCommitmentHorizon] = useState('1_year');
  const [addingCommitment, setAddingCommitment] = useState(false);

  // Voice & Document Sandbox
  const [sandboxPrompt, setSandboxPrompt] = useState('');
  const [sandboxResult, setSandboxResult] = useState<{
    reply: string;
    matchedSources: Array<{ title: string; sourceChunk: string }>;
  } | null>(null);
  const [sandboxLoading, setSandboxLoading] = useState(false);

  // Proactive Engine Simulator
  const [proactiveTopic, setProactiveTopic] = useState('Rego renewal due next Friday');
  const [proactiveUrgency, setProactiveUrgency] = useState(2);
  const [proactiveDismissed, setProactiveDismissed] = useState(false);
  const [proactivePreview, setProactivePreview] = useState<any>(null);

  // Bulk Document Feeder
  const [library, setLibrary] = useState<DocLibraryEntry[]>([]);
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [feederDomain, setFeederDomain] = useState<'work' | 'study' | 'health' | 'personal'>('work');
  const [feederHorizon, setFeederHorizon] = useState('1Y–30Y');
  const [largeTitle, setLargeTitle] = useState('');
  const [largeText, setLargeText] = useState('');
  const [feedingInProgress, setFeedingInProgress] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab, isOpen]);

  const loadEvolutionData = async () => {
    setLoading(true);
    try {
      const [evoRes, libRes] = await Promise.all([
        apiFetch('/api/iza/evolution'),
        apiFetch('/api/documents/library'),
      ]);
      const evo = await evoRes.json();
      const lib = await libRes.json();

      if (Array.isArray(evo?.blueprints)) setBlueprints(evo.blueprints);
      if (evo?.activeHorizon) setActiveHorizon(evo.activeHorizon);
      if (typeof evo?.tenureDays === 'number') setTenureDays(evo.tenureDays);
      if (evo?.languageConfig) setConfig({ ...DEFAULT_CONFIG, ...evo.languageConfig });
      if (evo?.recentVoicePatterns) setRecentVoicePatterns(evo.recentVoicePatterns);
      if (Array.isArray(evo?.commitments)) setCommitments(evo.commitments);
      if (Array.isArray(lib?.documents)) setLibrary(lib.documents);
    } catch (err) {
      console.warn('Failed to load IZA evolution studio data:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (isOpen) {
      loadEvolutionData();
    }
  }, [isOpen]);

  const speakPreview = (text: string) => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    try {
      window.speechSynthesis.resume();
      window.speechSynthesis.cancel();
      const clean = GeminiLiveClient.cleanTextForSpeech(text);
      if (!clean) return;
      const utt = new SpeechSynthesisUtterance(clean);
      utt.rate = 0.98;
      utt.lang = config.locale || 'en-AU';
      const voices = window.speechSynthesis.getVoices();
      const langBase = (config.locale || 'en-AU').toLowerCase().split('-')[0];
      const match =
        voices.find((v) => v.lang.toLowerCase() === (config.locale || 'en-AU').toLowerCase() && (v.name.includes('Natural') || v.name.includes('Google'))) ||
        voices.find((v) => v.lang.toLowerCase() === (config.locale || 'en-AU').toLowerCase()) ||
        voices.find((v) => v.lang.toLowerCase().startsWith(langBase));
      if (match) utt.voice = match;
      (window as any).__activeIzaStudioUtterance = utt;
      window.speechSynthesis.speak(utt);
    } catch (_) {}
  };

  const handleSaveConfig = async (nextConfig: LanguageConfigView) => {
    setConfig(nextConfig);
    setSaving(true);
    try {
      const res = await apiFetch('/api/iza/evolution', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(nextConfig),
      });
      const data = await res.json();
      if (data?.activeHorizon) setActiveHorizon(data.activeHorizon);
      setStatusMessage('Language & horizon calibration saved.');
      setTimeout(() => setStatusMessage(null), 3000);
    } catch (err) {
      console.warn('Save evolution error:', err);
    } finally {
      setSaving(false);
    }
  };

  const handleCreateCommitment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newCommitmentText.trim() || addingCommitment) return;
    setAddingCommitment(true);
    try {
      const res = await apiFetch('/api/commitments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          objective: newCommitmentText.trim(),
          horizon: newCommitmentHorizon,
        }),
      });
      const item = await res.json();
      if (item?.id) {
        setCommitments((prev) => [item, ...prev]);
        setNewCommitmentText('');
      }
    } finally {
      setAddingCommitment(false);
    }
  };

  const handleToggleCommitment = async (item: CommitmentItem) => {
    const nextStatus = item.status === 'completed' ? 'active' : 'completed';
    const res = await apiFetch(`/api/commitments/${item.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: nextStatus }),
    });
    const updated = await res.json();
    if (updated?.id) {
      setCommitments((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
    }
  };

  const handleDeleteCommitment = async (id: number) => {
    await apiFetch(`/api/commitments/${id}`, { method: 'DELETE' });
    setCommitments((prev) => prev.filter((c) => c.id !== id));
  };

  const handleRunSandbox = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sandboxPrompt.trim() || sandboxLoading) return;
    setSandboxLoading(true);
    try {
      const res = await apiFetch('/api/iza/preview-voice', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: sandboxPrompt.trim() }),
      });
      const data = await res.json();
      if (data?.reply) {
        setSandboxResult({
          reply: data.reply,
          matchedSources: data.matchedSources || [],
        });
        if (data.recentVoicePatterns) {
          setRecentVoicePatterns(data.recentVoicePatterns);
        }
        speakPreview(data.reply);
      }
    } finally {
      setSandboxLoading(false);
    }
  };

  const handleEvaluateProactive = async () => {
    const res = await apiFetch('/api/iza/proactive-evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic: proactiveTopic,
        urgency: proactiveUrgency,
        dismissedRecently: proactiveDismissed,
      }),
    });
    const data = await res.json();
    setProactivePreview(data);
  };

  const handleFeedBatch = async () => {
    if (selectedFiles.length === 0 && !largeText.trim()) return;
    setFeedingInProgress(true);
    try {
      let res: Response;
      if (selectedFiles.length > 0) {
        const formData = new FormData();
        selectedFiles.forEach((f) => formData.append('files', f));
        formData.append('domain', feederDomain);
        formData.append('horizonTag', feederHorizon);
        if (largeText.trim()) {
          formData.append('largeText', largeText.trim());
          formData.append('title', largeTitle.trim() || 'Pasted Specification Corpus');
        }
        res = await apiFetch('/api/documents/batch-ingest', {
          method: 'POST',
          body: formData,
        });
      } else {
        res = await apiFetch('/api/documents/batch-ingest', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: largeTitle.trim() || 'IZA Pasted Specification Corpus',
            largeText: largeText.trim(),
            domain: feederDomain,
            horizonTag: feederHorizon,
          }),
        });
      }
      const data = await res.json();
      setSelectedFiles([]);
      setLargeText('');
      setLargeTitle('');
      setStatusMessage(
        `Fed ${data.totalDocuments || 0} document(s) across ${data.totalChunks || 0} indexed sections into IZA.`
      );
      await loadEvolutionData();
      onKnowledgeUpdated?.();
      setTimeout(() => setStatusMessage(null), 5000);
    } catch (err: any) {
      setStatusMessage(err?.message || 'Error feeding documents');
    } finally {
      setFeedingInProgress(false);
    }
  };

  const handleFeedCoreDocs = async () => {
    setFeedingInProgress(true);
    try {
      const res = await apiFetch('/api/documents/feed-core-docs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true }),
      });
      const data = await res.json();
      setStatusMessage(
        `Synced ${data.fedCount || 0} built-in IZA specs (${data.totalChunksAdded || 0} § sections).`
      );
      await loadEvolutionData();
      onKnowledgeUpdated?.();
      setTimeout(() => setStatusMessage(null), 5000);
    } finally {
      setFeedingInProgress(false);
    }
  };

  const handleDeleteDocGroup = async (docGroupId: string) => {
    await apiFetch(`/api/documents/group/${encodeURIComponent(docGroupId)}`, { method: 'DELETE' });
    setLibrary((prev) => prev.filter((d) => d.docGroupId !== docGroupId));
    onKnowledgeUpdated?.();
  };

  if (!isOpen) return null;

  const activeBlueprint = blueprints.find((b) => b.id === activeHorizon) || blueprints[0];

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-2 sm:p-4 font-sans">
      <div className="bg-[#0B1012] border border-[#1B2B30] rounded-3xl w-full max-w-3xl max-h-[92vh] flex flex-col overflow-hidden shadow-2xl">
        {/* Header */}
        <div className="px-5 py-4 bg-[#132327] border-b border-[#1B2B30] flex items-center justify-between">
          <div>
            <p className="text-[11px] font-mono uppercase tracking-widest text-[#71F5DB]">
              IZA Evolution &amp; Knowledge Corpus
            </p>
            <h2 className="text-lg font-medium text-[#F3F6F5] mt-0.5">
              1 · 5 · 10 · 20 · 30 Year Continuity &amp; Voice Studio
            </h2>
          </div>
          <button
            onClick={onClose}
            className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl text-[#96A3A1] hover:text-white hover:bg-[#1B2B30] transition cursor-pointer"
            aria-label="Close studio"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Navigation Tabs */}
        <div className="px-5 pt-3 bg-[#0D1619] border-b border-[#1B2B30] flex items-center gap-2 overflow-x-auto">
          <button
            onClick={() => setActiveTab('horizons')}
            className={`px-4 py-2.5 text-xs font-medium border-b-2 transition flex items-center gap-2 whitespace-nowrap cursor-pointer ${
              activeTab === 'horizons'
                ? 'border-[#71F5DB] text-[#71F5DB]'
                : 'border-transparent text-[#96A3A1] hover:text-[#F3F6F5]'
            }`}
          >
            <Clock className="w-4 h-4" />
            <span>1–30Y Horizons &amp; Commitments</span>
          </button>
          <button
            onClick={() => setActiveTab('language')}
            className={`px-4 py-2.5 text-xs font-medium border-b-2 transition flex items-center gap-2 whitespace-nowrap cursor-pointer ${
              activeTab === 'language'
                ? 'border-[#71F5DB] text-[#71F5DB]'
                : 'border-transparent text-[#96A3A1] hover:text-[#F3F6F5]'
            }`}
          >
            <Sliders className="w-4 h-4" />
            <span>Language &amp; Manners</span>
          </button>
          <button
            onClick={() => setActiveTab('feed')}
            className={`px-4 py-2.5 text-xs font-medium border-b-2 transition flex items-center gap-2 whitespace-nowrap cursor-pointer ${
              activeTab === 'feed'
                ? 'border-[#71F5DB] text-[#71F5DB]'
                : 'border-transparent text-[#96A3A1] hover:text-[#F3F6F5]'
            }`}
          >
            <UploadCloud className="w-4 h-4" />
            <span>Feed Documents ({library.length})</span>
          </button>
        </div>

        {/* Status Bar */}
        {statusMessage && (
          <div className="px-5 py-2.5 bg-[#132327] border-b border-[#71F5DB]/30 text-xs text-[#71F5DB] flex items-center justify-between">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{statusMessage}</span>
            </div>
            <button onClick={() => setStatusMessage(null)} className="text-[#96A3A1] hover:text-white cursor-pointer">
              Dismiss
            </button>
          </div>
        )}

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-6">
          {loading ? (
            <div className="py-16 flex flex-col items-center justify-center gap-3 text-[#96A3A1] text-sm">
              <Loader2 className="w-6 h-6 animate-spin text-[#71F5DB]" />
              <span>Loading evolution profile and indexed corpus...</span>
            </div>
          ) : null}

          {/* TAB 1: 1-30Y HORIZONS & COMMITMENTS */}
          {!loading && activeTab === 'horizons' && (
            <div className="space-y-6">
              {/* Horizon Selector Strip */}
              <div className="space-y-2">
                <div className="flex items-center justify-between text-xs text-[#96A3A1]">
                  <span className="font-mono uppercase tracking-wider">Active Continuity Horizon</span>
                  <span className="font-mono">
                    Natural Tenure: {tenureDays}d · Override: {config.horizonOverride === 'auto' ? 'Auto' : config.horizonOverride.replace('_', ' ')}
                  </span>
                </div>
                <div className="grid grid-cols-3 sm:grid-cols-6 gap-2">
                  <button
                    onClick={() => handleSaveConfig({ ...config, horizonOverride: 'auto' })}
                    className={`min-h-[44px] px-3 py-2 rounded-xl border text-xs font-medium transition cursor-pointer ${
                      config.horizonOverride === 'auto'
                        ? 'bg-[#71F5DB]/15 border-[#71F5DB] text-[#71F5DB]'
                        : 'bg-[#132327] border-[#1B2B30] text-[#96A3A1] hover:text-white'
                    }`}
                  >
                    Auto
                  </button>
                  {blueprints.map((bp) => {
                    const isSelected = config.horizonOverride === bp.id;
                    const isCurrent = activeHorizon === bp.id;
                    return (
                      <button
                        key={bp.id}
                        onClick={() => handleSaveConfig({ ...config, horizonOverride: bp.id })}
                        className={`min-h-[44px] px-3 py-2 rounded-xl border text-xs font-medium transition cursor-pointer ${
                          isSelected || (config.horizonOverride === 'auto' && isCurrent)
                            ? 'bg-[#71F5DB]/15 border-[#71F5DB] text-[#71F5DB]'
                            : 'bg-[#132327] border-[#1B2B30] text-[#96A3A1] hover:text-white'
                        }`}
                      >
                        {bp.yearsLabel}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Active Horizon Blueprint Card */}
              {activeBlueprint && (
                <div className="p-5 rounded-2xl bg-[#132327] border border-[#1B2B30] space-y-4">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-[#1B2B30] pb-3">
                    <div>
                      <span className="text-[11px] font-mono uppercase tracking-wider text-[#71F5DB]">
                        {activeBlueprint.yearsLabel} Horizon · Depth {activeBlueprint.memoryDepth}
                      </span>
                      <h3 className="text-base font-medium text-[#F3F6F5] mt-0.5">
                        {activeBlueprint.title}
                      </h3>
                      <p className="text-xs text-[#96A3A1]">{activeBlueprint.subtitle}</p>
                    </div>
                    <button
                      onClick={() => speakPreview(activeBlueprint.sampleLine)}
                      className="min-h-[40px] px-3.5 py-2 rounded-xl bg-[#71F5DB] hover:bg-[#5ae0c7] text-[#06201B] text-xs font-semibold flex items-center gap-1.5 shrink-0 cursor-pointer"
                    >
                      <Volume2 className="w-4 h-4" />
                      <span>Hear Horizon Voice</span>
                    </button>
                  </div>

                  <div className="grid sm:grid-cols-2 gap-4 text-xs">
                    <div className="space-y-1.5">
                      <p className="font-mono uppercase text-[10px] text-[#7A8E96]">Voice Cadence</p>
                      <p className="text-[#F3F6F5] leading-relaxed">{activeBlueprint.languageSignature}</p>
                    </div>
                    <div className="space-y-1.5">
                      <p className="font-mono uppercase text-[10px] text-[#7A8E96]">THEN ≠ NOW Verification</p>
                      <p className="text-[#F3F6F5] leading-relaxed">{activeBlueprint.thenVsNowRule}</p>
                    </div>
                  </div>

                  <div className="space-y-1.5 pt-1">
                    <p className="font-mono uppercase text-[10px] text-[#7A8E96]">Unlocked Horizon Abilities</p>
                    <ul className="grid sm:grid-cols-2 gap-2 text-xs text-[#CBD5E1]">
                      {activeBlueprint.abilities.map((ab, idx) => (
                        <li key={idx} className="flex items-start gap-2">
                          <Check className="w-3.5 h-3.5 text-[#71F5DB] shrink-0 mt-0.5" />
                          <span>{ab}</span>
                        </li>
                      ))}
                    </ul>
                  </div>

                  <div className="p-3 rounded-xl bg-[#0B1012] border border-[#1B2B30] text-xs italic text-[#E2E8F0]">
                    "{activeBlueprint.sampleLine}"
                  </div>
                </div>
              )}

              {/* Persistent Multi-Year & Lifetime Commitments */}
              <div className="p-5 rounded-2xl bg-[#132327]/70 border border-[#1B2B30] space-y-4">
                <div>
                  <h3 className="text-sm font-medium text-[#F3F6F5]">Long-Horizon Commitments</h3>
                  <p className="text-xs text-[#96A3A1] mt-0.5">
                    Persistent objectives tracked independently across 1, 5, 10, 20, and 30 years.
                  </p>
                </div>

                <form onSubmit={handleCreateCommitment} className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="text"
                    value={newCommitmentText}
                    onChange={(e) => setNewCommitmentText(e.target.value)}
                    placeholder="Add a multi-year goal, review rhythm, or stewardship commitment..."
                    className="flex-1 min-h-[42px] px-3.5 py-2 rounded-xl bg-[#0B1012] border border-[#1B2B30] text-xs text-[#F3F6F5] placeholder-[#5A6E76] focus:outline-none focus:border-[#71F5DB]"
                  />
                  <select
                    value={newCommitmentHorizon}
                    onChange={(e) => setNewCommitmentHorizon(e.target.value)}
                    className="min-h-[42px] px-3 py-2 rounded-xl bg-[#0B1012] border border-[#1B2B30] text-xs text-[#F3F6F5] focus:outline-none focus:border-[#71F5DB]"
                  >
                    <option value="now">Now</option>
                    <option value="week">This Week</option>
                    <option value="month">This Month</option>
                    <option value="1_year">1 Year</option>
                    <option value="5_years">5 Years</option>
                    <option value="10_years">10 Years</option>
                    <option value="20_years">20 Years</option>
                    <option value="30_years">30 Years</option>
                    <option value="lifetime">Lifetime</option>
                  </select>
                  <button
                    type="submit"
                    disabled={!newCommitmentText.trim() || addingCommitment}
                    className="min-h-[42px] px-4 py-2 rounded-xl bg-[#71F5DB] hover:bg-[#5ae0c7] text-[#06201B] text-xs font-semibold flex items-center justify-center gap-1.5 disabled:opacity-40 cursor-pointer"
                  >
                    <Plus className="w-4 h-4" />
                    <span>Add</span>
                  </button>
                </form>

                {commitments.length === 0 ? (
                  <p className="text-xs text-[#7A8E96] py-2">
                    No commitments recorded yet. Add your first 1–30 year objective above.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {commitments.map((c) => (
                      <div
                        key={c.id}
                        className="p-3 rounded-xl bg-[#0B1012] border border-[#1B2B30] flex items-center justify-between gap-3"
                      >
                        <div className="flex items-start gap-3 min-w-0">
                          <button
                            onClick={() => handleToggleCommitment(c)}
                            className={`mt-0.5 w-5 h-5 rounded border flex items-center justify-center shrink-0 cursor-pointer ${
                              c.status === 'completed'
                                ? 'bg-[#71F5DB] border-[#71F5DB] text-[#06201B]'
                                : 'border-[#303737] text-transparent hover:border-[#71F5DB]'
                            }`}
                          >
                            <Check className="w-3.5 h-3.5" />
                          </button>
                          <div className="min-w-0">
                            <p
                              className={`text-xs ${
                                c.status === 'completed' ? 'line-through text-[#7A8E96]' : 'text-[#F3F6F5]'
                              }`}
                            >
                              {c.objective}
                            </p>
                            <span className="text-[11px] font-mono text-[#71F5DB]">
                              Horizon: {c.horizon.replace('_', ' ')} · Status: {c.status}
                            </span>
                          </div>
                        </div>
                        <button
                          onClick={() => handleDeleteCommitment(c.id)}
                          className="p-2 text-[#7A8E96] hover:text-rose-400 cursor-pointer shrink-0"
                          aria-label="Delete commitment"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 2: LANGUAGE, MANNERS & SANDBOX */}
          {!loading && activeTab === 'language' && (
            <div className="space-y-6">
              <div className="p-5 rounded-2xl bg-[#132327] border border-[#1B2B30] space-y-4">
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="text-sm font-medium text-[#F3F6F5]">Voice Manners &amp; Vocabulary Rules</h3>
                    <p className="text-xs text-[#96A3A1]">
                      Anti-robot cadence: zero &ldquo;I&apos;m here to help&rdquo; scripts, natural contractions, dynamic pacing.
                    </p>
                  </div>
                  {saving && <Loader2 className="w-4 h-4 animate-spin text-[#71F5DB]" />}
                </div>

                <div className="grid sm:grid-cols-3 gap-3 text-xs">
                  <label className="space-y-1.5">
                    <span className="text-[11px] font-mono uppercase text-[#7A8E96]">Dialect / Locale</span>
                    <select
                      value={config.locale}
                      onChange={(e) => handleSaveConfig({ ...config, locale: e.target.value })}
                      className="w-full min-h-[42px] px-3 py-2 rounded-xl bg-[#0B1012] border border-[#1B2B30] text-[#F3F6F5] focus:outline-none focus:border-[#71F5DB]"
                    >
                      <option value="en-AU">Australian (en-AU)</option>
                      <option value="en-US">United States (en-US)</option>
                      <option value="en-GB">United Kingdom (en-GB)</option>
                      <option value="en-NZ">New Zealand (en-NZ)</option>
                      <option value="en-CA">Canada (en-CA)</option>
                    </select>
                  </label>

                  <label className="space-y-1.5">
                    <span className="text-[11px] font-mono uppercase text-[#7A8E96]">Conversational Tone</span>
                    <select
                      value={config.toneStyle}
                      onChange={(e) =>
                        handleSaveConfig({ ...config, toneStyle: e.target.value as LanguageConfigView['toneStyle'] })
                      }
                      className="w-full min-h-[42px] px-3 py-2 rounded-xl bg-[#0B1012] border border-[#1B2B30] text-[#F3F6F5] focus:outline-none focus:border-[#71F5DB]"
                    >
                      <option value="warm_peer">Warm Peer (Natural)</option>
                      <option value="grounded_calm">Grounded &amp; Calm</option>
                      <option value="direct_concise">Direct &amp; Concise</option>
                      <option value="reflective_wise">Reflective &amp; Seasoned</option>
                    </select>
                  </label>

                  <label className="space-y-1.5">
                    <span className="text-[11px] font-mono uppercase text-[#7A8E96]">Response Length</span>
                    <select
                      value={config.responseLength}
                      onChange={(e) =>
                        handleSaveConfig({
                          ...config,
                          responseLength: e.target.value as LanguageConfigView['responseLength'],
                        })
                      }
                      className="w-full min-h-[42px] px-3 py-2 rounded-xl bg-[#0B1012] border border-[#1B2B30] text-[#F3F6F5] focus:outline-none focus:border-[#71F5DB]"
                    >
                      <option value="minimal">Minimal (1–2 sentences)</option>
                      <option value="adaptive">Adaptive (Match prompt)</option>
                      <option value="detailed">Detailed (Cited deep-dive)</option>
                    </select>
                  </label>
                </div>

                {/* Toggles */}
                <div className="grid sm:grid-cols-3 gap-3 pt-1 text-xs">
                  <button
                    type="button"
                    onClick={() => handleSaveConfig({ ...config, contractionsEnabled: !config.contractionsEnabled })}
                    className={`min-h-[44px] px-3.5 py-2.5 rounded-xl border text-left flex items-center justify-between cursor-pointer ${
                      config.contractionsEnabled
                        ? 'bg-[#71F5DB]/10 border-[#71F5DB]/50 text-[#F3F6F5]'
                        : 'bg-[#0B1012] border-[#1B2B30] text-[#96A3A1]'
                    }`}
                  >
                    <span>Natural Contractions</span>
                    <span className="font-mono text-[11px] text-[#71F5DB]">
                      {config.contractionsEnabled ? 'ON' : 'OFF'}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => handleSaveConfig({ ...config, citeDocuments: !config.citeDocuments })}
                    className={`min-h-[44px] px-3.5 py-2.5 rounded-xl border text-left flex items-center justify-between cursor-pointer ${
                      config.citeDocuments
                        ? 'bg-[#71F5DB]/10 border-[#71F5DB]/50 text-[#F3F6F5]'
                        : 'bg-[#0B1012] border-[#1B2B30] text-[#96A3A1]'
                    }`}
                  >
                    <span>Cite Fed § Chunks</span>
                    <span className="font-mono text-[11px] text-[#71F5DB]">
                      {config.citeDocuments ? 'ON' : 'OFF'}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => handleSaveConfig({ ...config, thenNotNowStrict: !config.thenNotNowStrict })}
                    className={`min-h-[44px] px-3.5 py-2.5 rounded-xl border text-left flex items-center justify-between cursor-pointer ${
                      config.thenNotNowStrict
                        ? 'bg-[#71F5DB]/10 border-[#71F5DB]/50 text-[#F3F6F5]'
                        : 'bg-[#0B1012] border-[#1B2B30] text-[#96A3A1]'
                    }`}
                  >
                    <span>Strict THEN ≠ NOW</span>
                    <span className="font-mono text-[11px] text-[#71F5DB]">
                      {config.thenNotNowStrict ? 'ON' : 'OFF'}
                    </span>
                  </button>
                </div>

                {/* Custom Voice Guidance */}
                <div className="space-y-1.5">
                  <label className="text-[11px] font-mono uppercase text-[#7A8E96]">
                    Custom Vocabulary / Speech Notes
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={config.customVoiceNotes}
                      onChange={(e) => setConfig({ ...config, customVoiceNotes: e.target.value })}
                      placeholder="e.g., Speak plain site English, no corporate jargon, skip formal greetings"
                      className="flex-1 min-h-[42px] px-3.5 py-2 rounded-xl bg-[#0B1012] border border-[#1B2B30] text-xs text-[#F3F6F5] placeholder-[#5A6E76] focus:outline-none focus:border-[#71F5DB]"
                    />
                    <button
                      onClick={() => handleSaveConfig(config)}
                      className="min-h-[42px] px-4 py-2 rounded-xl bg-[#1B2B30] hover:bg-[#25393F] text-xs text-[#F3F6F5] font-medium cursor-pointer"
                    >
                      Save Note
                    </button>
                  </div>
                </div>
              </div>

              {/* Speak & Test Sandbox (Grounded in Fed Documents) */}
              <div className="p-5 rounded-2xl bg-[#132327]/70 border border-[#1B2B30] space-y-4">
                <div>
                  <h3 className="text-sm font-medium text-[#F3F6F5]">Test Spoken Reply &amp; Document Recall</h3>
                  <p className="text-xs text-[#96A3A1]">
                    Ask anything about her fed specifications, voice rules, or your saved documents and hear how she responds.
                  </p>
                </div>

                <form onSubmit={handleRunSandbox} className="flex gap-2">
                  <input
                    type="text"
                    value={sandboxPrompt}
                    onChange={(e) => setSandboxPrompt(e.target.value)}
                    placeholder="Try: What are the five memory zones or why shouldn't IZA repeat closings?"
                    className="flex-1 min-h-[42px] px-3.5 py-2 rounded-xl bg-[#0B1012] border border-[#1B2B30] text-xs text-[#F3F6F5] placeholder-[#5A6E76] focus:outline-none focus:border-[#71F5DB]"
                  />
                  <button
                    type="submit"
                    disabled={!sandboxPrompt.trim() || sandboxLoading}
                    className="min-h-[42px] px-4 py-2 rounded-xl bg-[#71F5DB] hover:bg-[#5ae0c7] text-[#06201B] text-xs font-semibold flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
                  >
                    {sandboxLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                    <span>Test &amp; Speak</span>
                  </button>
                </form>

                {sandboxResult && (
                  <div className="p-4 rounded-xl bg-[#0B1012] border border-[#71F5DB]/30 space-y-3">
                    <p className="text-sm text-[#F3F6F5] leading-relaxed">{sandboxResult.reply}</p>
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#1B2B30] text-[11px] font-mono text-[#96A3A1]">
                      <span>
                        {sandboxResult.matchedSources.length > 0
                          ? `Sources: ${sandboxResult.matchedSources.map((s) => s.sourceChunk).join(' · ')}`
                          : 'Conversational cadence response'}
                      </span>
                      <button
                        type="button"
                        onClick={() => speakPreview(sandboxResult.reply)}
                        className="text-[#71F5DB] hover:underline flex items-center gap-1 cursor-pointer"
                      >
                        <Volume2 className="w-3.5 h-3.5" />
                        <span>Hear Out Loud</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Proactive Interaction Level 0-5 Evaluator & Anti-Repetition */}
              <div className="grid sm:grid-cols-2 gap-4">
                <div className="p-4 rounded-2xl bg-[#132327]/50 border border-[#1B2B30] space-y-3 text-xs">
                  <h4 className="font-medium text-[#F3F6F5]">Proactive Interaction Levels (0–5)</h4>
                  <input
                    type="text"
                    value={proactiveTopic}
                    onChange={(e) => setProactiveTopic(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl bg-[#0B1012] border border-[#1B2B30] text-[#F3F6F5]"
                  />
                  <div className="flex items-center justify-between gap-2">
                    <select
                      value={proactiveUrgency}
                      onChange={(e) => setProactiveUrgency(Number(e.target.value))}
                      className="flex-1 px-2.5 py-2 rounded-xl bg-[#0B1012] border border-[#1B2B30] text-[#F3F6F5]"
                    >
                      <option value={0}>Level 0 — Silent</option>
                      <option value={1}>Level 1 — Passive Feed</option>
                      <option value={2}>Level 2 — Gentle Nudge</option>
                      <option value={3}>Level 3 — Active Follow-Up</option>
                      <option value={4}>Level 4 — Important</option>
                      <option value={5}>Level 5 — Urgent</option>
                    </select>
                    <label className="flex items-center gap-1.5 text-[#96A3A1] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={proactiveDismissed}
                        onChange={(e) => setProactiveDismissed(e.target.checked)}
                      />
                      <span>User said &ldquo;Later&rdquo;</span>
                    </label>
                  </div>
                  <button
                    type="button"
                    onClick={handleEvaluateProactive}
                    className="w-full min-h-[38px] rounded-xl bg-[#1B2B30] hover:bg-[#24393F] text-[#71F5DB] font-medium flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <Play className="w-3.5 h-3.5" />
                    <span>Run 5-Step Interaction Test</span>
                  </button>
                  {proactivePreview && (
                    <div className="p-3 rounded-xl bg-[#0B1012] border border-[#1B2B30] space-y-1 text-[11px]">
                      <p className="text-[#71F5DB] font-mono">
                        Level {proactivePreview.recommendedLevel} · {proactivePreview.shouldSpeakNow ? 'Speak' : 'Quiet'}
                      </p>
                      <p className="text-[#F3F6F5]">{proactivePreview.utterance}</p>
                      <p className="text-[#96A3A1]">{proactivePreview.reason}</p>
                    </div>
                  )}
                </div>

                <div className="p-4 rounded-2xl bg-[#132327]/50 border border-[#1B2B30] space-y-2.5 text-xs">
                  <h4 className="font-medium text-[#F3F6F5]">Recent Voice Patterns (Anti-Repetition)</h4>
                  <p className="text-[11px] text-[#96A3A1]">
                    Tracks recent openings &amp; acknowledgements so IZA never loops the same phrases.
                  </p>
                  <div className="space-y-1.5 pt-1 text-[11px] font-mono text-[#CBD5E1]">
                    <p className="text-[#7A8E96]">RECENT OPENINGS:</p>
                    {recentVoicePatterns.recentOpenings.length === 0 ? (
                      <p className="text-[#5A6E76]">No spoken turns recorded yet in this session.</p>
                    ) : (
                      recentVoicePatterns.recentOpenings.slice(0, 4).map((op, i) => (
                        <p key={i} className="truncate text-[#F3F6F5]">
                          • {op}
                        </p>
                      ))
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* TAB 3: BULK MULTI-DOCUMENT FEEDER */}
          {!loading && activeTab === 'feed' && (
            <div className="space-y-6">
              {/* Top Action Bar for Built-In Core Specifications */}
              <div className="p-4 rounded-2xl bg-[#132327] border border-[#1B2B30] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="space-y-0.5">
                  <div className="flex items-center gap-2 text-sm font-medium text-[#F3F6F5]">
                    <BookOpen className="w-4 h-4 text-[#71F5DB]" />
                    <span>Built-in IZA Language, 1–30Y &amp; Build Specifications</span>
                  </div>
                  <p className="text-xs text-[#96A3A1]">
                    Automatically indexes Master Language Spec, Build Sheet, Privacy Policy, and Agent Folder Standard.
                  </p>
                </div>
                <button
                  onClick={handleFeedCoreDocs}
                  disabled={feedingInProgress}
                  className="min-h-[42px] px-4 py-2 rounded-xl bg-[#71F5DB] hover:bg-[#5ae0c7] text-[#06201B] text-xs font-semibold flex items-center justify-center gap-1.5 shrink-0 disabled:opacity-50 cursor-pointer"
                >
                  {feedingInProgress ? <Loader2 className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
                  <span>Sync All Built-in Docs</span>
                </button>
              </div>

              {/* Multi-File Dropzone + Large Paste Feeder */}
              <div className="p-5 rounded-2xl bg-[#132327]/70 border border-[#1B2B30] space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-medium text-[#F3F6F5]">Bulk Multi-Document Feeder</h3>
                    <p className="text-xs text-[#96A3A1]">
                      Drop up to 50 files (.md, .txt, .pdf, .json, .csv, .html) or paste huge specs to auto-split into § chunks.
                    </p>
                  </div>
                  <div className="flex items-center gap-2 text-xs">
                    <select
                      value={feederDomain}
                      onChange={(e) => setFeederDomain(e.target.value as any)}
                      className="min-h-[38px] px-2.5 py-1.5 rounded-xl bg-[#0B1012] border border-[#1B2B30] text-[#F3F6F5]"
                    >
                      <option value="work">Domain: Work</option>
                      <option value="study">Domain: Study</option>
                      <option value="health">Domain: Health</option>
                      <option value="personal">Domain: Personal</option>
                    </select>
                    <select
                      value={feederHorizon}
                      onChange={(e) => setFeederHorizon(e.target.value)}
                      className="min-h-[38px] px-2.5 py-1.5 rounded-xl bg-[#0B1012] border border-[#1B2B30] text-[#F3F6F5]"
                    >
                      <option value="1Y–30Y">Horizon: 1Y–30Y</option>
                      <option value="1Y">1 Year</option>
                      <option value="5Y">5 Years</option>
                      <option value="10Y">10 Years</option>
                      <option value="20Y">20 Years</option>
                      <option value="30Y">30 Years</option>
                      <option value="lifetime">Lifetime</option>
                    </select>
                  </div>
                </div>

                {/* Drag & Drop Multi-File Picker */}
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept=".md,.txt,.pdf,.json,.csv,.html,.htm"
                  className="hidden"
                  onChange={(e) => {
                    const list = Array.from(e.target.files || []);
                    if (list.length > 0) {
                      setSelectedFiles((prev) => [...prev, ...list].slice(0, 50));
                    }
                    e.target.value = '';
                  }}
                />
                <div
                  onDragOver={(e) => {
                    e.preventDefault();
                    setIsDragging(true);
                  }}
                  onDragLeave={() => setIsDragging(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setIsDragging(false);
                    const dropped = Array.from(e.dataTransfer.files || []);
                    if (dropped.length > 0) {
                      setSelectedFiles((prev) => [...prev, ...dropped].slice(0, 50));
                    }
                  }}
                  onClick={() => fileInputRef.current?.click()}
                  className={`p-6 rounded-2xl border-2 border-dashed flex flex-col items-center justify-center text-center cursor-pointer transition ${
                    isDragging
                      ? 'border-[#71F5DB] bg-[#71F5DB]/10 text-[#F3F6F5]'
                      : 'border-[#1B2B30] hover:border-[#71F5DB]/60 bg-[#0B1012]/60 text-[#96A3A1]'
                  }`}
                >
                  <UploadCloud className="w-7 h-7 text-[#71F5DB] mb-2" />
                  <p className="text-xs text-[#F3F6F5] font-medium">
                    Drag &amp; drop multiple files here, or click to select
                  </p>
                  <p className="text-[11px] text-[#7A8E96] mt-1">
                    {selectedFiles.length > 0
                      ? `${selectedFiles.length} file(s) queued for chunking & secret-check`
                      : 'Up to 50 files per batch · Auto-chunked cleanly by heading'}
                  </p>
                </div>

                {selectedFiles.length > 0 && (
                  <div className="flex flex-wrap gap-2 text-[11px]">
                    {selectedFiles.map((f, i) => (
                      <span
                        key={`${f.name}-${i}`}
                        className="px-2.5 py-1 rounded-lg bg-[#0B1012] border border-[#1B2B30] text-[#E2E8F0] flex items-center gap-1.5"
                      >
                        <FileText className="w-3 h-3 text-[#71F5DB]" />
                        <span>{f.name}</span>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedFiles((prev) => prev.filter((_, idx) => idx !== i));
                          }}
                          className="text-[#7A8E96] hover:text-rose-400 cursor-pointer ml-1"
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                {/* Large Text Paste & Auto-Splitter */}
                <div className="space-y-2 pt-2 border-t border-[#1B2B30]">
                  <input
                    type="text"
                    value={largeTitle}
                    onChange={(e) => setLargeTitle(e.target.value)}
                    placeholder="Optional document title for pasted text (e.g., Operations Handbook)"
                    className="w-full min-h-[40px] px-3.5 py-2 rounded-xl bg-[#0B1012] border border-[#1B2B30] text-xs text-[#F3F6F5] placeholder-[#5A6E76] focus:outline-none focus:border-[#71F5DB]"
                  />
                  <textarea
                    rows={4}
                    value={largeText}
                    onChange={(e) => setLargeText(e.target.value)}
                    placeholder="Or paste large multi-section specs, manuals, policies, or notes here—IZA splits headings and indexes every section automatically..."
                    className="w-full px-3.5 py-2.5 rounded-xl bg-[#0B1012] border border-[#1B2B30] text-xs text-[#F3F6F5] placeholder-[#5A6E76] focus:outline-none focus:border-[#71F5DB]"
                  />
                </div>

                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={feedingInProgress || (selectedFiles.length === 0 && !largeText.trim())}
                    onClick={handleFeedBatch}
                    className="min-h-[42px] px-5 py-2 rounded-xl bg-[#71F5DB] hover:bg-[#5ae0c7] text-[#06201B] text-xs font-semibold flex items-center gap-2 disabled:opacity-40 cursor-pointer"
                  >
                    {feedingInProgress ? <Loader2 className="w-4 h-4 animate-spin" /> : <Layers className="w-4 h-4" />}
                    <span>Feed All Into IZA</span>
                  </button>
                </div>
              </div>

              {/* Indexed Document Library */}
              <div className="space-y-3">
                <div className="flex items-center justify-between text-xs text-[#96A3A1]">
                  <span className="font-mono uppercase tracking-wider">
                    Indexed Corpus ({library.length} Docs · {library.reduce((s, d) => s + d.chunkCount, 0)} § Chunks)
                  </span>
                </div>

                {library.length === 0 ? (
                  <p className="text-xs text-[#7A8E96] py-4">
                    No documents indexed yet. Tap &ldquo;Sync All Built-in Docs&rdquo; or drop files above.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {library.map((doc) => (
                      <div
                        key={doc.docGroupId}
                        className="p-3.5 rounded-2xl bg-[#132327]/50 border border-[#1B2B30] flex items-start justify-between gap-3"
                      >
                        <div className="space-y-1 min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <FileText className="w-4 h-4 text-[#71F5DB] shrink-0" />
                            <h4 className="text-xs font-medium text-[#F3F6F5] truncate">{doc.title}</h4>
                          </div>
                          <p className="text-[11px] font-mono text-[#71F5DB]">
                            {doc.fileName} · {doc.chunkCount} § chunks · {doc.domain} · {doc.horizonTag}
                          </p>
                          <p className="text-xs text-[#96A3A1] line-clamp-2">{doc.snippet}</p>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleDeleteDocGroup(doc.docGroupId)}
                          className="p-2 text-[#7A8E96] hover:text-rose-400 cursor-pointer shrink-0"
                          title="Remove document chunks"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
