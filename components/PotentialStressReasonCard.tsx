'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  Droplets,
  Info,
  RefreshCw,
  Thermometer,
  Volume2,
  Wind,
  X,
  XCircle,
} from 'lucide-react';
import type { DailyBehaviorLogRow, HourlyBirdMetrics } from '@/app/api/behavior-results/hourly/route';
import { fetchHourlyBehaviorData } from '@/lib/hourly-behavior-client';
import {
  buildPotentialStressAnalysis,
  formatCorrelationR,
  getBirdBehavioralThreshold,
  type CorrelationEnvParam,
} from '@/lib/behavioral-thresholds';

export interface HourlyEnvPoint {
  label: string;
  tempC: number | null;
  humidityPct: number | null;
  ammoniaPpm: number | null;
  soundDb: number | null;
}

interface PotentialStressReasonCardProps {
  selectedBirdId: string;
  selectedBirdName: string;
  selectedBirdColorHex?: string;
  activeDates: string[];
  activeRangeDescription?: string;
  tempC: number | null;
  humidityPct: number | null;
  ammoniaPpm: number | null;
  soundDb: number | null;
  hourlyEnvSeries?: HourlyEnvPoint[];
  parentLoading?: boolean;
  refreshVersion?: number;
}

function renderEnvIcon(param: CorrelationEnvParam) {
  switch (param) {
    case 'temperature':
      return <Thermometer className="h-3.5 w-3.5 text-orange-600 shrink-0" />;
    case 'humidity':
      return <Droplets className="h-3.5 w-3.5 text-sky-600 shrink-0" />;
    case 'ammonia':
      return <Wind className="h-3.5 w-3.5 text-emerald-600 shrink-0" />;
    case 'sound':
      return <Volume2 className="h-3.5 w-3.5 text-violet-600 shrink-0" />;
  }
}

function correlationStrengthWord(r: number): string {
  const abs = Math.abs(r);
  if (abs >= 0.5) return 'moderate–strong';
  if (abs >= 0.3) return 'moderate';
  return 'weak';
}

interface EnvConfigSpec {
  unit: string;
  minLimit: number;
  maxLimit: number;
  scaleMin: number;
  scaleMax: number;
  decimals: number;
  getValue: (p: HourlyEnvPoint) => number | null;
}

const ENV_SPECS: Record<CorrelationEnvParam, EnvConfigSpec> = {
  temperature: {
    unit: '°C',
    minLimit: 18,
    maxLimit: 26,
    scaleMin: 12,
    scaleMax: 40,
    decimals: 1,
    getValue: (p) => p.tempC,
  },
  humidity: {
    unit: '%',
    minLimit: 50,
    maxLimit: 70,
    scaleMin: 25,
    scaleMax: 95,
    decimals: 1,
    getValue: (p) => p.humidityPct,
  },
  ammonia: {
    unit: 'ppm',
    minLimit: 0,
    maxLimit: 10,
    scaleMin: 0,
    scaleMax: 15,
    decimals: 5,
    getValue: (p) => p.ammoniaPpm,
  },
  sound: {
    unit: 'dB',
    minLimit: 0,
    maxLimit: 80,
    scaleMin: 40,
    scaleMax: 100,
    decimals: 1,
    getValue: (p) => p.soundDb,
  },
};

function clampPct(v: number): number {
  return Math.max(2, Math.min(98, v));
}

