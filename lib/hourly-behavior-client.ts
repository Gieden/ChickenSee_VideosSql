import type {
  DailyBehaviorLogRow,
  HourlyBehaviorLogRow,
} from '@/app/api/behavior-results/hourly/route';

export interface HourlyBehaviorResponse {
  hours: HourlyBehaviorLogRow[];
  days: DailyBehaviorLogRow[];
}

const CLIENT_CACHE_TTL_MS = 2 * 60 * 1000; // 2 minutes client-side cache

const responseCache = new Map<string, { ts: number; data: HourlyBehaviorResponse }>();
const dayRowCache = new Map<string, { ts: number; row: DailyBehaviorLogRow }>();
const inFlightRequests = new Map<string, Promise<HourlyBehaviorResponse>>();

export function clearHourlyBehaviorClientCache(): void {
  responseCache.clear();
  dayRowCache.clear();
  inFlightRequests.clear();
}

/**
 * Deduplicated, cached fetcher shared by AllBirdsOverviewCard and HourlyBehaviorLogsCard.
 * - Reuses cached responses across Overview <-> Detailed tab switches (0 extra Vercel/Supabase calls).
 * - If `needHours === false` (AllBirdsOverviewCard / multi-day daily table), slices already-cached
 *   per-day rows locally with 0 network calls whenever all requested dates are cached!
 */
export async function fetchHourlyBehaviorData(
  dates: string[],
  options: { needHours?: boolean; forceRefresh?: boolean } = {},
): Promise<HourlyBehaviorResponse> {
  const { needHours = true, forceRefresh = false } = options;
  const sortedDates = Array.from(new Set(dates.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))).sort();
  if (sortedDates.length === 0) {
    return { hours: [], days: [] };
  }

  const datesKey = sortedDates.join(',');
  const now = Date.now();

  if (!forceRefresh) {
    const exactHit = responseCache.get(datesKey);
    if (exactHit && now - exactHit.ts < CLIENT_CACHE_TTL_MS) {
      return exactHit.data;
    }

    // Fast path for daily-only views (All Birds overview or multi-day Daily average logs):
    // reuse per-day rows already fetched when viewing "All Recorded Dates"!
    if (!needHours) {
      const cachedDays: DailyBehaviorLogRow[] = [];
      let allHit = true;
      for (const d of sortedDates) {
        const hit = dayRowCache.get(d);
        if (hit && now - hit.ts < CLIENT_CACHE_TTL_MS) {
          cachedDays.push(hit.row);
        } else {
          allHit = false;
          break;
        }
      }
      if (allHit && cachedDays.length === sortedDates.length) {
        return { hours: [], days: cachedDays };
      }
    }
  }

  const existingPromise = !forceRefresh ? inFlightRequests.get(datesKey) : undefined;
  if (existingPromise) {
    return existingPromise;
  }

  const promise = (async (): Promise<HourlyBehaviorResponse> => {
    const query = forceRefresh
      ? `dates=${encodeURIComponent(datesKey)}&refresh=true`
      : `dates=${encodeURIComponent(datesKey)}`;
    const res = await fetch(`/api/behavior-results/hourly?${query}`, {
      cache: forceRefresh ? 'no-store' : 'default',
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const json = await res.json();
    const data: HourlyBehaviorResponse = {
      hours: Array.isArray(json?.hours) ? json.hours : [],
      days: Array.isArray(json?.days) ? json.days : [],
    };
    const stamp = Date.now();
    responseCache.set(datesKey, { ts: stamp, data });
    for (const dayRow of data.days) {
      if (dayRow?.date) {
        dayRowCache.set(dayRow.date, { ts: stamp, row: dayRow });
      }
    }
    return data;
  })().finally(() => {
    inFlightRequests.delete(datesKey);
  });

  inFlightRequests.set(datesKey, promise);
  return promise;
}
