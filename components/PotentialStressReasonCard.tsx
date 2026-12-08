'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Info, RefreshCw, Thermometer, Droplets, Wind, Volume2 } from 'lucide-react';
import type { DailyBehaviorLogRow, HourlyBirdMetrics } from '@/app/api/behavior-results/hourly/route';
import { fetchHourlyBehaviorData } from '@/lib/hourly-behavior-client';
import {
  buildPotentialStressAnalysis,
  formatCorrelationR,
  type CorrelationEnvParam,
} from '@/lib/behavioral-thresholds';

interface PotentialStressReasonCardProps {
  selectedBirdId: string;
  selectedBirdName: string;
  activeDates: string[];
  activeRangeDescription?: string;
  tempC: number | null;
  humidityPct: number | null;
  ammoniaPpm: number | null;
  soundDb: number | null;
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
      return <Volume2 className="h-3.5 w-3.5 text-amber-600 shrink-0" />;
  }
}

export default function PotentialStressReasonCard({
  selectedBirdId,
  selectedBirdName,
  activeDates,
  activeRangeDescription,
  tempC,
  humidityPct,
  ammoniaPpm,
  soundDb,
  parentLoading = false,
  refreshVersion = 0,
}: PotentialStressReasonCardProps) {
  const [dayRows, setDayRows] = useState<DailyBehaviorLogRow[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const prevRefreshRef = useRef<number>(refreshVersion);

  const datesKey = useMemo(
    () => Array.from(new Set(activeDates.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))).sort().join(','),
    [activeDates],
  );

  useEffect(() => {
    if (!datesKey) {
      setDayRows([]);
      setLoading(false);
      return;
    }

    const forceRefresh = refreshVersion !== prevRefreshRef.current;
    prevRefreshRef.current = refreshVersion;

    let cancelled = false;
    setLoading(true);
    fetchHourlyBehaviorData(datesKey.split(','), { forceRefresh })
      .then((data) => {
        if (cancelled) return;
        setDayRows(Array.isArray(data.days) ? data.days : []);
      })
      .catch(() => {
        if (cancelled) return;
        setDayRows([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [datesKey, refreshVersion]);

  const { hasSufficientData, analysis } = useMemo(() => {
    const activeDayMetrics: HourlyBirdMetrics[] = [];
    let sufficient = false;
    for (const d of dayRows) {
      if (d.integrity !== 'intact') continue;
      if (d.hasSufficientData) sufficient = true;
      const m =
        d.birds[selectedBirdId] ||
        (selectedBirdId === 'all_chicken' ? d.birds['all_chicken'] : undefined);
      if (m) activeDayMetrics.push(m);
    }

    const feedingFlagged = sufficient && activeDayMetrics.some((m) => m.feedingBelowNormal);
    const drinkingFlagged = sufficient && activeDayMetrics.some((m) => m.drinkingBelowNormal);
    const isolationFlagged = sufficient && activeDayMetrics.some((m) => m.isolationAboveNormal);
    const inactivityFlagged = sufficient && activeDayMetrics.some((m) => m.reducedMovementAboveNormal);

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

    return { hasSufficientData: sufficient, analysis: res };
  }, [dayRows, selectedBirdId, selectedBirdName, tempC, humidityPct, ammoniaPpm, soundDb]);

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
  );
}
