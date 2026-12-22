import { getFunbox } from "@monkeytype/funbox";
import { Configuration } from "@monkeytype/schemas/configuration";
import { CompletedEvent, XpBreakdown } from "@monkeytype/schemas/results";
import {
  getCurrentDayTimestamp,
  getStartOfDayTimestamp,
} from "@monkeytype/util/date-and-time";
import { isSafeNumber, mapRange } from "@monkeytype/util/numbers";
import MonkeyError from "./error";

type XpConfiguration = Configuration["users"]["xp"];

type XpResult = {
  xp: number;
  dailyBonus?: boolean;
  breakdown?: XpBreakdown;
};

export function calculateXp(
  result: CompletedEvent,
  xpConfiguration: XpConfiguration,
  lastResultTimestamp: number | null,
  currentTotalXp: number,
  streak: number,
): XpResult {
  const { mode, acc, testDuration, afkDuration, charStats } = result;
  const { enabled, gainMultiplier, funboxBonus } = xpConfiguration;

  if (mode === "zen" || !enabled) {
    return { xp: 0 };
  }

  const baseXp = Math.round((testDuration - afkDuration) * 2);
  const breakdown: XpBreakdown = { base: baseXp };

  // every bonus is a fraction of the base xp
  let modifier = 1;
  const addBonus = (name: keyof XpBreakdown, fraction: number): void => {
    modifier += fraction;
    breakdown[name] = Math.round(baseXp * fraction);
  };

  const correctedEverything = charStats.slice(1).every((count) => count === 0);
  if (acc === 100) {
    addBonus("fullAccuracy", 0.5);
  } else if (correctedEverything) {
    addBonus("corrected", 0.25);
  }

  if (mode === "quote") {
    // real sentences bonus
    addBonus("quote", 0.5);
  } else {
    if (result.punctuation) addBonus("punctuation", 0.4);
    if (result.numbers) addBonus("numbers", 0.1);
  }

  if (funboxBonus > 0) {
    const funboxModifier = result.funbox.reduce((sum, funboxName) => {
      const difficultyLevel = getFunbox(funboxName)?.difficultyLevel ?? 0;
      return sum + Math.max(difficultyLevel * funboxBonus, 0);
    }, 0);
    if (funboxModifier > 0) addBonus("funbox", funboxModifier);
  }

  if (xpConfiguration.streak.enabled) {
    const { maxStreakDays, maxStreakMultiplier } = xpConfiguration.streak;
    const streakModifier = parseFloat(
      mapRange(streak, 0, maxStreakDays, 0, maxStreakMultiplier, true).toFixed(
        1,
      ),
    );
    if (streakModifier > 0) addBonus("streak", streakModifier);
  }

  const incompleteXp = getIncompleteXp(result);
  if (incompleteXp !== undefined) breakdown.incomplete = incompleteXp;

  const dailyBonus = getDailyBonus(
    xpConfiguration,
    lastResultTimestamp,
    currentTotalXp,
  );
  if (dailyBonus !== undefined) breakdown.daily = dailyBonus;

  const xpWithModifiers = Math.round(baseXp * modifier);
  const xpAfterAccuracy = Math.round(xpWithModifiers * ((acc - 50) / 50));
  breakdown.accPenalty = xpWithModifiers - xpAfterAccuracy;

  // the daily bonus is not multiplied
  const totalXp =
    Math.round((xpAfterAccuracy + (incompleteXp ?? 0)) * gainMultiplier) +
    (dailyBonus ?? 0);

  // the multiplier itself, not the xp it added
  if (gainMultiplier !== 1) breakdown.configMultiplier = gainMultiplier;

  return {
    xp: totalXp,
    dailyBonus: (dailyBonus ?? 0) > 0,
    breakdown,
  };
}

/** XP is added to the user's total, so NaN or a negative value must not pass. */
export function assertValidXp(
  xpGained: XpResult,
  completedEvent: CompletedEvent,
  uid: string,
): void {
  // false for NaN too
  if (xpGained.xp >= 0) return;

  throw new MonkeyError(
    500,
    `Calculated XP is ${isNaN(xpGained.xp) ? "NaN" : "negative"}`,
    JSON.stringify({ xpGained, result: completedEvent }),
    uid,
  );
}

/** XP for the tests abandoned before this one, undefined when there were none. */
function getIncompleteXp({
  incompleteTests,
  incompleteTestSeconds,
}: CompletedEvent): number | undefined {
  if (incompleteTests !== undefined && incompleteTests.length > 0) {
    // seconds, scaled from nothing at 50% accuracy to all of them at 100%
    return incompleteTests.reduce(
      (sum, { acc, seconds }) =>
        sum + Math.round(seconds * Math.max((acc - 50) / 50, 0)),
      0,
    );
  }
  // no list: fall back to the total
  if (incompleteTestSeconds > 0) return Math.round(incompleteTestSeconds);
  return undefined;
}

/**
 * Bonus for the first result of a UTC day: 5% of total XP, clamped to the
 * configured range. Undefined for later results and for a first ever result.
 */
function getDailyBonus(
  { minDailyBonus, maxDailyBonus }: XpConfiguration,
  lastResultTimestamp: number | null,
  currentTotalXp: number,
): number | undefined {
  if (!isSafeNumber(lastResultTimestamp)) return undefined;
  const lastResultDay = getStartOfDayTimestamp(lastResultTimestamp);
  if (lastResultDay === getCurrentDayTimestamp()) return undefined;

  const proportionalXp = Math.round(currentTotalXp * 0.05);
  return Math.max(Math.min(maxDailyBonus, proportionalXp), minDailyBonus);
}
