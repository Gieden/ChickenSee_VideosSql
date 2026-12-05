'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Info, Thermometer, Droplets, Wind, Volume2 } from 'lucide-react';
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

  if (loading || !datesKey) return null;

  const isStress = hasSufficientData && analysis.hasPotentialStress;

  return (
    <div
      className={`rounded-2xl border p-5 sm:p-6 shadow-sm space-y-4 ${
        !hasSufficientData
          ? 'border-slate-200/90 bg-white'
          : isStress
            ? 'border-amber-200/90 bg-amber-50/40'
            : 'border-emerald-200/80 bg-white'
      }`}
    >
      {/* Header Row */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex items-start gap-2.5">
          <span
            className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl ${
              !hasSufficientData
                ? 'bg-slate-100 text-slate-500'
                : isStress
                  ? 'bg-amber-100 text-amber-700'
                  : 'bg-emerald-100 text-emerald-700'
            }`}
          >
            {!hasSufficientData ? (
              <Info className="h-4 w-4" />
            ) : isStress ? (
              <AlertTriangle className="h-4 w-4" />
            ) : (
              <CheckCircle2 className="h-4 w-4" />
            )}
          </span>
          <div>
            <h3 className="text-base font-bold text-slate-900 tracking-tight">
              Potential Stress-Related Behavior
            </h3>
            <p className="mt-0.5 text-xs text-slate-600">
              {analysis.summaryText}
              {activeRangeDescription ? ` (${activeRangeDescription})` : ''}
            </p>
          </div>
        </div>

        {!hasSufficientData ? (
          <span className="inline-flex self-start items-center rounded-full bg-slate-100 px-3 py-1 text-xs font-semibold text-slate-600 whitespace-nowrap">
            Insufficient data
          </span>
        ) : isStress ? (
          <span className="inline-flex self-start items-center rounded-full bg-amber-100/90 px-3 py-1 text-xs font-semibold text-amber-800 whitespace-nowrap">
            Check · Potential Stress-Related Behavior
          </span>
        ) : (
          <span className="inline-flex self-start items-center rounded-full bg-emerald-100/80 px-3 py-1 text-xs font-semibold text-emerald-700 whitespace-nowrap">
            Normal
          </span>
        )}
      </div>

      {/* Correlated Environmental Reasons List */}
      {isStress && analysis.reasons.length > 0 && (
        <div className="space-y-2.5">
          <p className="text-[11px] font-bold uppercase tracking-wider text-amber-800/80">
            Possible Environmental–Behavior Reasons ({analysis.reasons.length})
          </p>
          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
            {analysis.reasons.map((item, idx) => (
              <div
                key={`${item.envParam}-${item.behaviorLabel}-${idx}`}
                className="rounded-xl border border-amber-200/80 bg-white p-3.5 shadow-2xs space-y-1.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-900">
                    {renderEnvIcon(item.envParam)}
                    <span>{item.envLabel}</span>
                    <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-slate-700">
                      {item.measuredText}
                    </span>
                  </span>
                  <span className="rounded-full bg-amber-100/80 px-2 py-0.5 font-mono text-[10px] font-bold text-amber-800">
                    r = {formatCorrelationR(item.r)} (p = {item.p.toFixed(3)})
                  </span>
                </div>
                <p className="text-xs leading-relaxed text-slate-600">{item.explanation}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Footer Note */}
      <p className="text-[11px] text-slate-500">
        Basis: Environmental–behavior correlational analysis (Temperature, Humidity, Ammonia, Sound vs. Locomotor, Feeding, Drinking, Spatial Separation). Indicators show what might be stress-related behavior and are not a clinical diagnosis.
      </p>
    </div>
  );
}
