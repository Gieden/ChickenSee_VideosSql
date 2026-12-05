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
  behaviorLabel: string;
  r: number;
  p: number;
  explanation: string;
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
      summaryText: `Insufficient hourly coverage to determine whether ${birdName} might be showing potential stress-related behavior.`,
    };
  }

  const reasons: PotentialStressReason[] = [];
  const tempHigh = tempC !== null && tempC >= 30.0;
  const humOutOfRange = humidityPct !== null && (humidityPct < 50.0 || humidityPct > 75.0);
  const nh3Elevated = ammoniaPpm !== null && ammoniaPpm >= 10.0;
  const soundHigh = soundDb !== null && soundDb >= 70.0;

  // 1. Direct behavioral flags paired with their strongest correlated environmental factors
  if (drinkingFlagged) {
    if (tempC !== null) {
      const c = ENVIRONMENTAL_BEHAVIOR_CORRELATIONS.temperature.drinking;
      reasons.push({
        envParam: 'temperature',
        envLabel: 'Temperature',
        measuredText: `${tempC.toFixed(1)} °C`,
        behaviorLabel: 'Drinking Activity',
        r: c.r,
        p: c.p,
        explanation: `${birdName} might be experiencing reduced drinking associated with pen temperature (${tempC.toFixed(1)} °C, r = ${formatCorrelationR(c.r)}, p = ${c.p.toFixed(3)}).`,
      });
    }
    if (humidityPct !== null) {
      const c = ENVIRONMENTAL_BEHAVIOR_CORRELATIONS.humidity.drinking;
      reasons.push({
        envParam: 'humidity',
        envLabel: 'Humidity',
        measuredText: `${humidityPct.toFixed(1)} %`,
        behaviorLabel: 'Drinking Activity',
        r: c.r,
        p: c.p,
        explanation: `Drinking changes might be linked to relative humidity (${humidityPct.toFixed(1)} %, r = ${formatCorrelationR(c.r)}, p = ${c.p.toFixed(3)}).`,
      });
    }
  }

  if (isolationFlagged) {
    if (soundDb !== null) {
      const c = ENVIRONMENTAL_BEHAVIOR_CORRELATIONS.sound.spatial_separation;
      reasons.push({
        envParam: 'sound',
        envLabel: 'Sound',
        measuredText: `${soundDb.toFixed(1)} dB`,
        behaviorLabel: 'Spatial Separation',
        r: c.r,
        p: c.p,
        explanation: `${birdName} might be showing increased spatial separation (isolation) associated with pen sound levels (${soundDb.toFixed(1)} dB, r = ${formatCorrelationR(c.r)}, p = ${c.p.toFixed(3)}).`,
      });
    }
    if (tempC !== null) {
      const c = ENVIRONMENTAL_BEHAVIOR_CORRELATIONS.temperature.spatial_separation;
      reasons.push({
        envParam: 'temperature',
        envLabel: 'Temperature',
        measuredText: `${tempC.toFixed(1)} °C`,
        behaviorLabel: 'Spatial Separation',
        r: c.r,
        p: c.p,
        explanation: `Spatial separation might be related to thermal conditions (${tempC.toFixed(1)} °C, r = ${formatCorrelationR(c.r)}, p = ${c.p.toFixed(3)}).`,
      });
    }
  }

  if (inactivityFlagged) {
    if (tempC !== null) {
      const c = ENVIRONMENTAL_BEHAVIOR_CORRELATIONS.temperature.locomotor;
      reasons.push({
        envParam: 'temperature',
        envLabel: 'Temperature',
        measuredText: `${tempC.toFixed(1)} °C`,
        behaviorLabel: 'Locomotor Activity',
        r: c.r,
        p: c.p,
        explanation: `${birdName} might be exhibiting reduced movement associated with pen temperature (${tempC.toFixed(1)} °C, r = ${formatCorrelationR(c.r)}, p = ${c.p.toFixed(3)}).`,
      });
    }
    if (humidityPct !== null) {
      const c = ENVIRONMENTAL_BEHAVIOR_CORRELATIONS.humidity.locomotor;
      reasons.push({
        envParam: 'humidity',
        envLabel: 'Humidity',
        measuredText: `${humidityPct.toFixed(1)} %`,
        behaviorLabel: 'Locomotor Activity',
        r: c.r,
        p: c.p,
        explanation: `Reduced movement might be influenced by pen humidity (${humidityPct.toFixed(1)} %, r = ${formatCorrelationR(c.r)}, p = ${c.p.toFixed(3)}).`,
      });
    }
  }

  if (feedingFlagged) {
    if (ammoniaPpm !== null) {
      const c = ENVIRONMENTAL_BEHAVIOR_CORRELATIONS.ammonia.feeding;
      reasons.push({
        envParam: 'ammonia',
        envLabel: 'Ammonia',
        measuredText: `${ammoniaPpm.toFixed(5)} ppm`,
        behaviorLabel: 'Feeding Activity',
        r: c.r,
        p: c.p,
        explanation: `${birdName} might be showing low feeding activity associated with ammonia levels (${ammoniaPpm.toFixed(5)} ppm, r = ${formatCorrelationR(c.r)}, p = ${c.p.toFixed(3)}).`,
      });
    }
    if (tempC !== null) {
      const c = ENVIRONMENTAL_BEHAVIOR_CORRELATIONS.temperature.feeding;
      reasons.push({
        envParam: 'temperature',
        envLabel: 'Temperature',
        measuredText: `${tempC.toFixed(1)} °C`,
        behaviorLabel: 'Feeding Activity',
        r: c.r,
        p: c.p,
        explanation: `Reduced feeding might be associated with pen temperature (${tempC.toFixed(1)} °C, r = ${formatCorrelationR(c.r)}, p = ${c.p.toFixed(3)}).`,
      });
    }
  }

  // 2. Environmental stressor correlation indicators (when environmental parameters exceed comfort limits)
  const hasBehavioralFlag = feedingFlagged || drinkingFlagged || isolationFlagged || inactivityFlagged;
  if (!hasBehavioralFlag) {
    if (tempHigh && tempC !== null) {
      const cDrink = ENVIRONMENTAL_BEHAVIOR_CORRELATIONS.temperature.drinking;
      const cLoco = ENVIRONMENTAL_BEHAVIOR_CORRELATIONS.temperature.locomotor;
      reasons.push({
        envParam: 'temperature',
        envLabel: 'Temperature',
        measuredText: `${tempC.toFixed(1)} °C`,
        behaviorLabel: 'Drinking & Locomotor Activity',
        r: cDrink.r,
        p: cDrink.p,
        explanation: `Elevated pen temperature (${tempC.toFixed(1)} °C) might be a potential heat stressor — correlated with Drinking Activity (r = ${formatCorrelationR(cDrink.r)}, p = ${cDrink.p.toFixed(3)}) and Locomotor Activity (r = ${formatCorrelationR(cLoco.r)}, p = ${cLoco.p.toFixed(3)}).`,
      });
    }
    if (soundHigh && soundDb !== null) {
      const cIso = ENVIRONMENTAL_BEHAVIOR_CORRELATIONS.sound.spatial_separation;
      reasons.push({
        envParam: 'sound',
        envLabel: 'Sound',
        measuredText: `${soundDb.toFixed(1)} dB`,
        behaviorLabel: 'Spatial Separation',
        r: cIso.r,
        p: cIso.p,
        explanation: `Elevated pen sound (${soundDb.toFixed(1)} dB) might be a potential acoustic stressor — correlated with Spatial Separation (r = ${formatCorrelationR(cIso.r)}, p = ${cIso.p.toFixed(3)}).`,
      });
    }
    if (humOutOfRange && humidityPct !== null) {
      const cDrink = ENVIRONMENTAL_BEHAVIOR_CORRELATIONS.humidity.drinking;
      reasons.push({
        envParam: 'humidity',
        envLabel: 'Humidity',
        measuredText: `${humidityPct.toFixed(1)} %`,
        behaviorLabel: 'Drinking Activity',
        r: cDrink.r,
        p: cDrink.p,
        explanation: `Relative humidity (${humidityPct.toFixed(1)} %) is outside the 50–75% comfort range and might be associated with Drinking Activity shifts (r = ${formatCorrelationR(cDrink.r)}, p = ${cDrink.p.toFixed(3)}).`,
      });
    }
    if (nh3Elevated && ammoniaPpm !== null) {
      const cIso = ENVIRONMENTAL_BEHAVIOR_CORRELATIONS.ammonia.spatial_separation;
      reasons.push({
        envParam: 'ammonia',
        envLabel: 'Ammonia',
        measuredText: `${ammoniaPpm.toFixed(5)} ppm`,
        behaviorLabel: 'Spatial Separation',
        r: cIso.r,
        p: cIso.p,
        explanation: `Elevated ammonia (${ammoniaPpm.toFixed(5)} ppm) might be a potential air-quality stressor — correlated with Spatial Separation (r = ${formatCorrelationR(cIso.r)}, p = ${cIso.p.toFixed(3)}).`,
      });
    }
  }

  const hasPotentialStress = hasBehavioralFlag || reasons.length > 0;
  const summaryText = hasPotentialStress
    ? `${birdName} might be experiencing Potential Stress-Related Behavior based on the recorded environmental conditions and behavioral correlation analysis.`
    : `No potential stress-related behavior is currently indicated for ${birdName}; recorded behaviors and pen conditions are within baseline.`;

  return {
    hasPotentialStress,
    reasons,
    summaryText,
  };
}


