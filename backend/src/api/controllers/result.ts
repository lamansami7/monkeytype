import objectHash from "object-hash";
import { UAParser } from "ua-parser-js";
import type { AnticheatLog } from "@monkeytype/schemas/anticheat";
import { Configuration } from "@monkeytype/schemas/configuration";
import type {
  CompressedEventLog,
  EventLog,
  SavedEventLogSlot,
} from "@monkeytype/schemas/event-log";
import { CompletedEvent } from "@monkeytype/schemas/results";
import { decompressEventLog } from "@monkeytype/event-log/compress";
import {
  getKeypressDurations,
  getKeypressSpacing,
} from "@monkeytype/event-log/stats";
import {
  getSavedEventLogSlot,
  needsBotCheck,
} from "@monkeytype/event-log/util";
import { checkCompatibility } from "@monkeytype/funbox";
import { isSafeNumber } from "@monkeytype/util/numbers";
import { tryCatch } from "@monkeytype/util/trycatch";
import {
  implemented as anticheatImplemented,
  validateResult,
  detectBot,
} from "../anticheat/index";
import MonkeyStatusCodes from "../constants/monkey-status-codes";
import { addImportantLog, addLog } from "../dal/logs";
import * as ResultDAL from "../dal/result";
import * as UserDAL from "../dal/user";
import type { DBUser } from "../dal/user";
import { purgeUserFromDailyLeaderboards } from "../utils/daily-leaderboards";
import MonkeyError, { getErrorMessage } from "../utils/error";
import Logger from "../utils/logger";
import { isDevEnvironment, omit } from "../utils/misc";
import { buildMonkeyMail } from "../utils/monkey-mail";
import { canFunboxGetPb } from "../utils/pb";
import { isTestTooShort } from "../utils/validation";
import * as WeeklyXpLeaderboard from "./weekly-xp-leaderboard";

const FIRST_RESULT_GRACE_MS = 10 * 60 * 1000;

type ResultSubmission = {
  /** verification sets `timestamp`, and may drop the incomplete tests */
  completedEvent: CompletedEvent;
  compressedEventLog: CompressedEventLog | undefined;
  user: DBUser;
  config: Configuration;
  clientVersion: string;
  userAgent: string | undefined;
};

/** An uploaded event log that qualifies to be the saved one. */
export type EventLogToSave = {
  compressed: CompressedEventLog;
  slot: SavedEventLogSlot;
};

type VerifiedResult = {
  /** of the previous result, null when there is none. XP needs it too */
  lastResultTimestamp: number | null;
  eventLogToSave: EventLogToSave | undefined;
};

type UploadedEventLog = {
  compressed: CompressedEventLog;
  eventLog: EventLog;
  /** set when the log may become the saved event log */
  slot: SavedEventLogSlot | undefined;
};

/**
 * Runs every check that can reject a submitted result, and throws on the first
 * failure. The order matters: the hash covers the result as the client sent it,
 * so it is checked before anything changes it, and the duplicate check is last
 * because it records the hash.
 */
export async function verifyResult(
  submission: ResultSubmission,
): Promise<VerifiedResult> {
  const { completedEvent, user, config } = submission;

  validateCompletedEvent(completedEvent, user, config);
  await logSuspiciousOrHighWpm(completedEvent, user);

  const botCheck = needsBotCheckForUser(completedEvent, user);
  const uploaded = await decompressEventLogIfUsed(submission, botCheck);
  // before checkResultSpacing: it zeroes incompleteTests (not restartCount)
  // when there is no previous result
  anticheatValidateResult(submission, uploaded?.eventLog);

  const { data: lastResultTimestamp } = await tryCatch(
    ResultDAL.getLastResultTimestamp(completedEvent.uid),
  );
  checkResultSpacing(completedEvent, user, lastResultTimestamp);

  // decompressEventLogIfUsed already rejected a bot check without a log
  if (botCheck && uploaded !== undefined) {
    await anticheatDetectBot(completedEvent, user, config, uploaded.eventLog);
  }
  await checkDuplicateResult(completedEvent, user, config);

  return {
    lastResultTimestamp,
    eventLogToSave:
      uploaded?.slot !== undefined
        ? { compressed: uploaded.compressed, slot: uploaded.slot }
        : undefined,
  };
}