function MiniEnvSparkline({
  values,
  labels,
  minLimit,
  maxLimit,
  scaleMin,
  scaleMax,
  isOutside,
}: {
  values: number[];
  labels: string[];
  minLimit: number;
  maxLimit: number;
  scaleMin: number;
  scaleMax: number;
  isOutside: boolean;
}) {
  const W = 240;
  const H = 70;
  const PAD_X = 10;
  const PAD_Y = 10;
  const innerW = W - PAD_X * 2;
  const innerH = H - PAD_Y * 2;

  const dataMin = values.length ? Math.min(...values, minLimit) : scaleMin;
  const dataMax = values.length ? Math.max(...values, maxLimit) : scaleMax;
  const padSpan = Math.max(0.5, (dataMax - dataMin) * 0.18);
  const yMin = dataMin - padSpan;
  const yMax = dataMax + padSpan;
  const span = Math.max(0.0001, yMax - yMin);

  const toY = (v: number) => PAD_Y + innerH - ((v - yMin) / span) * innerH;
  const minLineY = toY(minLimit);
  const maxLineY = toY(maxLimit);

  const pts = values.map((v, idx) => {
    const x =
      values.length <= 1
        ? PAD_X + innerW / 2
        : PAD_X + (idx / (values.length - 1)) * innerW;
    return { x, y: toY(v), v, label: labels[idx] || '' };
  });

  // Highlight peak index
  let peakIdx = 0;
  if (pts.length > 0) {
    for (let i = 1; i < pts.length; i++) {
      if (pts[i].v > pts[peakIdx].v) peakIdx = i;
    }
  }
  const peakPt = pts[peakIdx];
  const polylinePoints = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const areaPoints =
    pts.length >= 2
      ? `${pts[0].x.toFixed(1)},${(PAD_Y + innerH).toFixed(1)} ${polylinePoints} ${pts[pts.length - 1].x.toFixed(1)},${(PAD_Y + innerH).toFixed(1)}`
      : '';

  return (
    <div className="rounded-xl border border-slate-100 bg-slate-50/70 p-2.5 space-y-1.5">
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-[70px] overflow-visible">
        {/* Highlighted window band around peak */}
        {peakPt && (
          <rect
            x={Math.max(PAD_X, peakPt.x - 14)}
            y={PAD_Y - 3}
            width={28}
            height={innerH + 6}
            rx={5}
            fill={isOutside ? '#fed7aa' : '#bae6fd'}
            opacity={0.55}
          />
        )}
        {/* Upper & lower configured limit dashed lines */}
        <line
          x1={PAD_X}
          y1={maxLineY}
          x2={W - PAD_X}
          y2={maxLineY}
          stroke="#2dd4bf"
          strokeWidth="1.2"
          strokeDasharray="3 3"
        />
        {minLimit > 0 && (
          <line
            x1={PAD_X}
            y1={minLineY}
            x2={W - PAD_X}
            y2={minLineY}
            stroke="#2dd4bf"
            strokeWidth="1.2"
            strokeDasharray="3 3"
          />
        )}
        {/* Soft area fill under trend */}
        {areaPoints && (
          <polygon
            points={areaPoints}
            fill={isOutside ? '#ffedd5' : '#e0f2fe'}
            opacity={0.4}
          />
        )}
        {/* Trend line */}
        {pts.length >= 2 && (
          <polyline
            fill="none"
            stroke="#1e293b"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            points={polylinePoints}
          />
        )}
        {/* Data points */}
        {pts.map((p, i) => (
          <circle
            key={i}
            cx={p.x}
            cy={p.y}
            r={i === peakIdx ? 3.5 : 1.6}
            fill={i === peakIdx ? (isOutside ? '#ea580c' : '#0d9488') : '#475569'}
            stroke={i === peakIdx ? '#ffffff' : 'none'}
            strokeWidth={i === peakIdx ? 1.4 : 0}
          />
        ))}
      </svg>
      <div className="flex items-center justify-between text-[10px] text-slate-400">
        <span>{labels[0] || 'Start'}</span>
        <span>Shaded: peak · Dashed: limits</span>
        <span>{labels[labels.length - 1] || 'End'}</span>
      </div>
    </div>
  );
}

