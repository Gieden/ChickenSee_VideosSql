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
  minLimit,
  maxLimit,
  scaleMin,
  scaleMax,
  isOutside,
}: {
  values: number[];
  minLimit: number;
  maxLimit: number;
  scaleMin: number;
  scaleMax: number;
  isOutside: boolean;
}) {
  const W = 230;
  const H = 64;
  const PAD_X = 8;
  const PAD_Y = 8;
  const innerW = W - PAD_X * 2;
  const innerH = H - PAD_Y * 2;

  const dataMin = values.length ? Math.min(...values, minLimit) : scaleMin;
  const dataMax = values.length ? Math.max(...values, maxLimit) : scaleMax;
  const yMin = Math.min(scaleMin, dataMin - (dataMax - dataMin) * 0.12);
  const yMax = Math.max(scaleMax, dataMax + (dataMax - dataMin) * 0.12);
  const span = Math.max(0.0001, yMax - yMin);

  const toY = (v: number) => PAD_Y + innerH - ((v - yMin) / span) * innerH;
  const minLineY = toY(minLimit);
  const maxLineY = toY(maxLimit);

  const pts = values.map((v, idx) => {
    const x =
      values.length <= 1
        ? PAD_X + innerW / 2
        : PAD_X + (idx / (values.length - 1)) * innerW;
    return { x, y: toY(v), v };
  });

  // Highlight peak index (highest value for upper breach, or middle index)
  let peakIdx = 0;
  if (pts.length > 0) {
    for (let i = 1; i < pts.length; i++) {
      if (pts[i].v > pts[peakIdx].v) peakIdx = i;
    }
  }
  const peakPt = pts[peakIdx];
  const polylinePoints = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');

  return (
    <div className="space-y-1">
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-16 overflow-visible">
        {/* Highlighted window band around peak */}
        {peakPt && (
          <rect
            x={Math.max(PAD_X, peakPt.x - 14)}
            y={PAD_Y - 2}
            width={28}
            height={innerH + 4}
            rx={4}
            fill={isOutside ? '#ffedd5' : '#e0f2fe'}
            opacity={0.7}
          />
        )}
        {/* Upper & lower configured limit dashed lines */}
        <line
          x1={PAD_X}
          y1={maxLineY}
          x2={W - PAD_X}
          y2={maxLineY}
          stroke="#5eead4"
          strokeWidth="1.2"
          strokeDasharray="3 3"
        />
        {minLimit > 0 && (
          <line
            x1={PAD_X}
            y1={minLineY}
            x2={W - PAD_X}
            y2={minLineY}
            stroke="#5eead4"
            strokeWidth="1.2"
            strokeDasharray="3 3"
          />
        )}
        {/* Trend line */}
        {pts.length >= 2 && (
          <polyline
            fill="none"
            stroke="#334155"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            points={polylinePoints}
          />
        )}
        {/* Peak dot */}
        {peakPt && (
          <circle
            cx={peakPt.x}
            cy={peakPt.y}
            r="3.2"
            fill={isOutside ? '#ea580c' : '#0d9488'}
            stroke="#ffffff"
            strokeWidth="1.2"
          />
        )}
      </svg>
      <p className="text-[10px] leading-snug text-slate-400">
        Readings across the period. Shaded: peak window. Dashed: configured limits.
      </p>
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
      const series = hourlyEnvSeries
        .map((pt) => spec.getValue(pt))
        .filter((v): v is number => v !== null && Number.isFinite(v));
      if (series.length === 0 && measured !== null) {
        series.push(measured);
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

      const dirSentence =
        reason.r >= 0
          ? `Higher ${reason.envLabel.toLowerCase()} goes with more ${reason.behaviorLabel.toLowerCase()} (r ${formatCorrelationR(reason.r)}).`
          : `Higher ${reason.envLabel.toLowerCase()} goes with less ${reason.behaviorLabel.toLowerCase()} (r ${formatCorrelationR(reason.r)}).`;

      const footerNote = matches
        ? `${reason.envLabel} was outside its normal range during this period, matching the expected direction for this indicator.`
        : `${reason.envLabel} stayed within its configured range during this period, so this reading does not independently support the link.`;

      return {
        reason,
        spec,
        measured,
        series,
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
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 backdrop-blur-sm p-3 sm:p-6"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl border border-slate-200/90 bg-slate-50/95 p-4 sm:p-6 shadow-2xl space-y-4"
          >
            {/* Close Button */}
            <button
              type="button"
              onClick={() => setModalOpen(false)}
              aria-label="Close stress analysis modal"
              className="absolute right-4 top-4 rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-200/70 hover:text-slate-700"
            >
              <X className="h-4 w-4" />
            </button>

            {/* 1. Primary Bird Indicator & Baseline Range Card */}
            <div className="rounded-2xl border border-slate-200/90 bg-white p-4 sm:p-5 shadow-2xs space-y-4">
              <div className="pr-8">
                <div className="flex items-center gap-2">
                  <span
                    className="h-2.5 w-2.5 rounded-full shrink-0"
                    style={{ backgroundColor: selectedBirdColorHex }}
                  />
                  <h3 className="text-sm sm:text-base font-bold text-slate-900">
                    {selectedBirdName}: {primaryIndicator?.title || 'potential stress indicator'}
                  </h3>
                </div>
                <p className="mt-0.5 pl-4.5 text-xs text-slate-500">
                  {activeRangeDescription || 'Selected period'}
                </p>
              </div>

              {primaryIndicator && (
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-12 sm:items-center">
                  <div className="sm:col-span-5">
                    <p className="text-xs font-medium text-slate-500">
                      {primaryIndicator.metricLabel}
                    </p>
                    <p className="mt-1 text-3xl font-extrabold text-slate-900 tabular-nums">
                      {primaryIndicator.measuredPct.toFixed(1)}{' '}
                      <span className="text-base font-semibold text-slate-500">%</span>
                    </p>
                  </div>

                  <div className="sm:col-span-7 space-y-2">
                    <div className="relative h-2.5 w-full rounded-full bg-slate-100">
                      {/* Green baseline band */}
                      <div
                        className="absolute top-0 h-2.5 rounded-full bg-teal-300/90"
                        style={{
                          left: `${clampPct((primaryIndicator.bandLow / primaryIndicator.scaleMax) * 100)}%`,
                          width: `${Math.max(
                            8,
                            clampPct(
                              ((primaryIndicator.bandHigh - primaryIndicator.bandLow) /
                                primaryIndicator.scaleMax) *
                                100,
                            ),
                          )}%`,
                        }}
                      />
                      {/* Measured orange marker */}
                      <div
                        className="absolute -top-1.5 h-5 w-1.5 -translate-x-1/2 rounded-full bg-orange-600 shadow-xs"
                        style={{
                          left: `${clampPct((primaryIndicator.measuredPct / primaryIndicator.scaleMax) * 100)}%`,
                        }}
                      />
                    </div>
                    <div className="flex items-center justify-between text-[10px] font-mono text-slate-500">
                      <span>{primaryIndicator.bandLow}%</span>
                      <span>P95 / Limit: {primaryIndicator.bandHigh}%</span>
                    </div>
                    <p className="text-[11px] text-slate-500">
                      Green band: this bird&apos;s own Table 4.3 baseline range ({primaryIndicator.rangeText}).
                    </p>
                  </div>
                </div>
              )}
            </div>

            {/* 2. What the analysis found */}
            <div className="rounded-2xl border border-slate-200/90 bg-white p-4 sm:p-5 shadow-2xs space-y-1.5">
              <h4 className="text-xs font-bold text-slate-900">What the analysis found</h4>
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
                . Threshold basis: Table 4.3 ({threshold.shortId}) with 2+ consecutive morning and 2+ consecutive afternoon flagged hours.
              </p>
            </div>

            {/* 3. Per-Condition Environmental Cards */}
            {modalConditionCards.map((card, idx) => {
              const { reason, spec, measured, series, matches, deltaText, dirSentence, footerNote } = card;
              const bandStartPct = clampPct(((spec.minLimit - spec.scaleMin) / (spec.scaleMax - spec.scaleMin)) * 100);
              const bandEndPct = clampPct(((spec.maxLimit - spec.scaleMin) / (spec.scaleMax - spec.scaleMin)) * 100);
              const markerPct =
                measured !== null
                  ? clampPct(((measured - spec.scaleMin) / (spec.scaleMax - spec.scaleMin)) * 100)
                  : 50;

              return (
                <div
                  key={`${reason.envParam}-${idx}`}
                  className="rounded-2xl border border-slate-200/90 bg-white p-4 sm:p-5 shadow-2xs space-y-3.5"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <div className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-900">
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
                    <div className="sm:col-span-6 space-y-2">
                      <div>
                        <p className="text-2xl font-extrabold text-slate-900 tabular-nums">
                          {measured !== null ? measured.toFixed(spec.decimals) : '—'}{' '}
                          <span className="text-sm font-semibold text-slate-500">{spec.unit}</span>
                        </p>
                        <p
                          className={`mt-0.5 text-xs font-semibold ${
                            matches ? 'text-orange-600' : 'text-emerald-600'
                          }`}
                        >
                          {deltaText}
                        </p>
                      </div>

                      <div className="space-y-1 pt-1">
                        <div className="relative h-2 w-full rounded-full bg-slate-100">
                          <div
                            className="absolute top-0 h-2 rounded-full bg-teal-300/90"
                            style={{
                              left: `${bandStartPct}%`,
                              width: `${Math.max(8, bandEndPct - bandStartPct)}%`,
                            }}
                          />
                          {measured !== null && (
                            <div
                              className={`absolute -top-1.5 h-5 w-1.5 -translate-x-1/2 rounded-full shadow-xs ${
                                matches ? 'bg-orange-600' : 'bg-teal-600'
                              }`}
                              style={{ left: `${markerPct}%` }}
                            />
                          )}
                        </div>
                        <div className="flex items-center justify-between text-[10px] font-mono text-slate-400">
                          <span>{spec.minLimit.toFixed(spec.decimals === 5 ? 0 : 1)}</span>
                          <span>{spec.maxLimit.toFixed(spec.decimals === 5 ? 0 : 1)}</span>
                        </div>
                      </div>
                    </div>

                    <div className="sm:col-span-6">
                      <MiniEnvSparkline
                        values={series}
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

            {/* 4. Bottom Interpretive Disclaimer */}
            <div className="flex items-start gap-2.5 rounded-2xl border border-slate-200/80 bg-white/90 px-4 py-3 text-xs text-slate-600">
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" />
              <p className="leading-relaxed">
                <span className="font-bold text-slate-800">
                  {matchedCount} of {modalConditionCards.length}
                </span>{' '}
                related conditions were outside their range in the direction the analysis expects. The analysis shows that these measures tend to move together; it does not prove what caused this deviation.
              </p>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
