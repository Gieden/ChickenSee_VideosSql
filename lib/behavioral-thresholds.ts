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

/**
 * Environmental–Behavior Correlation Matrix (r and p-values from thesis correlational analysis).
 * Basis for explaining why a chicken might be showing Potential Stress-Related Behavior.
 */
export type CorrelationEnvParam = 'temperature' | 'humidity' | 'ammonia' | 'sound';
export type CorrelationBehaviorKey = 'locomotor' | 'feeding' | 'drinking' | 'spatial_separation';

export interface EnvBehaviorCorrelationCell {
  envParam: CorrelationEnvParam;
  envLabel: string;
  behavior: CorrelationBehaviorKey;
  behaviorLabel: string;
  r: number;
  p: number;
}

export const ENVIRONMENTAL_BEHAVIOR_CORRELATIONS: Record<
  CorrelationEnvParam,
  Record<CorrelationBehaviorKey, { r: number; p: number }>
> = {
  temperature: {
    locomotor: { r: 0.295, p: 0.314 },
    feeding: { r: -0.209, p: 0.452 },
    drinking: { r: -0.516, p: 0.078 },
    spatial_separation: { r: -0.302, p: 0.310 },
  },
  humidity: {
    locomotor: { r: -0.255, p: 0.380 },
    feeding: { r: 0.236, p: 0.392 },
    drinking: { r: 0.546, p: 0.060 },
    spatial_separation: { r: 0.298, p: 0.312 },
  },
  ammonia: {
    locomotor: { r: -0.239, p: 0.431 },
    feeding: { r: -0.258, p: 0.369 },
    drinking: { r: 0.239, p: 0.431 },
    spatial_separation: { r: -0.327, p: 0.291 },
  },
  sound: {
    locomotor: { r: 0.109, p: 0.707 },
    feeding: { r: 0.295, p: 0.285 },
    drinking: { r: 0.255, p: 0.380 },
    spatial_separation: { r: 0.373, p: 0.207 },
  },
};

export interface PotentialStressReason {
  envParam: CorrelationEnvParam;
  envLabel: string;
  measuredText: string;
  conditionBadge: string;
  conditionTone: 'warning' | 'normal';
  actionTip: string;
  behaviorLabel: string;
  r: number;
  p: number;
  explanation: string;
}

function describeEnvCondition(
  param: CorrelationEnvParam,
  val: number,
): { badge: string; tone: 'warning' | 'normal'; tip: string } {
  switch (param) {
    case 'temperature':
      if (val > 26) {
        return {
          badge: 'Warm · Above 18–26 °C',
          tone: 'warning',
          tip: 'Improve coop ventilation and keep cool drinking water accessible.',
        };
      }
      if (val < 18) {
        return {
          badge: 'Cool · Below 18–26 °C',
          tone: 'warning',
          tip: 'Check for cold drafts and ensure adequate shelter warmth.',
        };
      }
      return {
        badge: 'Normal · 18–26 °C',
        tone: 'normal',
        tip: 'Temperature is within range; monitor bird closely for other discomfort.',
      };
    case 'humidity':
      if (val > 70) {
        return {
          badge: 'Humid · Above 50–70 %',
          tone: 'warning',
          tip: 'Increase airflow and check bedding dryness to ease heat discomfort.',
        };
      }
      if (val < 50) {
        return {
          badge: 'Dry · Below 50–70 %',
          tone: 'warning',
          tip: 'Monitor dust levels and ensure steady water availability.',
        };
      }
      return {
        badge: 'Normal · 50–70 %',
        tone: 'normal',
        tip: 'Keep steady airflow to prevent warm, damp air buildup.',
      };
    case 'ammonia':
      if (val > 10) {
        return {
          badge: 'Elevated · Above 10 ppm',
          tone: 'warning',
          tip: 'Refresh litter and increase coop exhaust ventilation.',
        };
      }
      return {
        badge: 'Normal · Under 10 ppm',
        tone: 'normal',
        tip: 'Air quality is low in ammonia; keep litter dry and clean.',
      };
    case 'sound':
      if (val > 80) {
        return {
          badge: 'Loud · Above 80 dB',
          tone: 'warning',
          tip: 'Check for sudden noises or disturbances around the pen.',
        };
      }
      return {
        badge: 'Normal · Under 80 dB',
        tone: 'normal',
        tip: 'Noise level is moderate; check for intermittent disturbances.',
      };
  }
}