function validateCompletedEvent(
  completedEvent: CompletedEvent,
  user: DBUser,
  config: Configuration,
): void {
  if (user.needsToChangeName) {
    throw new MonkeyError(
      403,
      "Please change your name before submitting a result",
    );
  }

  if (isTestTooShort(completedEvent)) {
    const status = MonkeyStatusCodes.TEST_TOO_SHORT;
    throw new MonkeyError(status.code, status.message);
  }

  if (user.lbOptOut !== true && completedEvent.acc < 75) {
    throw new MonkeyError(400, "Accuracy too low");
  }

  checkObjectHash(completedEvent, user, config);

  if (completedEvent.funbox.length !== new Set(completedEvent.funbox).size) {
    throw new MonkeyError(400, "Duplicate funboxes");
  }

  if (!checkCompatibility(completedEvent.funbox)) {
    throw new MonkeyError(400, "Impossible funbox combination");
  }
}

function checkObjectHash(
  completedEvent: CompletedEvent,
  user: DBUser,
  config: Configuration,
): void {
  if (!config.results.objectHashCheckEnabled) {
    Logger.warning("Object hash check is disabled, skipping hash check");
    return;
  }

  const resulthash = completedEvent.hash;
  const serverhash = objectHash(omit(completedEvent, ["hash"]));
  if (serverhash === resulthash) return;

  void addLog(
    "incorrect_result_hash",
    { serverhash, resulthash, result: completedEvent },
    user.uid,
  );
  throw new MonkeyError(
    MonkeyStatusCodes.RESULT_HASH_INVALID.code,
    "Incorrect result hash",
  );
}

async function logSuspiciousOrHighWpm(
  completedEvent: CompletedEvent,
  user: DBUser,
): Promise<void> {
  if (user.suspicious && completedEvent.testDuration <= 120) {
    await addImportantLog("suspicious_user_result", completedEvent, user.uid);
  }

  if (
    completedEvent.mode === "time" &&
    (completedEvent.mode2 === "60" || completedEvent.mode2 === "15") &&
    completedEvent.wpm > 250 &&
    user.lbOptOut !== true
  ) {
    await addImportantLog("highwpm_user_result", completedEvent, user.uid);
  }
}

function needsBotCheckForUser(
  completedEvent: CompletedEvent,
  user: DBUser,
): boolean {
  return (
    needsBotCheck(completedEvent) &&
    (user.verified === false || user.verified === undefined) &&
    user.lbOptOut !== true
  );
}

/**
 * Decompresses the uploaded event log when the backend uses it: for the bot
 * check, or to be saved. Returns undefined when it doesn't (a log sent anyway
 * is ignored). Rejects a missing log the bot check needs, or one a saved slot
 * needs while `required` is on, and a log that can't be read.
 */