export default function PotentialStressReasonCard({
  selectedBirdId,
  selectedBirdName,
  selectedBirdColorHex = '#ef4444',
  activeDates,
  activeRangeDescription,
  tempC,
  humidityPct,
  ammoniaPpm,
  soundDb,
  hourlyEnvSeries = [],
  parentLoading = false,
  refreshVersion = 0,
}: PotentialStressReasonCardProps) {
  const datesKey = useMemo(() => [...activeDates].sort().join(','), [activeDates]);
  const [dayRows, setDayRows] = useState<DailyBehaviorLogRow[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [modalOpen, setModalOpen] = useState<boolean>(false);
  const lastRefreshRef = useRef<number>(refreshVersion);

  useEffect(() => {
    if (!datesKey) {
      setDayRows([]);
      return;
    }

    const isManualRefresh = refreshVersion !== lastRefreshRef.current;
    lastRefreshRef.current = refreshVersion;

    let cancelled = false;
    const load = async () => {
      setLoading(true);
      try {
        const data = await fetchHourlyBehaviorData(datesKey.split(','), {
          needHours: false,
          forceRefresh: isManualRefresh,
        });
        if (!cancelled) {
          setDayRows(data.days || []);
        }
      } catch {
        if (!cancelled) setDayRows([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [datesKey, refreshVersion]);

  useEffect(() => {
    if (!modalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setModalOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [modalOpen]);

  const { hasSufficientData, analysis, primaryIndicator, threshold } = useMemo(() => {
    const activeDayMetrics: HourlyBirdMetrics[] = [];
    let sufficient = false;
    for (const d of dayRows) {
      if (d.integrity !== 'intact') continue;
      if (d.hasSufficientData) sufficient = true;
      const dm =
        d.birds[selectedBirdId] ||
        (selectedBirdId === 'all_chicken' ? d.birds['all_chicken'] : undefined);
      if (dm) activeDayMetrics.push(dm);
    }

    const feedingFlagged = sufficient && activeDayMetrics.some((m) => m.feedingBelowNormal);
    const drinkingFlagged = sufficient && activeDayMetrics.some((m) => m.drinkingBelowNormal);
    const isolationFlagged = sufficient && activeDayMetrics.some((m) => m.isolationAboveNormal);
    const inactivityFlagged = sufficient && activeDayMetrics.some((m) => m.reducedMovementAboveNormal);

    const avg = (fn: (m: HourlyBirdMetrics) => number) =>
      activeDayMetrics.length > 0
        ? Math.round((activeDayMetrics.reduce((s, m) => s + fn(m), 0) / activeDayMetrics.length) * 10) / 10
        : 0;

    const thresh = getBirdBehavioralThreshold(selectedBirdId);

    // Pick primary flagged indicator for the modal hero bar
    let primary: {
      title: string;
      metricLabel: string;
      measuredPct: number;
      bandLow: number;
      bandHigh: number;
      scaleMax: number;
      direction: 'above' | 'below';
      rangeText: string;
    } | null = null;

    if (inactivityFlagged) {
      const val = avg((m) => m.reducedMovementPct);
      primary = {
        title: 'reduced locomotor activity',
        metricLabel: 'Inactive time in this period',
        measuredPct: val,
        bandLow: 0,
        bandHigh: Number(thresh.inactivityAbovePct.toFixed(1)),
        scaleMax: Math.max(50, Math.ceil(Math.max(val, thresh.inactivityAbovePct) * 1.25)),
        direction: 'above',
        rangeText: `0% to ${thresh.inactivityAbovePct.toFixed(1)}%`,
      };
    } else if (isolationFlagged) {
      const val = avg((m) => m.isolationPct);
      primary = {
        title: 'social isolation',
        metricLabel: 'Isolated time in this period',
        measuredPct: val,
        bandLow: 0,
        bandHigh: Number(thresh.isolationAbovePct.toFixed(1)),
        scaleMax: Math.max(45, Math.ceil(Math.max(val, thresh.isolationAbovePct) * 1.25)),
        direction: 'above',
        rangeText: `0% to ${thresh.isolationAbovePct.toFixed(1)}%`,
      };
    } else if (feedingFlagged) {
      const val = avg((m) => m.feedingPct);
      primary = {
        title: 'reduced feeding activity',
        metricLabel: 'Feeding time in this period',
        measuredPct: val,
        bandLow: Number(thresh.feedingAtOrBelowPct.toFixed(2)),
        bandHigh: 25,
        scaleMax: 30,
        direction: 'below',
        rangeText: `above ${thresh.feedingAtOrBelowPct.toFixed(2)}%`,
      };
    } else if (drinkingFlagged) {
      const val = avg((m) => m.drinkingPct);
      primary = {
        title: 'reduced drinking activity',
        metricLabel: 'Drinking time in this period',
        measuredPct: val,
        bandLow: Number(thresh.drinkingAtOrBelowPct.toFixed(2)),
        bandHigh: 10,
        scaleMax: 15,
        direction: 'below',
        rangeText: `above ${thresh.drinkingAtOrBelowPct.toFixed(2)}%`,
      };
    }

    const res = buildPotentialStressAnalysis({
      birdName: selectedBirdName,
      hasSufficientData: sufficient,
      feedingFlagged,
      drinkingFlagged,
      isolationFlagged,
      inactivityFlagged,
      tempC,
      humidityPct,
      ammoniaPpm,
      soundDb,
    });

    return { hasSufficientData: sufficient, analysis: res, primaryIndicator: primary, threshold: thresh };
  }, [dayRows, selectedBirdId, selectedBirdName, tempC, humidityPct, ammoniaPpm, soundDb]);

  // Helper to evaluate each reason's configured-range match for the modal
  const modalConditionCards = useMemo(() => {
    const rawByParam: Record<CorrelationEnvParam, number | null> = {
      temperature: tempC,
      humidity: humidityPct,
      ammonia: ammoniaPpm,
      sound: soundDb,
    };

    return analysis.reasons.map((reason) => {
      const spec = ENV_SPECS[reason.envParam];
      const measured = rawByParam[reason.envParam];
      const validPairs = hourlyEnvSeries
        .map((pt) => ({ v: spec.getValue(pt), label: pt.label }))
        .filter((item): item is { v: number; label: string } => item.v !== null && Number.isFinite(item.v));
      const series = validPairs.map((p) => p.v);
      const seriesLabels = validPairs.map((p) => p.label);
      if (series.length === 0 && measured !== null) {
        series.push(measured);
        seriesLabels.push('');
      }

      const isAbove = measured !== null && measured > spec.maxLimit;
      const isBelow = measured !== null && spec.minLimit > 0 && measured < spec.minLimit;
      const isOutside = isAbove || isBelow;

      // Does the reading match the expected direction?
      const matches = isOutside;
      let deltaText = 'Within its configured range';
      if (measured !== null && isAbove) {
        const diff = (measured - spec.maxLimit).toFixed(spec.decimals === 5 ? 4 : 1);
        deltaText = `${diff} ${spec.unit} above the upper limit`;
      } else if (measured !== null && isBelow) {
        const diff = (spec.minLimit - measured).toFixed(1);
        deltaText = `${diff} ${spec.unit} below the lower limit`;
      }

      const friendlyBehavior =
        reason.behaviorLabel.toLowerCase() === 'locomotor activity'
          ? 'inactive time'
          : reason.behaviorLabel.toLowerCase();

      const dirSentence =
        reason.r >= 0
          ? `Higher ${reason.envLabel.toLowerCase()} goes with more ${friendlyBehavior} (r ${formatCorrelationR(reason.r)}).`
          : `Higher ${reason.envLabel.toLowerCase()} goes with less ${friendlyBehavior} (r ${formatCorrelationR(reason.r)}).`;

      const footerNote = matches
        ? `${reason.envLabel} was outside its normal range during this period, matching the expected direction for this indicator.`
        : `${reason.envLabel} stayed within its configured range during this period, so this reading does not independently support the link.`;

      return {
        reason,
        spec,
        measured,
        series,
        seriesLabels,
        matches,
        deltaText,
        dirSentence,
        footerNote,
      };
    });
  }, [analysis.reasons, tempC, humidityPct, ammoniaPpm, soundDb, hourlyEnvSeries]);

  const matchedCount = modalConditionCards.filter((c) => c.matches).length;

  if (parentLoading || loading) {
    return (
      <div className="rounded-2xl border border-slate-200/90 bg-white p-5 sm:p-6 shadow-sm">
        <div className="flex items-center gap-2 text-xs font-medium text-slate-500">
          <RefreshCw className="h-4 w-4 animate-spin text-orange-500" />
          <span>Evaluating potential stress-related behavior…</span>
        </div>
      </div>
    );
  }
  if (!datesKey) return null;

  const isStress = hasSufficientData && analysis.hasPotentialStress;

  return (
    <>
      <div
        className={`rounded-2xl border p-5 sm:p-6 shadow-sm space-y-4 ${
          !hasSufficientData
            ? 'border-slate-200/90 bg-white'
            : isStress
              ? 'border-amber-200/90 bg-amber-50/40'
              : 'border-emerald-200/80 bg-emerald-50/40'
        }`}
      >
        {/* Unified Single Status Banner */}
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-3.5">
            <span
              className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl ${
                !hasSufficientData
                  ? 'bg-slate-100 text-slate-600'
                  : isStress
                    ? 'bg-amber-100 text-amber-700'
                    : 'bg-emerald-100 text-emerald-700'
              }`}
            >
              {!hasSufficientData ? (
                <Info className="h-5 w-5" />
              ) : isStress ? (
                <AlertTriangle className="h-5 w-5" />
              ) : (
                <CheckCircle2 className="h-5 w-5" />
              )}
            </span>
            <div>
              <h3
                className={`text-base sm:text-lg font-bold tracking-tight ${
                  !hasSufficientData
                    ? 'text-slate-800'
                    : isStress
                      ? 'text-amber-900'
                      : 'text-emerald-800'
                }`}
              >
                {!hasSufficientData
                  ? 'Insufficient Data'
                  : isStress
                    ? 'Might Be Potential Stress-Related Behavior'
                    : 'No Potential Stress-Related Behavior'}
              </h3>
              <p className="mt-0.5 text-xs text-slate-600">
                {selectedBirdName}
                {activeRangeDescription ? ` · ${activeRangeDescription}` : ''}
              </p>
            </div>
          </div>

          {isStress && (
            <button
              type="button"
              onClick={() => setModalOpen(true)}
              className="inline-flex shrink-0 items-center gap-1.5 self-start sm:self-auto rounded-xl border border-amber-300 bg-white px-3.5 py-2 text-xs font-semibold text-amber-900 shadow-2xs transition hover:bg-amber-100/70"
            >
              <BarChart3 className="h-3.5 w-3.5 text-amber-700" />
              <span>View Stress Analysis</span>
            </button>
          )}
        </div>

        {/* Correlated Environmental Reasons List */}
        {isStress && analysis.reasons.length > 0 && (
          <div className="space-y-2">
            <p className="text-[11px] font-bold uppercase tracking-wider text-amber-800/80">
              Possible Reasons
            </p>
            <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
              {analysis.reasons.map((item, idx) => (
                <div
                  key={`${item.envParam}-${item.behaviorLabel}-${idx}`}
                  title={`Statistical correlation: r = ${formatCorrelationR(item.r)}, p = ${item.p.toFixed(3)}`}
                  className="rounded-xl border border-amber-200/80 bg-white p-4 shadow-2xs space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-2 text-xs font-bold text-slate-900">
                      {renderEnvIcon(item.envParam)}
                      <span>{item.envLabel}</span>
                      <span className="rounded-md bg-slate-100 px-2 py-0.5 font-mono text-xs font-bold text-slate-800">
                        {item.measuredText}
                      </span>
                    </span>
                    <span
                      className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                        item.conditionTone === 'warning'
                          ? 'bg-amber-100 text-amber-900'
                          : 'bg-emerald-50 text-emerald-700 border border-emerald-200/70'
                      }`}
                    >
                      {item.conditionBadge}
                    </span>
                  </div>
                  <p className="text-xs leading-relaxed text-slate-700">{item.explanation}</p>
                  <p className="rounded-lg bg-slate-50 px-2.5 py-1.5 text-[11px] font-medium text-slate-600">
                    <span className="font-bold text-slate-700">Tip:</span> {item.actionTip}
                  </p>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* ── STRESS ANALYSIS DETAIL MODAL (BLURRY BACKDROP) ─────────────────── */}
      {modalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Stress Analysis Details"
          onClick={() => setModalOpen(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-md p-3 sm:p-6"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex w-full max-w-2xl max-h-[90vh] flex-col overflow-hidden rounded-3xl border border-slate-200/90 bg-white shadow-2xl"
          >
            {/* Sticky Modal Header */}
            <div className="flex items-center justify-between gap-3 border-b border-slate-100 bg-white px-5 py-4 sm:px-6">
              <div className="flex items-center gap-3 min-w-0">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-amber-100 text-amber-700">
                  <BarChart3 className="h-4.5 w-4.5" />
                </span>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span
                      className="h-2.5 w-2.5 rounded-full shrink-0"
                      style={{ backgroundColor: selectedBirdColorHex }}
                    />
                    <h3 className="truncate text-sm sm:text-base font-bold text-slate-900">
                      {selectedBirdName}: {primaryIndicator?.title || 'Stress Analysis'}
                    </h3>
                  </div>
                  <p className="mt-0.5 text-xs text-slate-500">
                    Stress &amp; environmental correlation · {activeRangeDescription || 'Selected period'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                aria-label="Close stress analysis modal"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-500 transition hover:bg-slate-100 hover:text-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Scrollable Body */}
            <div className="flex-1 overflow-y-auto bg-slate-50/75 p-4 sm:p-6 space-y-4">
              {/* 1. Primary Bird Indicator & Baseline Range Card */}
              {primaryIndicator && (() => {
                const bandStartPct = clampPct((primaryIndicator.bandLow / primaryIndicator.scaleMax) * 100);
                const bandEndPct = clampPct((primaryIndicator.bandHigh / primaryIndicator.scaleMax) * 100);
                const measuredPctPos = clampPct((primaryIndicator.measuredPct / primaryIndicator.scaleMax) * 100);
                return (
                  <div className="rounded-2xl border border-slate-200/80 bg-white p-4 sm:p-5 shadow-2xs">
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-12 sm:items-center">
                      <div className="sm:col-span-5">
                        <p className="text-xs font-medium text-slate-500">
                          {primaryIndicator.metricLabel}
                        </p>
                        <p className="mt-1 text-3xl font-extrabold tracking-tight text-slate-900 tabular-nums">
                          {primaryIndicator.measuredPct.toFixed(1)}{' '}
                          <span className="text-base font-semibold text-slate-400">%</span>
                        </p>
                        <span className="mt-2 inline-flex items-center rounded-full bg-amber-100/90 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800">
                          Above baseline limit
                        </span>
                      </div>

                      <div className="sm:col-span-7 space-y-2.5">
                        <div className="relative h-2.5 w-full rounded-full bg-slate-100">
                          <div
                            className="absolute top-0 h-2.5 rounded-full bg-teal-300/95"
                            style={{
                              left: `${bandStartPct}%`,
                              width: `${Math.max(8, bandEndPct - bandStartPct)}%`,
                            }}
                          />
                          <div
                            className="absolute -top-1.5 h-5 w-1.5 -translate-x-1/2 rounded-full bg-orange-600 shadow-xs ring-2 ring-white"
                            style={{ left: `${measuredPctPos}%` }}
                          />
                        </div>
                        {/* Aligned ticks directly under the green band */}
                        <div className="relative h-4 text-[10px] font-mono text-slate-500">
                          <span
                            className="absolute -translate-x-1/2"
                            style={{ left: `${Math.max(4, bandStartPct)}%` }}
                          >
                            {primaryIndicator.bandLow}%
                          </span>
                          <span
                            className="absolute -translate-x-1/2 font-semibold text-teal-700"
                            style={{ left: `${Math.min(92, bandEndPct)}%` }}
                          >
                            {primaryIndicator.bandHigh}%
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-500">
                          Green band: this bird&apos;s Table 4.3 baseline range ({primaryIndicator.rangeText}).
                        </p>
                      </div>
                    </div>
                  </div>
                );
              })()}

              {/* 2. What the analysis found */}
              <div className="rounded-2xl border border-slate-200/80 bg-white p-4 sm:p-5 shadow-2xs space-y-1.5">
                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-700">
                  What the analysis found
                </h4>
                <p className="text-xs leading-relaxed text-slate-600">
                  {primaryIndicator
                    ? `${primaryIndicator.title.charAt(0).toUpperCase() + primaryIndicator.title.slice(1)} was evaluated against `
                    : 'Flagged behavior was evaluated against '}
                  {analysis.reasons
                    .map(
                      (r) =>
                        `${r.envLabel.toLowerCase()} (r ${formatCorrelationR(r.r)}, ${correlationStrengthWord(r.r)})`,
                    )
                    .join(' and ')}
                  . Flagged under Table 4.3 ({threshold.shortId}) with 2+ consecutive morning and 2+ consecutive afternoon hours.
                </p>
              </div>

              {/* 3. Per-Condition Environmental Cards */}
              {modalConditionCards.map((card, idx) => {
                const { reason, spec, measured, series, seriesLabels, matches, deltaText, dirSentence, footerNote } = card;
                const bandStartPct = clampPct(((spec.minLimit - spec.scaleMin) / (spec.scaleMax - spec.scaleMin)) * 100);
                const bandEndPct = clampPct(((spec.maxLimit - spec.scaleMin) / (spec.scaleMax - spec.scaleMin)) * 100);
                const markerPct =
                  measured !== null
                    ? clampPct(((measured - spec.scaleMin) / (spec.scaleMax - spec.scaleMin)) * 100)
                    : 50;

                return (
                  <div
                    key={`${reason.envParam}-${idx}`}
                    className={`rounded-2xl border bg-white p-4 sm:p-5 shadow-2xs space-y-3.5 ${
                      matches
                        ? 'border-amber-200/90 border-l-4 border-l-amber-400'
                        : 'border-slate-200/80'
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <div className="inline-flex items-center gap-1.5 text-sm font-bold text-slate-900">
                          {renderEnvIcon(reason.envParam)}
                          <span>{reason.envLabel}</span>
                        </div>
                        <p className="mt-0.5 text-[11px] text-slate-500">{dirSentence}</p>
                      </div>

                      {matches ? (
                        <span className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800">
                          <CheckCircle2 className="h-3 w-3 text-amber-600" />
                          Matches the analysis
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-[11px] font-semibold text-slate-500">
                          <XCircle className="h-3 w-3 text-slate-400" />
                          Does not match
                        </span>
                      )}
                    </div>

                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-12 sm:items-center">
                      <div className="sm:col-span-6 space-y-2.5">
                        <div>
                          <p className="text-2xl font-extrabold tracking-tight text-slate-900 tabular-nums">
                            {measured !== null ? measured.toFixed(spec.decimals) : '—'}{' '}
                            <span className="text-sm font-semibold text-slate-400">{spec.unit}</span>
                          </p>
                          <p
                            className={`mt-0.5 text-xs font-semibold ${
                              matches ? 'text-orange-600' : 'text-emerald-600'
                            }`}
                          >
                            {deltaText}
                          </p>
                        </div>

                        <div className="space-y-1.5 pt-0.5">
                          <div className="relative h-2 w-full rounded-full bg-slate-100">
                            <div
                              className="absolute top-0 h-2 rounded-full bg-teal-300/95"
                              style={{
                                left: `${bandStartPct}%`,
                                width: `${Math.max(8, bandEndPct - bandStartPct)}%`,
                              }}
                            />
                            {measured !== null && (
                              <div
                                className={`absolute -top-1.5 h-5 w-1.5 -translate-x-1/2 rounded-full shadow-xs ring-2 ring-white ${
                                  matches ? 'bg-orange-600' : 'bg-teal-600'
                                }`}
                                style={{ left: `${markerPct}%` }}
                              />
                            )}
                          </div>
                          {/* Aligned ticks directly under the green comfort band */}
                          <div className="relative h-4 text-[10px] font-mono text-slate-400">
                            <span
                              className="absolute -translate-x-1/2"
                              style={{ left: `${Math.max(6, bandStartPct)}%` }}
                            >
                              {spec.minLimit.toFixed(spec.decimals === 5 ? 0 : 1)}
                            </span>
                            <span
                              className="absolute -translate-x-1/2"
                              style={{ left: `${Math.min(94, bandEndPct)}%` }}
                            >
                              {spec.maxLimit.toFixed(spec.decimals === 5 ? 0 : 1)}
                            </span>
                          </div>
                        </div>
                      </div>

                      <div className="sm:col-span-6">
                        <MiniEnvSparkline
                          values={series}
                          labels={seriesLabels}
                          minLimit={spec.minLimit}
                          maxLimit={spec.maxLimit}
                          scaleMin={spec.scaleMin}
                          scaleMax={spec.scaleMax}
                          isOutside={matches}
                        />
                      </div>
                    </div>

                    <div className="rounded-xl bg-slate-50 px-3.5 py-2.5 text-xs text-slate-600">
                      {footerNote}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Sticky Modal Footer */}
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between border-t border-slate-100 bg-white px-5 py-3.5 sm:px-6">
              <div className="flex items-start gap-2 text-[11px] text-slate-500">
                <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" />
                <p className="leading-snug">
                  <span className="font-bold text-slate-700">
                    {matchedCount} of {modalConditionCards.length}
                  </span>{' '}
                  related conditions were outside their configured range. Correlation indicates co-movement, not proof of cause.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="shrink-0 self-end sm:self-auto rounded-xl border border-slate-200 bg-slate-50 px-4 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-100"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