export interface PotentialStressAnalysis {
  hasPotentialStress: boolean;
  reasons: PotentialStressReason[];
  summaryText: string;
}

export function formatCorrelationR(r: number): string {
  return `${r >= 0 ? '+' : ''}${r.toFixed(3)}`;
}

/**
 * Evaluates potential stress-related behavior by combining:
 * 1) Behavioral flags (from Table 4.3 P5/P95 + 2-consecutive AM/PM persistence)
 * 2) Recorded environmental pen conditions (Temperature, Humidity, Ammonia, Sound)
 *    linked via the empirical environmental–behavior correlation matrix.
 */
export function buildPotentialStressAnalysis(params: {
  birdName: string;
  hasSufficientData: boolean;
  feedingFlagged: boolean;
  drinkingFlagged: boolean;
  isolationFlagged: boolean;
  inactivityFlagged: boolean;
  tempC: number | null;
  humidityPct: number | null;
  ammoniaPpm: number | null;
  soundDb: number | null;
}): PotentialStressAnalysis {
  const {
    birdName,
    hasSufficientData,
    feedingFlagged,
    drinkingFlagged,
    isolationFlagged,
    inactivityFlagged,
    tempC,
    humidityPct,
    ammoniaPpm,
    soundDb,
  } = params;

  if (!hasSufficientData) {
    return {
      hasPotentialStress: false,
      reasons: [],
      summaryText: `Not enough hourly data to assess ${birdName}.`,
    };
  }

  const reasons: PotentialStressReason[] = [];

  // 1. Direct behavioral flags paired with their strongest correlated environmental factors
  if (drinkingFlagged) {
    if (tempC !== null) {
      const c = ENVIRONMENTAL_BEHAVIOR_CORRELATIONS.temperature.drinking;
      const cond = describeEnvCondition('temperature', tempC);
      reasons.push({
        envParam: 'temperature',
        envLabel: 'Temperature',
        measuredText: `${tempC.toFixed(1)} °C`,
        conditionBadge: cond.badge,
        conditionTone: cond.tone,
        actionTip: cond.tip,
        behaviorLabel: 'Drinking Activity',
        r: c.r,
        p: c.p,
        explanation: `${birdName} drank less than usual, which can be linked to pen temperature.`,
      });
    }
    if (humidityPct !== null) {
      const c = ENVIRONMENTAL_BEHAVIOR_CORRELATIONS.humidity.drinking;
      const cond = describeEnvCondition('humidity', humidityPct);
      reasons.push({
        envParam: 'humidity',
        envLabel: 'Humidity',
        measuredText: `${humidityPct.toFixed(1)} %`,
        conditionBadge: cond.badge,
        conditionTone: cond.tone,
        actionTip: cond.tip,
        behaviorLabel: 'Drinking Activity',
        r: c.r,
        p: c.p,
        explanation: `Changes in pen humidity can affect how frequently birds visit the drinker.`,
      });
    }
  }

  if (isolationFlagged) {
    if (soundDb !== null) {
      const c = ENVIRONMENTAL_BEHAVIOR_CORRELATIONS.sound.spatial_separation;
      const cond = describeEnvCondition('sound', soundDb);
      reasons.push({
        envParam: 'sound',
        envLabel: 'Sound',
        measuredText: `${soundDb.toFixed(1)} dB`,
        conditionBadge: cond.badge,
        conditionTone: cond.tone,
        actionTip: cond.tip,
        behaviorLabel: 'Spatial Separation',
        r: c.r,
        p: c.p,
        explanation: `${birdName} stayed apart from the flock more than usual, which can follow pen noise or disturbance.`,
      });
    }
    if (tempC !== null) {
      const c = ENVIRONMENTAL_BEHAVIOR_CORRELATIONS.temperature.spatial_separation;
      const cond = describeEnvCondition('temperature', tempC);
      reasons.push({
        envParam: 'temperature',
        envLabel: 'Temperature',
        measuredText: `${tempC.toFixed(1)} °C`,
        conditionBadge: cond.badge,
        conditionTone: cond.tone,
        actionTip: cond.tip,
        behaviorLabel: 'Spatial Separation',
        r: c.r,
        p: c.p,
        explanation: `Warm pen conditions can cause birds to spread out and stay away from the group to cool down.`,
      });
    }
  }

  if (inactivityFlagged) {
    if (tempC !== null) {
      const c = ENVIRONMENTAL_BEHAVIOR_CORRELATIONS.temperature.locomotor;
      const cond = describeEnvCondition('temperature', tempC);
      reasons.push({
        envParam: 'temperature',
        envLabel: 'Temperature',
        measuredText: `${tempC.toFixed(1)} °C`,
        conditionBadge: cond.badge,
        conditionTone: cond.tone,
        actionTip: cond.tip,
        behaviorLabel: 'Locomotor Activity',
        r: c.r,
        p: c.p,
        explanation: `${tempC > 26 ? 'Warm pen temperature' : 'Pen temperature'} may be causing ${birdName} to rest more and move less.`,
      });
    }
    if (humidityPct !== null) {
      const c = ENVIRONMENTAL_BEHAVIOR_CORRELATIONS.humidity.locomotor;
      const cond = describeEnvCondition('humidity', humidityPct);
      reasons.push({
        envParam: 'humidity',
        envLabel: 'Humidity',
        measuredText: `${humidityPct.toFixed(1)} %`,
        conditionBadge: cond.badge,
        conditionTone: cond.tone,
        actionTip: cond.tip,
        behaviorLabel: 'Locomotor Activity',
        r: c.r,
        p: c.p,
        explanation: `Pen humidity combined with warmth can add to discomfort and lower bird activity.`,
      });
    }
  }

  if (feedingFlagged) {
    if (ammoniaPpm !== null) {
      const c = ENVIRONMENTAL_BEHAVIOR_CORRELATIONS.ammonia.feeding;
      const cond = describeEnvCondition('ammonia', ammoniaPpm);
      reasons.push({
        envParam: 'ammonia',
        envLabel: 'Ammonia',
        measuredText: `${ammoniaPpm.toFixed(5)} ppm`,
        conditionBadge: cond.badge,
        conditionTone: cond.tone,
        actionTip: cond.tip,
        behaviorLabel: 'Feeding Activity',
        r: c.r,
        p: c.p,
        explanation: `${birdName} fed less than usual, which can be linked to pen air quality and ammonia levels.`,
      });
    }
    if (tempC !== null) {
      const c = ENVIRONMENTAL_BEHAVIOR_CORRELATIONS.temperature.feeding;
      const cond = describeEnvCondition('temperature', tempC);
      reasons.push({
        envParam: 'temperature',
        envLabel: 'Temperature',
        measuredText: `${tempC.toFixed(1)} °C`,
        conditionBadge: cond.badge,
        conditionTone: cond.tone,
        actionTip: cond.tip,
        behaviorLabel: 'Feeding Activity',
        r: c.r,
        p: c.p,
        explanation: `${tempC > 26 ? 'Warm pen temperatures' : 'Pen temperature'} often reduce appetite and time spent at the feeder.`,
      });
    }
  }

  // Only flag Potential Stress-Related Behavior when the chicken actually has a flagged behavior
  // (Table 4.3 P5/P95 + 2 consecutive Morning & 2 consecutive Afternoon hours).
  // Environmental readings alone never override an "All normal" behavioral assessment.
  const hasBehavioralFlag = feedingFlagged || drinkingFlagged || isolationFlagged || inactivityFlagged;

  if (!hasBehavioralFlag) {
    return {
      hasPotentialStress: false,
      reasons: [],
      summaryText: `${birdName} shows no signs of potential stress-related behavior.`,
    };
  }

  return {
    hasPotentialStress: true,
    reasons,
    summaryText: `${birdName} might be showing potential stress-related behavior.`,
  };
}