async function decompressEventLogIfUsed(
  { completedEvent, compressedEventLog, config }: ResultSubmission,
  botCheck: boolean,
): Promise<UploadedEventLog | undefined> {
  const savedEventLogConfig = config.results.savedEventLog;
  const slot = getSavedEventLogSlot(
    completedEvent,
    canFunboxGetPb(completedEvent),
    savedEventLogConfig,
  );
  if (compressedEventLog === undefined) {
    if (botCheck) {
      const status = MonkeyStatusCodes.MISSING_KEY_DATA;
      throw new MonkeyError(status.code, "Missing key data");
    }
    // `required` off lets results from clients that don't send the log yet
    // through (rollout): they are saved without one
    if (slot !== undefined && savedEventLogConfig.required) {
      throw new MonkeyError(
        MonkeyStatusCodes.MISSING_KEY_DATA.code,
        "Event log required",
      );
    }
    return undefined;
  }
  if (!botCheck && slot === undefined) return undefined;

  const { data: eventLog, error } = await tryCatch(
    decompressEventLog(compressedEventLog),
  );
  if (error) {
    writeAnticheatLogs(
      [
        {
          event: "result_validation_error_event_log",
          // capped: a ZodError lists every issue, and the log is stored
          message: (getErrorMessage(error) ?? "unknown error").slice(0, 500),
        },
      ],
      completedEvent.uid,
    );
    throw new MonkeyError(
      MonkeyStatusCodes.RESULT_DATA_INVALID.code,
      "Event log invalid",
    );
  }
  return { compressed: compressedEventLog, eventLog, slot };
}

/**
 * Validation: does the data add up? Rejects (463) a result whose fields don't
 * agree with each other, with human limits or with the event log. No autoban.
 */
function anticheatValidateResult(
  { completedEvent, user, clientVersion, userAgent }: ResultSubmission,
  eventLog: EventLog | undefined,
): void {
  if (!anticheatImplemented()) {
    warnNoAnticheat();
    return;
  }
  const anticheatContext = {
    clientVersion,
    uaStringifiedObject: JSON.stringify(new UAParser(userAgent).getResult()),
    lbOptOut: user.lbOptOut === true,
  };
  if (isDevEnvironment()) {
    console.log({ result: completedEvent, ...anticheatContext });
  }
  const verdict = validateResult(completedEvent, {
    ...anticheatContext,
    eventLog,
  });
  writeAnticheatLogs(verdict.logs, user.uid);
  if (!verdict.pass) {
    const status = MonkeyStatusCodes.RESULT_DATA_INVALID;
    throw new MonkeyError(status.code, "Result data doesn't make sense");
  } else if (isDevEnvironment()) {
    Logger.success("Result data validated");
  }
}

/** Throws outside dev; in dev, warns that results go unvalidated. */
function warnNoAnticheat(): void {
  if (!isDevEnvironment()) {
    throw new Error("No anticheat module found");
  }
  Logger.warning(
    "No anticheat module found. Continuing in dev mode, results will not be validated.",
  );
}

/**
 * Sets the result timestamp to server time and rejects results that finished
 * sooner than possible after the previous one (or after account creation).
 * The client's timestamp is not used: its clock can be wrong or changed.
 */
function checkResultSpacing(
  completedEvent: CompletedEvent,
  user: DBUser,
  lastResultTimestamp: number | null,
): void {
  // Abandoned-test time (incompleteTestSeconds/incompleteTests) is client
  // supplied. When a previous result exists it is bounded to real elapsed time
  // by the result-spacing check below. When it does not (new account, or all
  // results deleted) there is nothing to bound it against, so it must not be
  // credited toward timeTyping / XP / leaderboard eligibility.
  if (!isSafeNumber(lastResultTimestamp)) {
    completedEvent.incompleteTestSeconds = 0;
    completedEvent.incompleteTests = [];
  }

  // whole seconds, in milliseconds
  const now = Math.floor(Date.now() / 1000) * 1000;
  completedEvent.timestamp = now;

  // Without a previous result, bound the test by account age instead. The
  // grace covers a test finished signed out and saved right after signing up.
  const spacingBase = isSafeNumber(lastResultTimestamp)
    ? lastResultTimestamp
    : user.addedAt - FIRST_RESULT_GRACE_MS;

  //check if now is earlier than last result plus duration (-1 second as a buffer)
  const testDurationMilis = completedEvent.testDuration * 1000;
  const incompleteTestsMilis = completedEvent.incompleteTestSeconds * 1000;
  const earliestPossible =
    spacingBase + testDurationMilis + incompleteTestsMilis;
  if (isSafeNumber(spacingBase) && now < earliestPossible - 1000) {
    void addLog(
      "invalid_result_spacing",
      {
        lastTimestamp: lastResultTimestamp,
        addedAt: user.addedAt,
        earliestPossible,
        now,
        testDuration: testDurationMilis,
        difference: now - earliestPossible,
      },
      user.uid,
    );
    const status = MonkeyStatusCodes.RESULT_SPACING_INVALID;
    throw new MonkeyError(status.code, "Invalid result spacing");
  }
}

