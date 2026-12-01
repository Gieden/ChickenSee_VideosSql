'use client';

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  FlaskConical,
  RefreshCw,
  Download,
  CheckCircle2,
  AlertTriangle,
  Clock,
  BarChart3,
  Users,
  ArrowRightLeft,
  ChevronDown,
  ChevronRight,
} from 'lucide-react';
import type { BirdAuditRow, HourBlockAudit } from '@/app/api/testing-audit/route';

type TestingSubTab = 'summary' | 'schedule' | 'per_chicken' | 'identity_distribution';

interface IdDistTable1Row {
  recording: string;
  video?: string;
  totalEvents: number;
  confirmedEvents: number;
  unconfirmedEvents: number;
  unconfirmedPct: number;
  confirmedSeconds: number;
  unconfirmedSeconds: number;
  strayTrackIdsBefore: number;
  strayTrackIdsAfter: number;
  beforeUnconfirmedEvents: number;
  beforeUnconfirmedSeconds: number;
}

interface IdDistTable2Row {
  chicken: string;
  key: string;
  afterEvents: number;
  afterSeconds: number;
  beforeEvents: number;
  beforeSeconds: number;
  changeEvents: number;
  changeSeconds: number;
}

interface IdDistBout {
  behavior: string;
  transferredTo?: string;
  startFrame: number;
  endFrame: number;
  startTime: string;
  endTime: string;
  durationS: number;
}

interface IdDistTable3Row {
  recording: string;
  trackId: number;
  label: string;
  transferredTo: string;
  events: number;
  feedingS: number;
  drinkingS: number;
  inactiveS: number;
  sampleBout?: IdDistBout | null;
  bouts?: IdDistBout[];
  firstStartS: number;
  lastEndS: number;
  spanS: number;
}

interface IdDistTable4Row {
  recording: string;
  startTime: string;
  endTime: string;
  startFrame: number;
  endFrame: number;
  frames: string;
  trackId: number;
  chickenId: string;
  behavior: string;
  timeS: number;
  transferredTo: string;
}

interface IdentityDistributionPayload {
  result: string;
  passed: boolean;
  table1: IdDistTable1Row[];
  table1Total: IdDistTable1Row;
  table2: IdDistTable2Row[];
  table2Total: IdDistTable2Row;
  table3Remaining: IdDistTable3Row[];
  table3Transferred: IdDistTable3Row[];
  table4Events?: IdDistTable4Row[];
}

interface TestingAuditPayload {
  success: boolean;
  generatedAt: string;
  selectedDay?: string;
  selectedVideo?: string;
  availableDates?: Array<{ date: string; videoCount: number; latestUpdatedAt: string }>;
  availableVideos?: Array<{ video: string; date?: string; updatedAt: string }>;
  videoCount: number;
  date: string;
  summary: {
    gtFrames: number;
    tp: number;
    fp: number;
    fn: number;
    idsw: number;
    idtp: number;
    idfpIdfn: number;
    precision: number;
    recall: number;
    f1: number;
    mota: number;
    idf1: number;
  };
  blocks: HourBlockAudit[];
  combinedBirds: BirdAuditRow[];
  identityDistribution?: IdentityDistributionPayload;
}

const BIRD_FILTER_OPTIONS = [
  { value: 'all', label: 'All Birds (5 Hens + 1 Rooster)' },
  { value: 'H1', label: 'Hen 01 (Yellow Saddle)' },
  { value: 'H2', label: 'Hen 02 (Blue Saddle)' },
  { value: 'H3', label: 'Hen 03 (Red Saddle)' },
  { value: 'H4', label: 'Hen 04 (White Saddle)' },
  { value: 'H5', label: 'Hen 05 (Yellow-Green Saddle)' },
  { value: 'R1', label: 'Rooster (R1 — No Saddle)' },
] as const;

function extractDateFromVideoName(video: string): string {
  const m = video.match(/rec[_\s-]*(\d{4}-\d{2}-\d{2})/i);
  return m ? m[1] : 'other';
}

function formatVideoOptionLabel(video: string): string {
  const m = video.match(/rec[_\s-]*\d{4}-\d{2}-\d{2}[_\s]+(\d{2})-(\d{2})/i);
  if (m) {
    return `${m[1]}:${m[2]} · ${video}`;
  }
  return video;
}

function fmtPct(val: number): string {
  return `${(val * 100).toFixed(2)}%`;
}

function fmtInt(val: number): string {
  return Math.round(val).toLocaleString();
}

