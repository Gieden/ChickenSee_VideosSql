/**
 * Section 4.3.3 — Table 4.3: Individual Behavioral Thresholds per Chicken
 *
 * - Feeding & Drinking: 5th percentile (P5) lower threshold.
 *   Flagged as a potential abnormal indicator when measured value is AT OR BELOW (<=) P5.
 * - Social Isolation & Inactivity (Reduced movement): 95th percentile (P95) upper threshold.
 *   Flagged as a potential abnormal indicator when measured value is ABOVE (>) P95.
 */

export interface BirdBehavioralThreshold {
  shortId: 'H1' | 'H2' | 'H3' | 'H4' | 'H5' | 'R1' | 'ALL';
  birdId: string;
  feedingAtOrBelowPct: number; // P5 lower threshold (%)
  drinkingAtOrBelowPct: number; // P5 lower threshold (%)
  isolationAbovePct: number; // P95 upper threshold (%)
  inactivityAbovePct: number; // P95 upper threshold (%)
}

export const BIRD_BEHAVIORAL_THRESHOLDS: Record<string, BirdBehavioralThreshold> = {
  hen1_yellow: {
    shortId: 'H1',
    birdId: 'hen1_yellow',
    feedingAtOrBelowPct: 0.016,
    drinkingAtOrBelowPct: 0.020,
    isolationAbovePct: 34.079,
    inactivityAbovePct: 39.022,
  },
  hen2_blue: {
    shortId: 'H2',
    birdId: 'hen2_blue',
    feedingAtOrBelowPct: 0.050,
    drinkingAtOrBelowPct: 0.017,
    isolationAbovePct: 11.396,
    inactivityAbovePct: 44.980,
  },
  hen3_red: {
    shortId: 'H3',
    birdId: 'hen3_red',
    feedingAtOrBelowPct: 0.127,
    drinkingAtOrBelowPct: 0.018,
    isolationAbovePct: 16.389,
    inactivityAbovePct: 14.482,
  },
  hen4_white: {
    shortId: 'H4',
    birdId: 'hen4_white',
    feedingAtOrBelowPct: 0.056,
    drinkingAtOrBelowPct: 0.012,
    isolationAbovePct: 13.886,
    inactivityAbovePct: 26.968,
  },
  hen5_yellowgreen: {
    shortId: 'H5',
    birdId: 'hen5_yellowgreen',
    feedingAtOrBelowPct: 0.441,
    drinkingAtOrBelowPct: 0.017,
    isolationAbovePct: 27.905,
    inactivityAbovePct: 39.485,
  },
  rooster: {
    shortId: 'R1',
    birdId: 'rooster',
    feedingAtOrBelowPct: 0.147,
    drinkingAtOrBelowPct: 0.015,
    isolationAbovePct: 25.599,
    inactivityAbovePct: 27.056,
  },
};

const FLOCK_AVERAGE_THRESHOLD: BirdBehavioralThreshold = {
  shortId: 'ALL',
  birdId: 'all_chicken',
  feedingAtOrBelowPct: Number(
    (
      Object.values(BIRD_BEHAVIORAL_THRESHOLDS).reduce((s, t) => s + t.feedingAtOrBelowPct, 0) / 6
    ).toFixed(3),
  ),
  drinkingAtOrBelowPct: Number(
    (
      Object.values(BIRD_BEHAVIORAL_THRESHOLDS).reduce((s, t) => s + t.drinkingAtOrBelowPct, 0) / 6
    ).toFixed(3),
  ),
  isolationAbovePct: Number(
    (
      Object.values(BIRD_BEHAVIORAL_THRESHOLDS).reduce((s, t) => s + t.isolationAbovePct, 0) / 6
    ).toFixed(3),
  ),
  inactivityAbovePct: Number(
    (
      Object.values(BIRD_BEHAVIORAL_THRESHOLDS).reduce((s, t) => s + t.inactivityAbovePct, 0) / 6
    ).toFixed(3),
  ),
};

export function getBirdBehavioralThreshold(birdId: string): BirdBehavioralThreshold {
  const key = String(birdId || '').trim().toLowerCase();
  if (BIRD_BEHAVIORAL_THRESHOLDS[key]) return BIRD_BEHAVIORAL_THRESHOLDS[key];
  if (key === 'h1' || key === 'ch01') return BIRD_BEHAVIORAL_THRESHOLDS.hen1_yellow;
  if (key === 'h2' || key === 'ch02') return BIRD_BEHAVIORAL_THRESHOLDS.hen2_blue;
  if (key === 'h3' || key === 'ch03') return BIRD_BEHAVIORAL_THRESHOLDS.hen3_red;
  if (key === 'h4' || key === 'ch04') return BIRD_BEHAVIORAL_THRESHOLDS.hen4_white;
  if (key === 'h5' || key === 'ch05') return BIRD_BEHAVIORAL_THRESHOLDS.hen5_yellowgreen;
  if (key === 'r1' || key === 'ch06') return BIRD_BEHAVIORAL_THRESHOLDS.rooster;
  return FLOCK_AVERAGE_THRESHOLD;
}

export interface BehaviorThresholdEvaluation {
  threshold: BirdBehavioralThreshold;
  feedingBelowNormal: boolean;
  drinkingBelowNormal: boolean;
  isolationAboveNormal: boolean;
  reducedMovementAboveNormal: boolean;
  hasAnyFlag: boolean;
}

export function evaluateBirdBehaviors(
  birdId: string,
  metrics: {
    feedingPct: number;
    drinkingPct: number;
    isolationPct: number;
    reducedMovementPct: number;
  },
): BehaviorThresholdEvaluation {
  const threshold = getBirdBehavioralThreshold(birdId);
  const feedingBelowNormal = metrics.feedingPct <= threshold.feedingAtOrBelowPct;
  const drinkingBelowNormal = metrics.drinkingPct <= threshold.drinkingAtOrBelowPct;
  const isolationAboveNormal = metrics.isolationPct > threshold.isolationAbovePct;
  const reducedMovementAboveNormal = metrics.reducedMovementPct > threshold.inactivityAbovePct;
  return {
    threshold,
    feedingBelowNormal,
    drinkingBelowNormal,
    isolationAboveNormal,
    reducedMovementAboveNormal,
    hasAnyFlag:
      feedingBelowNormal ||
      drinkingBelowNormal ||
      isolationAboveNormal ||
      reducedMovementAboveNormal,
  };
}

/**
 * Day-level persistence rule for flagging a chicken as abnormal:
 * Requires BOTH:
 * - At least 2 consecutive flagged hourly videos (2 hrs) in Morning (7 AM–12 PM, hours 7–11), AND
 * - At least 2 consecutive flagged hourly videos (2 hrs) in Afternoon (12 PM–5 PM, hours 12–17).
 */
export function hasConsecutiveMorningAndAfternoon(flaggedHours: Set<number>): boolean {
  let hasMorningPair = false;
  for (let h = 7; h <= 10; h++) {
    if (flaggedHours.has(h) && flaggedHours.has(h + 1)) {
      hasMorningPair = true;
      break;
    }
  }
  if (!hasMorningPair) return false;

  for (let h = 12; h <= 16; h++) {
    if (flaggedHours.has(h) && flaggedHours.has(h + 1)) {
      return true;
    }
  }
  return false;
}