/**
 * Bot detection: the data adds up, but did a human type it? Checks the key
 * timings from the event log of fast time tests up to 2 minutes from
 * unverified users; a fail rejects (465) and autobans.
 */
async function anticheatDetectBot(
  completedEvent: CompletedEvent,
  user: DBUser,
  config: Configuration,
  eventLog: EventLog,
): Promise<void> {
  const keySpacing = getKeypressSpacing(eventLog);
  const keyDuration = getKeypressDurations(eventLog);
  if (keySpacing.length === 0 || keyDuration.length === 0) {
    const status = MonkeyStatusCodes.MISSING_KEY_DATA;
    throw new MonkeyError(status.code, "Missing key data");
  }
  if (!anticheatImplemented()) {
    warnNoAnticheat();
    return;
  }
  const verdict = detectBot(completedEvent, {
    keySpacing,
    keyDuration,
  });
  writeAnticheatLogs(verdict.logs, user.uid);
  if (!verdict.pass) {
    await recordAutoBan(user, config);
    const status = MonkeyStatusCodes.BOT_DETECTED;
    throw new MonkeyError(status.code, "Possible bot detected");
  }
}

async function recordAutoBan(
  user: DBUser,
  config: Configuration,
): Promise<void> {
  const autoBanConfig = config.users.autoBan;
  if (!autoBanConfig.enabled) return;
  const didUserGetBanned = await UserDAL.recordAutoBanEvent(
    user.uid,
    autoBanConfig.maxCount,
    autoBanConfig.maxHours,
  );
  if (!didUserGetBanned) return;
  const mail = buildMonkeyMail({
    subject: "Banned",
    body: "Your account has been automatically banned for triggering the anticheat system. If you believe this is a mistake, please contact support.",
  });
  await Promise.all([
    UserDAL.addToInbox(user.uid, [mail], config.users.inbox),
    purgeUserFromDailyLeaderboards(user.uid, config.dailyLeaderboards),
    WeeklyXpLeaderboard.purgeUserFromXpLeaderboards(
      user.uid,
      config.leaderboards.weeklyXp,
    ),
  ]);
  user.banned = true;
}

/** Rejects a hash among the user's last ones, then records this one. */
async function checkDuplicateResult(
  completedEvent: CompletedEvent,
  user: DBUser,
  config: Configuration,
): Promise<void> {
  if (!config.users.lastHashesCheck.enabled) return;
  const resulthash = completedEvent.hash;
  let lastHashes = user.lastReultHashes ?? [];
  if (lastHashes.includes(resulthash)) {
    void addLog(
      "duplicate_result",
      {
        lastHashes,
        resulthash,
        result: completedEvent,
      },
      user.uid,
    );
    const status = MonkeyStatusCodes.DUPLICATE_RESULT;
    throw new MonkeyError(status.code, "Duplicate result");
  }
  lastHashes.unshift(resulthash);
  const maxHashes = config.users.lastHashesCheck.maxHashes;
  if (lastHashes.length > maxHashes) {
    lastHashes = lastHashes.slice(0, maxHashes);
  }
  await UserDAL.updateLastHashes(user.uid, lastHashes);
}

function writeAnticheatLogs(logs: AnticheatLog[], uid: string): void {
  for (const log of logs) {
    const write = log.important === true ? addImportantLog : addLog;
    void write(log.event, log.message, uid);
  }
}