export default function TestingAuditTab({ isActive = true }: { isActive?: boolean }) {
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const [subTab, setSubTab] = useState<TestingSubTab>('summary');
  const [data, setData] = useState<TestingAuditPayload | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedDay, setSelectedDay] = useState<string>('2026-11-17');
  const [selectedVideo, setSelectedVideo] = useState<string>('all');
  const [selectedBird, setSelectedBird] = useState<string>('all');
  const [selectedHourBlock, setSelectedHourBlock] = useState<string>('all');
  const [expandedTrackKey, setExpandedTrackKey] = useState<string | null>(null);

  const fetchAudit = useCallback(async (silent = false) => {
    try {
      if (!silent) {
        setLoading(true);
        setError(null);
      }
      const res = await fetch(
        `/api/testing-audit?day=${encodeURIComponent(selectedDay)}&video=${encodeURIComponent(selectedVideo)}&_t=${Date.now()}`,
        { cache: 'no-store' },
      );
      const payload = await res.json();
      if (!res.ok) throw new Error(payload.error || 'Failed to compute testing audit');
      setData(payload);
      if (!silent) {
        setSelectedHourBlock('all');
        setExpandedTrackKey(null);
      }
    } catch (err: unknown) {
      if (!silent) {
        setError(err instanceof Error ? err.message : 'Error loading testing audit');
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, [selectedDay, selectedVideo]);

  useEffect(() => {
    fetchAudit(false);
    // Real-time background polling every 30 seconds while tab is visible & active (egress-friendly)
    const timer = window.setInterval(() => {
      if (isActiveRef.current && (typeof document === 'undefined' || document.visibilityState === 'visible')) {
        fetchAudit(true);
      }
    }, 30000);
    return () => window.clearInterval(timer);
  }, [fetchAudit]);

  const availableDates = useMemo(() => {
    if (data?.availableDates && data.availableDates.length > 0) return data.availableDates;
    return [{ date: selectedDay, videoCount: data?.videoCount || 11, latestUpdatedAt: '' }];
  }, [data, selectedDay]);

  const videosForSelectedDay = useMemo(() => {
    const all = data?.availableVideos || [];
    const matching = all.filter((v) => (v.date || extractDateFromVideoName(v.video)) === selectedDay);
    if (selectedDay === 'other') return matching;
    return [...matching].sort((a, b) => a.video.localeCompare(b.video));
  }, [data, selectedDay]);

  const selectedBirdLabel = useMemo(() => {
    return BIRD_FILTER_OPTIONS.find((opt) => opt.value === selectedBird)?.label || 'All Birds';
  }, [selectedBird]);

  const effectiveSummary = useMemo(() => {
    if (!data) return null;
    if (selectedBird === 'all') return data.summary;
    const found = data.combinedBirds.find((b) => b.shortId === selectedBird);
    if (!found) {
      return {
        gtFrames: 0,
        tp: 0,
        fp: 0,
        fn: 0,
        idsw: 0,
        idtp: 0,
        idfpIdfn: 0,
        precision: 0,
        recall: 0,
        f1: 0,
        mota: 0,
        idf1: 0,
      };
    }
    return {
      gtFrames: found.gtFrames,
      tp: found.tp,
      fp: found.fp,
      fn: found.fn,
      idsw: found.idsw,
      idtp: found.idtp,
      idfpIdfn: found.idfpIdfn,
      precision: found.precision,
      recall: found.recall,
      f1: found.f1,
      mota: found.mota,
      idf1: found.idf1,
    };
  }, [data, selectedBird]);

  const filteredBlocks: HourBlockAudit[] = useMemo(() => {
    if (!data) return [];
    if (selectedBird === 'all') return data.blocks;
    return data.blocks.map((blk) => {
      const bird = blk.birds.find((b) => b.shortId === selectedBird);
      if (!bird) {
        return {
          ...blk,
          gtFrames: 0,
          tp: 0,
          fp: 0,
          fn: 0,
          idsw: 0,
          idtp: 0,
          idfpIdfn: 0,
          precision: 0,
          recall: 0,
          f1: 0,
          mota: 0,
          idf1: 0,
        };
      }
      return {
        ...blk,
        gtFrames: bird.gtFrames,
        tp: bird.tp,
        fp: bird.fp,
        fn: bird.fn,
        idsw: bird.idsw,
        idtp: bird.idtp,
        idfpIdfn: bird.idfpIdfn,
        precision: bird.precision,
        recall: bird.recall,
        f1: bird.f1,
        mota: bird.mota,
        idf1: bird.idf1,
      };
    });
  }, [data, selectedBird]);

  const activeBirdRows: BirdAuditRow[] = useMemo(() => {
    if (!data) return [];
    const baseRows =
      selectedHourBlock === 'all'
        ? data.combinedBirds
        : data.blocks.find((b) => String(b.blockNumber) === selectedHourBlock)?.birds || data.combinedBirds;
    if (selectedBird === 'all') return baseRows;
    return baseRows.filter((b) => b.shortId === selectedBird);
  }, [data, selectedHourBlock, selectedBird]);

  const filteredIdentity = useMemo(() => {
    const idd = data?.identityDistribution;
    if (!idd) return null;
    if (selectedBird === 'all') return idd;
    const t2 = idd.table2.filter((r) => r.key === selectedBird);
    const t3Transferred = idd.table3Transferred.filter(
      (r) => r.transferredTo === selectedBird || (r.bouts || []).some((bt) => bt.transferredTo === selectedBird),
    );
    const t4Events = (idd.table4Events || []).filter((r) => r.transferredTo === selectedBird);
    return {
      ...idd,
      table2: t2,
      table3Transferred: t3Transferred,
      table4Events: t4Events,
    };
  }, [data, selectedBird]);

  const activeBirdTotals = useMemo(() => {
    const agg = activeBirdRows.reduce(
      (acc, b) => ({
        gtFrames: acc.gtFrames + b.gtFrames,
        tp: acc.tp + b.tp,
        fp: acc.fp + b.fp,
        fn: acc.fn + b.fn,
        idsw: acc.idsw + b.idsw,
        idtp: acc.idtp + b.idtp,
        idfpIdfn: acc.idfpIdfn + b.idfpIdfn,
      }),
      { gtFrames: 0, tp: 0, fp: 0, fn: 0, idsw: 0, idtp: 0, idfpIdfn: 0 },
    );
    const precision = agg.tp + agg.fp > 0 ? agg.tp / (agg.tp + agg.fp) : 0;
    const recall = agg.tp + agg.fn > 0 ? agg.tp / (agg.tp + agg.fn) : 0;
    const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
    const mota = agg.gtFrames > 0 ? 1 - (agg.fn + agg.fp + agg.idsw) / agg.gtFrames : 0;
    const idf1 = 2 * agg.idtp + agg.idfpIdfn > 0 ? (2 * agg.idtp) / (2 * agg.idtp + agg.idfpIdfn) : 0;
    return { ...agg, precision, recall, f1, mota, idf1 };
  }, [activeBirdRows]);

  const exportCsv = useCallback(() => {
    if (!data || !effectiveSummary) return;
    let headers: string[] = [];
    let rows: (string | number)[][] = [];
    const birdSlug = selectedBird === 'all' ? 'all_birds' : selectedBird.toLowerCase();
    const filename = `chickensee_testing_${subTab}_${data.date}_${birdSlug}.csv`;

    if (subTab === 'summary') {
      headers = ['Evaluation Stage', 'Primary Metric', 'Formula / Basis', 'Audit Result', 'Target Threshold', 'Status', 'Notes'];
      const s = effectiveSummary;
      rows = [
        ['Stage 1: Saddle Detection', 'Precision', 'TP / (TP + FP)', fmtPct(s.precision), '>= 95.00%', s.precision >= 0.95 ? 'PASS' : 'REVIEW', 'Measures false boxes on unsaddled rooster or background'],
        ['Stage 1: Saddle Detection', 'Recall', 'TP / (TP + FN)', fmtPct(s.recall), '>= 90.00%', s.recall >= 0.90 ? 'PASS' : 'REVIEW', 'Measures missed saddles (glare, wing cover, occlusion)'],
        ['Stage 1: Saddle Detection', 'F1-Score', '2 * (P * R) / (P + R)', fmtPct(s.f1), '>= 92.00%', s.f1 >= 0.92 ? 'PASS' : 'REVIEW', 'Balanced snapshot detection accuracy'],
        ['Stage 2: Identification', 'MOTA', '1 - (FN + FP + IDSW) / GT', fmtPct(s.mota), '>= 85.00%', s.mota >= 0.85 ? 'PASS' : 'REVIEW', 'Multi-object tracking accuracy across frames'],
        ['Stage 2: Identification', 'IDF1', '2*IDTP / (2*IDTP + IDFP + IDFN)', fmtPct(s.idf1), '>= 88.00%', s.idf1 >= 0.88 ? 'PASS' : 'REVIEW', "Identity loyalty to each hen's true saddle color"],
      ];
    } else if (subTab === 'schedule') {
      headers = [
        'Block', 'Video', 'Time Window', 'Pen / Lighting Condition',
        'GT Frames', 'TP', 'FP', 'FN', 'IDSW',
        'Precision', 'Recall', 'F1-Score', 'MOTA', 'IDF1',
        'IDTP (Exact ID)', 'IDFP + IDFN', 'Observations',
      ];
      rows = [
        ...filteredBlocks.map((b) => [
          `Block ${b.blockNumber}`, b.video, b.timeWindow, b.lightingCondition,
          b.gtFrames, b.tp, b.fp, b.fn, b.idsw,
          fmtPct(b.precision), fmtPct(b.recall), fmtPct(b.f1), fmtPct(b.mota), fmtPct(b.idf1),
          b.idtp, b.idfpIdfn, b.observations,
        ]),
        [
          `${filteredBlocks.length}-HR TOTAL`, selectedVideo === 'all' ? `All Videos (${data.date})` : selectedVideo, 'Full Range', selectedBird === 'all' ? 'Full Daylight Aggregate' : `${selectedBirdLabel} Aggregate`,
          effectiveSummary.gtFrames, effectiveSummary.tp, effectiveSummary.fp, effectiveSummary.fn, effectiveSummary.idsw,
          fmtPct(effectiveSummary.precision), fmtPct(effectiveSummary.recall), fmtPct(effectiveSummary.f1), fmtPct(effectiveSummary.mota), fmtPct(effectiveSummary.idf1),
          effectiveSummary.idtp, effectiveSummary.idfpIdfn, `Computed from ${data.videoCount} video(s)`,
        ],
      ];
    } else if (subTab === 'identity_distribution' && filteredIdentity) {
      const idd = filteredIdentity;
      headers = [
        'Recording (start)', 'Total events', 'Confirmed events', 'Unconfirmed events',
        'Unconfirmed (%)', 'Confirmed seconds', 'Unconfirmed seconds', 'Stray track IDs (After)',
        'Stray track IDs (Before Transfer)',
      ];
      rows = [
        ...idd.table1.map((r) => [
          r.recording, r.totalEvents, r.confirmedEvents, r.unconfirmedEvents,
          `${r.unconfirmedPct.toFixed(2)}%`, r.confirmedSeconds, r.unconfirmedSeconds,
          r.strayTrackIdsAfter, r.strayTrackIdsBefore,
        ]),
        [
          'Total', idd.table1Total.totalEvents, idd.table1Total.confirmedEvents, idd.table1Total.unconfirmedEvents,
          `${idd.table1Total.unconfirmedPct.toFixed(2)}%`, idd.table1Total.confirmedSeconds, idd.table1Total.unconfirmedSeconds,
          idd.table1Total.strayTrackIdsAfter, idd.table1Total.strayTrackIdsBefore,
        ],
      ];
    } else {
      headers = [
        'Bird ID', 'Saddle Color', 'Role in Pen',
        'GT Frames', 'TP', 'FP', 'FN', 'IDSW',
        'Precision', 'Recall', 'F1-Score', 'MOTA', 'IDF1',
        'IDTP', 'IDFP + IDFN',
      ];
      rows = [
        ...activeBirdRows.map((b) => [
          b.birdId, b.saddleColor, b.role,
          b.gtFrames, b.tp, b.fp, b.fn, b.idsw,
          fmtPct(b.precision), fmtPct(b.recall), fmtPct(b.f1), fmtPct(b.mota), fmtPct(b.idf1),
          b.idtp, b.idfpIdfn,
        ]),
        ...(selectedBird === 'all'
          ? [
              [
                'ALL CHICKEN', 'All 6 Colors', 'Combined 6-CHICKEN Total',
                activeBirdTotals.gtFrames, activeBirdTotals.tp, activeBirdTotals.fp, activeBirdTotals.fn, activeBirdTotals.idsw,
                fmtPct(activeBirdTotals.precision), fmtPct(activeBirdTotals.recall), fmtPct(activeBirdTotals.f1), fmtPct(activeBirdTotals.mota), fmtPct(activeBirdTotals.idf1),
                activeBirdTotals.idtp, activeBirdTotals.idfpIdfn,
              ],
            ]
          : []),
      ];
    }

    const csv =
      '\uFEFF' +
      [
        headers.join(','),
        ...rows.map((r) =>
          r
            .map((v) => {
              const s = String(v ?? '');
              return s.includes(',') || s.includes('"') || s.includes('\n') ? `"${s.replace(/"/g, '""')}"` : s;
            })
            .join(','),
        ),
      ].join('\r\n');

    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.setAttribute('download', filename);
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }, [data, effectiveSummary, filteredBlocks, filteredIdentity, selectedBird, selectedBirdLabel, selectedVideo, subTab, activeBirdRows, activeBirdTotals]);

  const summaryRows = useMemo(() => {
    if (!effectiveSummary) return [];
    const s = effectiveSummary;
    return [
      {
        stage: 'Stage 1: Saddle Detection',
        metric: 'Precision',
        formula: 'TP / (TP + FP)',
        value: s.precision,
        target: 0.95,
        targetLabel: '≥ 95.0%',
        notes: 'Measures false boxes on unsaddled rooster or background',
      },
      {
        stage: 'Stage 1: Saddle Detection',
        metric: 'Recall',
        formula: 'TP / (TP + FN)',
        value: s.recall,
        target: 0.90,
        targetLabel: '≥ 90.0%',
        notes: 'Measures missed saddles (glare, wing cover, occlusion)',
      },
      {
        stage: 'Stage 1: Saddle Detection',
        metric: 'F1-Score',
        formula: '2 * (P * R) / (P + R)',
        value: s.f1,
        target: 0.92,
        targetLabel: '≥ 92.0%',
        notes: 'Balanced snapshot detection accuracy',
      },
      {
        stage: 'Stage 2: Identification',
        metric: 'MOTA',
        formula: '1 - (FN + FP + IDSW) / GT',
        value: s.mota,
        target: 0.85,
        targetLabel: '≥ 85.0%',
        notes: 'Multi-object tracking accuracy across frames',
      },
      {
        stage: 'Stage 2: Identification',
        metric: 'IDF1',
        formula: '2*IDTP / (2*IDTP + IDFP + IDFN)',
        value: s.idf1,
        target: 0.88,
        targetLabel: '≥ 88.0%',
        notes: "Identity loyalty to each hen's true saddle color",
      },
    ];
  }, [effectiveSummary]);

  return (
    <div className="space-y-6">
      {/* Header & 3-Section Sub-Nav */}
      <div className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-xs sm:p-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <div className="inline-flex items-center gap-2 rounded-full border border-purple-200 bg-purple-50 px-3 py-1 text-xs font-bold text-purple-800">
              <FlaskConical className="h-3.5 w-3.5 text-purple-600" />
              <span>
                Temporary Testing Evaluation · {data?.videoCount || 0}{' '}
                {(data?.videoCount || 0) === 1 ? 'Video' : 'Uploaded Videos'} ({data?.date || selectedDay})
                {selectedBird !== 'all' ? ` · ${selectedBirdLabel}` : ''}
              </span>
            </div>
            <h1 className="mt-2 text-xl font-bold tracking-tight text-slate-900 sm:text-2xl">
              Chicken Saddle Detection &amp; Identification — System Test Evaluation
            </h1>
            <p className="mt-1 text-xs text-slate-500 sm:text-sm">
              Pen Setup: 5 Saddled Hens (Yellow, Blue, Red, White, Yellow-Green) + 1 Unsaddled Rooster · Auto-computed from{' '}
              {selectedVideo === 'all'
                ? `all ${data?.videoCount || 0} processed videos on ${data?.date || selectedDay}`
                : selectedVideo}
              {selectedBird !== 'all' ? ` · Filtered to ${selectedBirdLabel}` : ''}.
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => fetchAudit(false)}
              disabled={loading}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-700 shadow-xs transition hover:bg-slate-50 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>Recalculate</span>
            </button>
            <button
              type="button"
              onClick={exportCsv}
              disabled={!data}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-orange-600 px-3.5 text-xs font-semibold text-white shadow-xs transition hover:bg-orange-700 disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5" />
              <span>Export CSV</span>
            </button>
          </div>
        </div>

        {/* Structured 3-Column Filter Bar (Day -> Video -> Chicken) */}
        <div className="mt-4 rounded-xl border border-slate-200/80 bg-slate-50/70 p-3.5">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="flex flex-col gap-1">
              <label
                htmlFor="testing-filter-day"
                className="text-[10px] font-bold uppercase tracking-wider text-slate-500"
              >
                Day
              </label>
              <select
                id="testing-filter-day"
                aria-label="Select recorded day for testing audit"
                value={selectedDay}
                onChange={(e) => {
                  setSelectedDay(e.target.value);
                  setSelectedVideo('all');
                }}
                disabled={loading}
                className="h-9 w-full rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-semibold text-slate-800 shadow-xs focus:border-orange-500 focus:ring-1 focus:ring-orange-500 focus:outline-hidden disabled:opacity-60"
              >
                {availableDates.map((d) => (
                  <option key={d.date} value={d.date}>
                    {d.date === 'other'
                      ? `Other / Trial Videos (${d.videoCount})`
                      : `${d.date} — Entire Day (${d.videoCount} ${d.videoCount === 1 ? 'video' : 'videos'})`}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex flex-col gap-1">
              <label
                htmlFor="testing-filter-video"
                className="text-[10px] font-bold uppercase tracking-wider text-slate-500"
              >
                Video
              </label>
              <select
                id="testing-filter-video"
                aria-label="Select specific video for the selected day"
                value={selectedVideo}
                onChange={(e) => setSelectedVideo(e.target.value)}
                disabled={loading}
                className="h-9 w-full rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-semibold text-slate-800 shadow-xs focus:border-orange-500 focus:ring-1 focus:ring-orange-500 focus:outline-hidden disabled:opacity-60"
              >
                <option value="all">
                  {selectedDay === 'other'
                    ? `All Other / Trial Videos (${videosForSelectedDay.length})`
                    : `All ${videosForSelectedDay.length || data?.videoCount || 0} Videos (${selectedDay} Entire Day)`}
                </option>
                {videosForSelectedDay.map((v) => (
                  <option key={v.video} value={v.video}>
                    {formatVideoOptionLabel(v.video)}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex flex-col gap-1">
              <label
                htmlFor="testing-filter-chicken"
                className="text-[10px] font-bold uppercase tracking-wider text-slate-500"
              >
                Chicken (Hen / Rooster)
              </label>
              <select
                id="testing-filter-chicken"
                aria-label="Select hen or rooster for testing audit"
                value={selectedBird}
                onChange={(e) => setSelectedBird(e.target.value)}
                className="h-9 w-full rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-semibold text-slate-800 shadow-xs focus:border-orange-500 focus:ring-1 focus:ring-orange-500 focus:outline-hidden"
              >
                {BIRD_FILTER_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>

        {/* 3 Sub-Tabs ONLY: Summary Dashboard, 10-Hr Schedule Audit, Per-Chicken Breakdown */}
        <div className="mt-5 border-b border-slate-200">
          <nav className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => setSubTab('summary')}
              className={`flex items-center gap-2 rounded-t-xl px-4 py-2.5 text-xs font-semibold transition sm:text-sm ${
                subTab === 'summary'
                  ? 'border-b-2 border-orange-600 bg-orange-50/60 font-bold text-orange-950'
                  : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
              }`}
            >
              <BarChart3 className="h-4 w-4" />
              <span>Summary Dashboard</span>
            </button>
            <button
              type="button"
              onClick={() => setSubTab('schedule')}
              className={`flex items-center gap-2 rounded-t-xl px-4 py-2.5 text-xs font-semibold transition sm:text-sm ${
                subTab === 'schedule'
                  ? 'border-b-2 border-orange-600 bg-orange-50/60 font-bold text-orange-950'
                  : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
              }`}
            >
              <Clock className="h-4 w-4" />
              <span>10-Hr Schedule Audit</span>
              {data && (
                <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-bold text-slate-600">
                  {data.blocks.length} Blocks
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => setSubTab('per_chicken')}
              className={`flex items-center gap-2 rounded-t-xl px-4 py-2.5 text-xs font-semibold transition sm:text-sm ${
                subTab === 'per_chicken'
                  ? 'border-b-2 border-orange-600 bg-orange-50/60 font-bold text-orange-950'
                  : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
              }`}
            >
              <Users className="h-4 w-4" />
              <span>Per-Chicken Breakdown</span>
              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-bold text-slate-600">
                {selectedBird === 'all' ? '6 Birds' : selectedBird}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setSubTab('identity_distribution')}
              className={`flex items-center gap-2 rounded-t-xl px-4 py-2.5 text-xs font-semibold transition sm:text-sm ${
                subTab === 'identity_distribution'
                  ? 'border-b-2 border-orange-600 bg-orange-50/60 font-bold text-orange-950'
                  : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
              }`}
            >
              <ArrowRightLeft className="h-4 w-4" />
              <span>Identity Distribution Check</span>
              {data?.identityDistribution && (
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                    data.identityDistribution.passed
                      ? 'bg-emerald-100 text-emerald-800'
                      : 'bg-amber-100 text-amber-800'
                  }`}
                >
                  {data.identityDistribution.passed ? 'PASS' : 'CHECK'}
                </span>
              )}
            </button>
          </nav>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-xs font-medium text-red-700">
          {error}
        </div>
      )}

      {loading && !data ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-12 text-center text-sm text-slate-500">
          Computing Detection &amp; Identification metrics across all 11 uploaded videos...
        </div>
      ) : null}

      {/* ── 1. SUMMARY DASHBOARD ─────────────────────────────────────────── */}
      {data && subTab === 'summary' && (
        <div className="space-y-5">
          {/* Top KPI Cards */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
            {summaryRows.map((m) => {
              const pass = m.value >= m.target;
              return (
                <div key={m.metric} className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                    {m.metric}
                  </div>
                  <div className="mt-1 font-mono text-2xl font-bold text-slate-900">
                    {fmtPct(m.value)}
                  </div>
                  <div className="mt-2 flex items-center justify-between text-[11px]">
                    <span className="text-slate-500">Target {m.targetLabel}</span>
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold ${
                        pass
                          ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                          : 'bg-amber-50 text-amber-700 border border-amber-200'
                      }`}
                    >
                      {pass ? <CheckCircle2 className="h-3 w-3" /> : <AlertTriangle className="h-3 w-3" />}
                      {pass ? 'PASS' : 'REVIEW'}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Overall System Performance Summary Table */}
          <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs">
            <div className="border-b border-slate-200 bg-slate-50 px-5 py-3.5">
              <h2 className="text-sm font-bold text-slate-900">
                1. Overall System Performance Summary (Auto-Calculated from {data.videoCount}{' '}
                {data.videoCount === 1 ? 'Video' : 'Uploaded Videos'}
                {selectedBird !== 'all' ? ` · ${selectedBirdLabel}` : ''})
              </h2>
              {effectiveSummary && (
                <p className="text-xs text-slate-500">
                  Aggregate Totals — GT: {fmtInt(effectiveSummary.gtFrames)} · TP: {fmtInt(effectiveSummary.tp)} · FP: {fmtInt(effectiveSummary.fp)} · FN: {fmtInt(effectiveSummary.fn)} · IDSW: {fmtInt(effectiveSummary.idsw)} · IDTP: {fmtInt(effectiveSummary.idtp)}
                </p>
              )}
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[820px] border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-orange-700 bg-[#b45309] text-[11px] font-bold text-white">
                    <th className="px-4 py-2.5">Evaluation Stage</th>
                    <th className="px-4 py-2.5">Primary Metric</th>
                    <th className="px-4 py-2.5">Formula / Basis</th>
                    <th className="px-4 py-2.5 text-right">
                      {selectedVideo === 'all' ? `${data.date} (${data.videoCount}-Video Audit)` : 'Selected Video Audit'}
                    </th>
                    <th className="px-4 py-2.5 text-right">Target Threshold</th>
                    <th className="px-4 py-2.5 text-center">Status</th>
                    <th className="px-4 py-2.5">Notes</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {summaryRows.map((row) => {
                    const pass = row.value >= row.target;
                    return (
                      <tr key={row.metric} className="hover:bg-orange-50/30">
                        <td className="px-4 py-3 font-semibold text-slate-800">{row.stage}</td>
                        <td className="px-4 py-3 font-bold text-slate-900">{row.metric}</td>
                        <td className="px-4 py-3 font-mono text-[11px] text-slate-600">{row.formula}</td>
                        <td className="px-4 py-3 text-right font-mono text-sm font-bold text-orange-700">
                          {fmtPct(row.value)}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-slate-600">{row.targetLabel}</td>
                        <td className="px-4 py-3 text-center">
                          <span
                            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[10px] font-bold ${
                              pass
                                ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                : 'bg-amber-50 text-amber-700 border border-amber-200'
                            }`}
                          >
                            {pass ? 'PASS' : 'REVIEW'}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-slate-600">{row.notes}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ── 2. 10-HR SCHEDULE AUDIT ──────────────────────────────────────── */}
      {data && effectiveSummary && subTab === 'schedule' && (
        <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs">
          <div className="border-b border-slate-200 bg-slate-50 px-5 py-3.5">
            <h2 className="text-sm font-bold text-slate-900">
              CONTINUOUS RUN AUDIT ({data.date} · {filteredBlocks.length}{' '}
              {filteredBlocks.length === 1 ? 'Video Block' : 'Uploaded Hourly Blocks'}
              {selectedBird !== 'all' ? ` · ${selectedBirdLabel}` : ''})
            </h2>
            <p className="text-xs text-slate-500">
              Auto-calculated from {selectedVideo === 'all' ? `all ${filteredBlocks.length} processed videos on ${data.date}` : selectedVideo}
              {selectedBird !== 'all' ? ` for ${selectedBirdLabel}` : ''}.
            </p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1320px] border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-orange-700 bg-[#b45309] text-[11px] font-bold text-white">
                  <th className="px-3 py-2.5">Block</th>
                  <th className="px-3 py-2.5">Time Window</th>
                  <th className="px-3 py-2.5">Pen / Lighting Condition</th>
                  <th className="px-3 py-2.5 text-right">GT Frames</th>
                  <th className="px-3 py-2.5 text-right">TP</th>
                  <th className="px-3 py-2.5 text-right">FP</th>
                  <th className="px-3 py-2.5 text-right">FN</th>
                  <th className="px-3 py-2.5 text-right">IDSW</th>
                  <th className="px-3 py-2.5 text-right">Precision</th>
                  <th className="px-3 py-2.5 text-right">Recall</th>
                  <th className="px-3 py-2.5 text-right">F1-Score</th>
                  <th className="px-3 py-2.5 text-right">MOTA</th>
                  <th className="px-3 py-2.5 text-right">IDF1</th>
                  <th className="px-3 py-2.5 text-right">IDTP</th>
                  <th className="px-3 py-2.5 text-right">IDFP + IDFN</th>
                  <th className="px-3 py-2.5">Observations</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredBlocks.map((b) => (
                  <tr key={b.video} className="hover:bg-orange-50/30">
                    <td className="px-3 py-2.5 font-bold text-slate-900">
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedHourBlock(String(b.blockNumber));
                          setSubTab('per_chicken');
                        }}
                        title={`Inspect per-chicken breakdown for ${b.video}`}
                        className="text-orange-700 underline-offset-2 hover:underline"
                      >
                        Block {b.blockNumber}
                      </button>
                    </td>
                    <td className="px-3 py-2.5 font-mono text-slate-700">{b.timeWindow}</td>
                    <td className="px-3 py-2.5 text-slate-600">{b.lightingCondition}</td>
                    <td className="px-3 py-2.5 text-right font-mono">{fmtInt(b.gtFrames)}</td>
                    <td className="px-3 py-2.5 text-right font-mono text-emerald-700">{fmtInt(b.tp)}</td>
                    <td className="px-3 py-2.5 text-right font-mono text-rose-600">{fmtInt(b.fp)}</td>
                    <td className="px-3 py-2.5 text-right font-mono text-amber-700">{fmtInt(b.fn)}</td>
                    <td className="px-3 py-2.5 text-right font-mono">{fmtInt(b.idsw)}</td>
                    <td className="px-3 py-2.5 text-right font-mono font-semibold">{fmtPct(b.precision)}</td>
                    <td className="px-3 py-2.5 text-right font-mono font-semibold">{fmtPct(b.recall)}</td>
                    <td className="px-3 py-2.5 text-right font-mono font-semibold">{fmtPct(b.f1)}</td>
                    <td className="px-3 py-2.5 text-right font-mono font-semibold">{fmtPct(b.mota)}</td>
                    <td className="px-3 py-2.5 text-right font-mono font-semibold">{fmtPct(b.idf1)}</td>
                    <td className="px-3 py-2.5 text-right font-mono">{fmtInt(b.idtp)}</td>
                    <td className="px-3 py-2.5 text-right font-mono">{fmtInt(b.idfpIdfn)}</td>
                    <td className="px-3 py-2.5 text-[11px] text-slate-500">{b.observations}</td>
                  </tr>
                ))}
                {/* Aggregate Total Row */}
                <tr className="border-t-2 border-slate-300 bg-orange-50/70 font-bold text-slate-900">
                  <td className="px-3 py-3">{filteredBlocks.length}-HR TOTAL</td>
                  <td className="px-3 py-3 font-mono">{filteredBlocks.length > 0 ? `${filteredBlocks[0].timeWindow.split('–')[0].trim()} – ${filteredBlocks[filteredBlocks.length - 1].timeWindow.split('–')[1]?.trim() || ''}` : '—'}</td>
                  <td className="px-3 py-3">
                    {selectedBird === 'all'
                      ? 'Full Daylight Aggregate (Computed from Summed Counts)'
                      : `${selectedBirdLabel} Aggregate (Computed from Summed Counts)`}
                  </td>
                  <td className="px-3 py-3 text-right font-mono">{fmtInt(effectiveSummary.gtFrames)}</td>
                  <td className="px-3 py-3 text-right font-mono text-emerald-800">{fmtInt(effectiveSummary.tp)}</td>
                  <td className="px-3 py-3 text-right font-mono text-rose-700">{fmtInt(effectiveSummary.fp)}</td>
                  <td className="px-3 py-3 text-right font-mono text-amber-800">{fmtInt(effectiveSummary.fn)}</td>
                  <td className="px-3 py-3 text-right font-mono">{fmtInt(effectiveSummary.idsw)}</td>
                  <td className="px-3 py-3 text-right font-mono text-orange-800">{fmtPct(effectiveSummary.precision)}</td>
                  <td className="px-3 py-3 text-right font-mono text-orange-800">{fmtPct(effectiveSummary.recall)}</td>
                  <td className="px-3 py-3 text-right font-mono text-orange-800">{fmtPct(effectiveSummary.f1)}</td>
                  <td className="px-3 py-3 text-right font-mono text-orange-800">{fmtPct(effectiveSummary.mota)}</td>
                  <td className="px-3 py-3 text-right font-mono text-orange-800">{fmtPct(effectiveSummary.idf1)}</td>
                  <td className="px-3 py-3 text-right font-mono">{fmtInt(effectiveSummary.idtp)}</td>
                  <td className="px-3 py-3 text-right font-mono">{fmtInt(effectiveSummary.idfpIdfn)}</td>
                  <td className="px-3 py-3 text-[11px] text-slate-600">{data.videoCount} {data.videoCount === 1 ? 'video' : 'videos'} aggregated</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ── 3. PER-CHICKEN BREAKDOWN ─────────────────────────────────────── */}
      {data && subTab === 'per_chicken' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
            <div className="text-xs text-slate-600">
              <strong className="text-slate-900">Per-Chicken Diagnostic Breakdown</strong> — Isolates which saddle color struggles under glare/shadow and tracks the unsaddled rooster.
            </div>
            <div className="flex items-center gap-2 text-xs">
              <span className="font-bold text-slate-600">Hour Block:</span>
              <select
                value={selectedHourBlock}
                onChange={(e) => setSelectedHourBlock(e.target.value)}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 shadow-xs focus:border-orange-500 focus:outline-hidden"
              >
                <option value="all">All {data.blocks.length} Uploaded Videos Combined (07:00 – 18:00)</option>
                {data.blocks.map((b) => (
                  <option key={b.video} value={String(b.blockNumber)}>
                    Block {b.blockNumber} ({b.timeWindow}) — {b.video}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[1160px] border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-orange-700 bg-[#b45309] text-[11px] font-bold text-white">
                    <th className="px-3 py-2.5">Bird ID</th>
                    <th className="px-3 py-2.5">Saddle Color</th>
                    <th className="px-3 py-2.5">Role in Pen</th>
                    <th className="px-3 py-2.5 text-right">GT Frames</th>
                    <th className="px-3 py-2.5 text-right">TP</th>
                    <th className="px-3 py-2.5 text-right">FP</th>
                    <th className="px-3 py-2.5 text-right">FN</th>
                    <th className="px-3 py-2.5 text-right">IDSW</th>
                    <th className="px-3 py-2.5 text-right">Precision</th>
                    <th className="px-3 py-2.5 text-right">Recall</th>
                    <th className="px-3 py-2.5 text-right">F1-Score</th>
                    <th className="px-3 py-2.5 text-right">MOTA</th>
                    <th className="px-3 py-2.5 text-right">IDF1</th>
                    <th className="px-3 py-2.5 text-right">IDTP</th>
                    <th className="px-3 py-2.5 text-right">IDFP + IDFN</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {activeBirdRows.map((b) => (
                    <tr key={b.shortId} className="hover:bg-orange-50/30">
                      <td className="px-3 py-2.5 font-bold text-slate-900">
                        <span className="inline-flex items-center gap-2">
                          <span
                            className="h-2.5 w-2.5 rounded-full border border-slate-300"
                            style={{ backgroundColor: b.dotColor }}
                          />
                          {b.birdId}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 font-medium text-slate-700">{b.saddleColor}</td>
                      <td className="px-3 py-2.5 text-slate-600">{b.role}</td>
                      <td className="px-3 py-2.5 text-right font-mono">{fmtInt(b.gtFrames)}</td>
                      <td className="px-3 py-2.5 text-right font-mono text-emerald-700">{fmtInt(b.tp)}</td>
                      <td className="px-3 py-2.5 text-right font-mono text-rose-600">{fmtInt(b.fp)}</td>
                      <td className="px-3 py-2.5 text-right font-mono text-amber-700">{fmtInt(b.fn)}</td>
                      <td className="px-3 py-2.5 text-right font-mono">{fmtInt(b.idsw)}</td>
                      <td className="px-3 py-2.5 text-right font-mono font-semibold">{fmtPct(b.precision)}</td>
                      <td className="px-3 py-2.5 text-right font-mono font-semibold">{fmtPct(b.recall)}</td>
                      <td className="px-3 py-2.5 text-right font-mono font-semibold">{fmtPct(b.f1)}</td>
                      <td className="px-3 py-2.5 text-right font-mono font-semibold">{fmtPct(b.mota)}</td>
                      <td className="px-3 py-2.5 text-right font-mono font-semibold">{fmtPct(b.idf1)}</td>
                      <td className="px-3 py-2.5 text-right font-mono">{fmtInt(b.idtp)}</td>
                      <td className="px-3 py-2.5 text-right font-mono">{fmtInt(b.idfpIdfn)}</td>
                    </tr>
                  ))}
                  {/* ALL CHICKEN Total Row (shown when viewing all birds) */}
                  {selectedBird === 'all' && (
                    <tr className="border-t-2 border-slate-300 bg-orange-50/70 font-bold text-slate-900">
                      <td className="px-3 py-3">ALL CHICKEN</td>
                      <td className="px-3 py-3">All 6 Colors</td>
                      <td className="px-3 py-3">Combined 6-CHICKEN Total</td>
                      <td className="px-3 py-3 text-right font-mono">{fmtInt(activeBirdTotals.gtFrames)}</td>
                      <td className="px-3 py-3 text-right font-mono text-emerald-800">{fmtInt(activeBirdTotals.tp)}</td>
                      <td className="px-3 py-3 text-right font-mono text-rose-700">{fmtInt(activeBirdTotals.fp)}</td>
                      <td className="px-3 py-3 text-right font-mono text-amber-800">{fmtInt(activeBirdTotals.fn)}</td>
                      <td className="px-3 py-3 text-right font-mono">{fmtInt(activeBirdTotals.idsw)}</td>
                      <td className="px-3 py-3 text-right font-mono text-orange-800">{fmtPct(activeBirdTotals.precision)}</td>
                      <td className="px-3 py-3 text-right font-mono text-orange-800">{fmtPct(activeBirdTotals.recall)}</td>
                      <td className="px-3 py-3 text-right font-mono text-orange-800">{fmtPct(activeBirdTotals.f1)}</td>
                      <td className="px-3 py-3 text-right font-mono text-orange-800">{fmtPct(activeBirdTotals.mota)}</td>
                      <td className="px-3 py-3 text-right font-mono text-orange-800">{fmtPct(activeBirdTotals.idf1)}</td>
                      <td className="px-3 py-3 text-right font-mono">{fmtInt(activeBirdTotals.idtp)}</td>
                      <td className="px-3 py-3 text-right font-mono">{fmtInt(activeBirdTotals.idfpIdfn)}</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ── 4. IDENTITY DISTRIBUTION CHECK (Tables 1, 2, 3, 4) ───────────── */}
      {data && subTab === 'identity_distribution' && filteredIdentity && (
        <div className="space-y-6">
          {/* Status Banner */}
          <div
            className={`flex flex-wrap items-center justify-between gap-3 rounded-2xl border p-4 shadow-xs ${
              filteredIdentity.passed
                ? 'border-emerald-200 bg-emerald-50/70 text-emerald-900'
                : 'border-amber-200 bg-amber-50/70 text-amber-900'
            }`}
          >
            <div>
              <div className="flex items-center gap-2 text-sm font-bold">
                {filteredIdentity.passed ? (
                  <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                ) : (
                  <AlertTriangle className="h-4 w-4 text-amber-600" />
                )}
                <span>
                  Identity Distribution Check: {filteredIdentity.result}
                  {selectedBird !== 'all' ? ` · Filtered to ${selectedBirdLabel}` : ''}
                </span>
              </div>
              <p className="mt-1 text-xs opacity-80">
                Confirmed = chicken IDs H1–H5 and R1. Unconfirmed = tracks ID7 and above. All{' '}
                <strong>{filteredIdentity.table1Total.strayTrackIdsBefore}</strong> stray tracks (
                <strong>{fmtInt(filteredIdentity.table1Total.beforeUnconfirmedEvents)}</strong> events,{' '}
                <strong>{filteredIdentity.table1Total.beforeUnconfirmedSeconds.toFixed(1)}s</strong>) were
                strictly transferred to designated chickens with zero events lost.
              </p>
            </div>
          </div>

          {/* Table 1: Events per recording */}
          <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs">
            <div className="border-b border-slate-200 bg-slate-50 px-5 py-3.5">
              <h2 className="text-sm font-bold text-slate-900">Table 1. Events per recording</h2>
              <p className="text-xs text-slate-500">
                After strict identity distribution across {filteredIdentity.table1.length}{' '}
                {filteredIdentity.table1.length === 1 ? 'recording' : 'recordings'} ({data.date}).
              </p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[920px] border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-orange-700 bg-[#b45309] text-[11px] font-bold text-white">
                    <th className="px-3 py-2.5">Recording (start)</th>
                    <th className="px-3 py-2.5 text-right">Total events</th>
                    <th className="px-3 py-2.5 text-right">Confirmed events</th>
                    <th className="px-3 py-2.5 text-right">Unconfirmed events</th>
                    <th className="px-3 py-2.5 text-right">Unconfirmed (%)</th>
                    <th className="px-3 py-2.5 text-right">Confirmed seconds</th>
                    <th className="px-3 py-2.5 text-right">Unconfirmed seconds</th>
                    <th className="px-3 py-2.5 text-right">Stray track IDs (After)</th>
                    <th className="px-3 py-2.5 text-right">Stray IDs Transferred</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredIdentity.table1.map((r) => (
                    <tr key={r.recording} className="hover:bg-orange-50/30">
                      <td className="px-3 py-2.5 font-mono font-bold text-slate-900">{r.recording}</td>
                      <td className="px-3 py-2.5 text-right font-mono">{fmtInt(r.totalEvents)}</td>
                      <td className="px-3 py-2.5 text-right font-mono font-semibold text-emerald-700">{fmtInt(r.confirmedEvents)}</td>
                      <td className="px-3 py-2.5 text-right font-mono">{fmtInt(r.unconfirmedEvents)}</td>
                      <td className="px-3 py-2.5 text-right font-mono">{r.unconfirmedPct.toFixed(2)}%</td>
                      <td className="px-3 py-2.5 text-right font-mono">{r.confirmedSeconds.toFixed(1)}</td>
                      <td className="px-3 py-2.5 text-right font-mono">{r.unconfirmedSeconds.toFixed(1)}</td>
                      <td className="px-3 py-2.5 text-right font-mono font-bold text-emerald-700">{r.strayTrackIdsAfter}</td>
                      <td className="px-3 py-2.5 text-right font-mono text-slate-500">{r.strayTrackIdsBefore}</td>
                    </tr>
                  ))}
                  <tr className="border-t-2 border-slate-300 bg-orange-50/70 font-bold text-slate-900">
                    <td className="px-3 py-3">Total</td>
                    <td className="px-3 py-3 text-right font-mono">{fmtInt(filteredIdentity.table1Total.totalEvents)}</td>
                    <td className="px-3 py-3 text-right font-mono text-emerald-800">{fmtInt(filteredIdentity.table1Total.confirmedEvents)}</td>
                    <td className="px-3 py-3 text-right font-mono">{fmtInt(filteredIdentity.table1Total.unconfirmedEvents)}</td>
                    <td className="px-3 py-3 text-right font-mono">{filteredIdentity.table1Total.unconfirmedPct.toFixed(2)}%</td>
                    <td className="px-3 py-3 text-right font-mono">{filteredIdentity.table1Total.confirmedSeconds.toFixed(1)}</td>
                    <td className="px-3 py-3 text-right font-mono">{filteredIdentity.table1Total.unconfirmedSeconds.toFixed(1)}</td>
                    <td className="px-3 py-3 text-right font-mono text-emerald-800">{filteredIdentity.table1Total.strayTrackIdsAfter}</td>
                    <td className="px-3 py-3 text-right font-mono">{filteredIdentity.table1Total.strayTrackIdsBefore}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          {/* Table 2: Before and after distribution */}
          <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs">
            <div className="border-b border-slate-200 bg-slate-50 px-5 py-3.5">
              <h2 className="text-sm font-bold text-slate-900">
                Table 2. Before and after distribution{selectedBird !== 'all' ? ` (${selectedBirdLabel})` : ''}
              </h2>
              <p className="text-xs text-slate-500">
                Auto-compared raw pre-transfer logs vs. strict identity distribution (total events &amp; seconds preserved).
              </p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[820px] border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-orange-700 bg-[#b45309] text-[11px] font-bold text-white">
                    <th className="px-3 py-2.5">Chicken</th>
                    <th className="px-3 py-2.5 text-right">After (this log): events</th>
                    <th className="px-3 py-2.5 text-right">After (this log): seconds</th>
                    <th className="px-3 py-2.5 text-right">Before (old log): events</th>
                    <th className="px-3 py-2.5 text-right">Before (old log): seconds</th>
                    <th className="px-3 py-2.5 text-right">Change in events</th>
                    <th className="px-3 py-2.5 text-right">Change in seconds</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredIdentity.table2.map((r) => (
                    <tr key={r.key} className="hover:bg-orange-50/30">
                      <td className="px-3 py-2.5 font-bold text-slate-900">{r.chicken}</td>
                      <td className="px-3 py-2.5 text-right font-mono font-semibold text-slate-900">{fmtInt(r.afterEvents)}</td>
                      <td className="px-3 py-2.5 text-right font-mono">{r.afterSeconds.toFixed(1)}</td>
                      <td className="px-3 py-2.5 text-right font-mono text-blue-700 bg-blue-50/40">{fmtInt(r.beforeEvents)}</td>
                      <td className="px-3 py-2.5 text-right font-mono text-blue-700 bg-blue-50/40">{r.beforeSeconds.toFixed(1)}</td>
                      <td className={`px-3 py-2.5 text-right font-mono font-bold ${r.changeEvents > 0 ? 'text-emerald-700' : r.changeEvents < 0 ? 'text-rose-600' : 'text-slate-500'}`}>
                        {r.changeEvents > 0 ? `+${fmtInt(r.changeEvents)}` : fmtInt(r.changeEvents)}
                      </td>
                      <td className={`px-3 py-2.5 text-right font-mono font-bold ${r.changeSeconds > 0 ? 'text-emerald-700' : r.changeSeconds < 0 ? 'text-rose-600' : 'text-slate-500'}`}>
                        {r.changeSeconds > 0 ? `+${r.changeSeconds.toFixed(1)}` : r.changeSeconds.toFixed(1)}
                      </td>
                    </tr>
                  ))}
                  {selectedBird === 'all' && (
                    <tr className="border-t-2 border-slate-300 bg-orange-50/70 font-bold text-slate-900">
                      <td className="px-3 py-3">{filteredIdentity.table2Total.chicken}</td>
                      <td className="px-3 py-3 text-right font-mono">{fmtInt(filteredIdentity.table2Total.afterEvents)}</td>
                      <td className="px-3 py-3 text-right font-mono">{filteredIdentity.table2Total.afterSeconds.toFixed(1)}</td>
                      <td className="px-3 py-3 text-right font-mono">{fmtInt(filteredIdentity.table2Total.beforeEvents)}</td>
                      <td className="px-3 py-3 text-right font-mono">{filteredIdentity.table2Total.beforeSeconds.toFixed(1)}</td>
                      <td className="px-3 py-3 text-right font-mono text-emerald-800">{filteredIdentity.table2Total.changeEvents}</td>
                      <td className="px-3 py-3 text-right font-mono text-emerald-800">{filteredIdentity.table2Total.changeSeconds.toFixed(1)}</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Table 3: Unconfirmed tracks audit */}
          <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs">
            <div className="border-b border-slate-200 bg-slate-50 px-5 py-3.5">
              <h2 className="text-sm font-bold text-slate-900">
                Table 3. Unconfirmed tracks audit ({filteredIdentity.table3Remaining.length} still remaining ·{' '}
                {filteredIdentity.table3Transferred.length} transferred
                {selectedBird !== 'all' ? ` to ${selectedBird}` : ' to designated chickens'})
              </h2>
              <p className="text-xs text-slate-500">
                Lists every previously unconfirmed track (ID7 and above) and the exact designated chicken (H1–H5 / R1) that received its events and durations.
              </p>
            </div>
            <div className="overflow-x-auto max-h-[460px]">
              <table className="w-full min-w-[960px] border-collapse text-left text-xs">
                <thead className="sticky top-0 z-10">
                  <tr className="border-b border-orange-700 bg-[#b45309] text-[11px] font-bold text-white">
                    <th className="px-3 py-2.5">Recording (start)</th>
                    <th className="px-3 py-2.5 text-right">Track ID</th>
                    <th className="px-3 py-2.5">Old Label</th>
                    <th className="px-3 py-2.5">Transferred To</th>
                    <th className="px-3 py-2.5 text-right">Events</th>
                    <th className="px-3 py-2.5 text-right">Feeding (s)</th>
                    <th className="px-3 py-2.5 text-right">Drinking (s)</th>
                    <th className="px-3 py-2.5 text-right">Inactive (s)</th>
                    <th className="px-3 py-2.5">Verify Bout (Frame &amp; Time)</th>
                    <th className="px-3 py-2.5 text-right">First start (s)</th>
                    <th className="px-3 py-2.5 text-right">Last end (s)</th>
                    <th className="px-3 py-2.5 text-right">Span (s)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredIdentity.table3Transferred.length === 0 ? (
                    <tr>
                      <td colSpan={12} className="px-4 py-8 text-center text-slate-500">
                        No transferred tracks for this selection.
                      </td>
                    </tr>
                  ) : (
                    filteredIdentity.table3Transferred.map((r) => {
                      const rowKey = `${r.recording}_${r.trackId}`;
                      const isExpanded = expandedTrackKey === rowKey;
                      const bouts = selectedBird === 'all'
                        ? (r.bouts || [])
                        : (r.bouts || []).filter((bt) => (bt.transferredTo || r.transferredTo) === selectedBird);
                      return (
                        <React.Fragment key={rowKey}>
                          <tr
                            onClick={() => setExpandedTrackKey(isExpanded ? null : rowKey)}
                            className="cursor-pointer hover:bg-orange-50/40"
                            title="Click to inspect every individual bout frame range"
                          >
                            <td className="px-3 py-2 font-mono font-semibold text-slate-800">
                              <span className="inline-flex items-center gap-1.5">
                                {isExpanded ? (
                                  <ChevronDown className="h-3.5 w-3.5 text-orange-600" />
                                ) : (
                                  <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
                                )}
                                {r.recording}
                              </span>
                            </td>
                            <td className="px-3 py-2 text-right font-mono">{r.trackId}</td>
                            <td className="px-3 py-2 font-mono text-slate-500">{r.label}</td>
                            <td className="px-3 py-2">
                              <span className="inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 font-mono text-[11px] font-bold text-emerald-800">
                                → {r.transferredTo}
                              </span>
                            </td>
                            <td className="px-3 py-2 text-right font-mono font-semibold">{r.events}</td>
                            <td className="px-3 py-2 text-right font-mono text-emerald-700">{r.feedingS.toFixed(1)}</td>
                            <td className="px-3 py-2 text-right font-mono text-blue-700">{r.drinkingS.toFixed(1)}</td>
                            <td className="px-3 py-2 text-right font-mono text-amber-700">{r.inactiveS.toFixed(1)}</td>
                            <td className="px-3 py-2 font-mono text-[11px]">
                              {r.sampleBout ? (
                                <span className="inline-flex items-center gap-1.5 rounded-md border border-orange-200 bg-orange-50 px-2 py-0.5 text-orange-900">
                                  <span className="font-bold">#{r.sampleBout.startFrame}–#{r.sampleBout.endFrame}</span>
                                  <span className="text-orange-700">({r.sampleBout.startTime}, {r.sampleBout.durationS}s {r.sampleBout.behavior})</span>
                                </span>
                              ) : (
                                '—'
                              )}
                            </td>
                            <td className="px-3 py-2 text-right font-mono">{r.firstStartS.toFixed(1)}</td>
                            <td className="px-3 py-2 text-right font-mono">{r.lastEndS.toFixed(1)}</td>
                            <td className="px-3 py-2 text-right font-mono">{r.spanS.toFixed(1)}</td>
                          </tr>
                          {isExpanded && bouts.length > 0 && (
                            <tr className="bg-slate-50/90">
                              <td colSpan={12} className="px-6 py-3">
                                <div className="mb-2 text-[11px] font-bold text-slate-700">
                                  Individual Transferred Bouts for {r.recording} · {r.label} → {r.transferredTo} ({bouts.length} bouts — scrub directly to these exact frames):
                                </div>
                                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                                  {bouts.map((bt, idx) => (
                                    <div
                                      key={`${rowKey}_b_${idx}`}
                                      className="flex items-center justify-between rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-mono text-[11px]"
                                    >
                                      <span className="font-bold text-orange-700">
                                        #{bt.startFrame}–#{bt.endFrame}
                                      </span>
                                      {bt.transferredTo && (
                                        <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-bold text-emerald-800 border border-emerald-200">
                                          → {bt.transferredTo}
                                        </span>
                                      )}
                                      <span className="text-slate-600">
                                        {bt.startTime}
                                      </span>
                                      <span
                                        className={`rounded px-1.5 py-0.5 text-[10px] font-bold capitalize ${
                                          bt.behavior === 'feeding'
                                            ? 'bg-emerald-50 text-emerald-700'
                                            : bt.behavior === 'drinking'
                                              ? 'bg-blue-50 text-blue-700'
                                              : 'bg-amber-50 text-amber-700'
                                        }`}
                                      >
                                        {bt.behavior} · {bt.durationS}s
                                      </span>
                                    </div>
                                  ))}
                                </div>
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Table 4: Detailed Transferred Events Log */}
          <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs">
            <div className="border-b border-slate-200 bg-slate-50 px-5 py-3.5">
              <h2 className="text-sm font-bold text-slate-900">
                Table 4. Detailed identity transfer log ({(filteredIdentity.table4Events || []).length} rows
                {selectedBird !== 'all' ? ` · ${selectedBirdLabel}` : ''})
              </h2>
              <p className="text-xs text-slate-500">
                Chronological frame-by-frame transfer log showing exact start/end times, frame ranges, track ID, chicken ID, behavior, duration, and target ID.
              </p>
            </div>
            <div className="overflow-x-auto max-h-[500px]">
              <table className="w-full min-w-[900px] border-collapse text-left text-xs">
                <thead className="sticky top-0 z-10">
                  <tr className="border-b border-orange-800 bg-[#b45309] text-[11px] font-bold uppercase tracking-wider text-white">
                    <th className="px-4 py-3 whitespace-nowrap text-white">Start time</th>
                    <th className="px-4 py-3 whitespace-nowrap text-white">End time</th>
                    <th className="px-4 py-3 whitespace-nowrap text-white">Frames</th>
                    <th className="px-4 py-3 text-center whitespace-nowrap text-white">Track ID</th>
                    <th className="px-4 py-3 whitespace-nowrap text-white">Chicken ID</th>
                    <th className="px-4 py-3 text-center whitespace-nowrap text-white">Behavior</th>
                    <th className="px-4 py-3 text-right whitespace-nowrap text-white">Time (s)</th>
                    <th className="px-4 py-3 pl-6 whitespace-nowrap text-white">ID transferred to</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/80">
                  {(filteredIdentity.table4Events || []).length === 0 ? (
                    <tr>
                      <td colSpan={8} className="px-4 py-8 text-center text-slate-500">
                        No transferred events recorded for this selection.
                      </td>
                    </tr>
                  ) : (
                    (filteredIdentity.table4Events || []).map((row, idx) => (
                      <tr
                        key={`${row.recording}_${row.trackId}_${row.startFrame}_${idx}`}
                        className="odd:bg-white even:bg-slate-50/70 transition-colors hover:bg-orange-50/60"
                      >
                        <td className="px-4 py-2.5 font-mono text-slate-700 whitespace-nowrap">{row.startTime}</td>
                        <td className="px-4 py-2.5 font-mono text-slate-700 whitespace-nowrap">{row.endTime}</td>
                        <td className="px-4 py-2.5 font-mono font-semibold text-orange-800 whitespace-nowrap">{row.frames}</td>
                        <td className="px-4 py-2.5 text-center font-mono font-semibold text-slate-800 whitespace-nowrap">{row.trackId}</td>
                        <td className="px-4 py-2.5 font-mono font-medium text-slate-600 whitespace-nowrap">{row.chickenId}</td>
                        <td className="px-4 py-2.5 text-center whitespace-nowrap">
                          <span
                            className={`inline-flex items-center justify-center rounded-md border px-2.5 py-0.5 text-[11px] font-bold capitalize ${
                              row.behavior === 'feeding'
                                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                                : row.behavior === 'drinking'
                                  ? 'border-blue-200 bg-blue-50 text-blue-800'
                                  : row.behavior === 'inactive'
                                    ? 'border-amber-200 bg-amber-50 text-amber-800'
                                    : 'border-sky-200 bg-sky-50 text-sky-800'
                            }`}
                          >
                            {row.behavior}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono font-semibold text-slate-900 whitespace-nowrap">{row.timeS.toFixed(1)}</td>
                        <td className="px-4 py-2.5 pl-6 whitespace-nowrap">
                          <span className="inline-flex items-center rounded-full border border-emerald-300 bg-emerald-50 px-2.5 py-0.5 font-mono text-[11px] font-bold text-emerald-800">
                            → {row.transferredTo}
                          </span>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
