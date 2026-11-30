const { createHmac, randomUUID } = require("node:crypto");
const { performance } = require("node:perf_hooks");
const mongoose = require("mongoose");
const LoginAttemptBucket = require("../models/LoginAttemptBucket");
const { sanitizeDiagnosticText } = require("./safeErrorLog");

const INDEX_NAME = "ttl_expires_at";
const DEFAULT_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_ACCOUNT_LIMIT = 10;
const DEFAULT_PENDING_RESERVATION_TTL_MS = 2 * 60 * 1000;
const TRANSACTION_TIMEOUT_MS = 5000;
const INDEX_CHECK_INTERVAL_MS = 5_000;
const TIMING_STAGES = new Set([
  "ttl_index_verification",
  "bucket_upsert",
  "session_creation",
  "transaction_callback",
  "account_bucket_read",
  "account_bucket_write",
  "transaction_completion_commit",
]);

const positiveInteger = (name, fallback, max) => {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be an integer between 1 and ${max}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be an integer between 1 and ${max}`);
  }
  return value;
};

const LIMITER_CONFIG = Object.freeze({
  windowMs: positiveInteger(
    "LOGIN_ATTEMPT_WINDOW_MS",
    DEFAULT_WINDOW_MS,
    24 * 60 * 60 * 1000,
  ),
  accountLimit: positiveInteger(
    "LOGIN_MAX_ACCOUNT_FAILURES",
    DEFAULT_ACCOUNT_LIMIT,
    100,
  ),
  pendingReservationTtlMs: positiveInteger(
    "LOGIN_PENDING_RESERVATION_TTL_MS",
    DEFAULT_PENDING_RESERVATION_TTL_MS,
    5 * 60 * 1000,
  ),
});

function getDiagnosticError(error) {
  let current = error;
  for (let depth = 0; depth < 5; depth += 1) {
    if (
      !current?.cause ||
      typeof current.cause !== "object" ||
      current.cause === current
    ) {
      break;
    }
    current = current.cause;
  }
  return current;
}

function logLimiterFailure(stage, error) {
  const diagnostic = getDiagnosticError(error);
  const rawMessage =
    typeof diagnostic?.message === "string" ? diagnostic.message : "";
  const message = sanitizeDiagnosticText(rawMessage)
    ?.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[REDACTED_ACCOUNT]")
    ?.replace(/account:[a-f0-9]{64}/gi, "account:[REDACTED]")
    ?.slice(0, 1_000);
  const labels = Array.isArray(diagnostic?.errorLabels)
    ? [...new Set(
        diagnostic.errorLabels.filter(
          (label) =>
            typeof label === "string" &&
            /^[A-Za-z][A-Za-z0-9]{0,59}$/.test(label),
        ),
      )].slice(0, 8)
    : [];
  const details = {
    stage,
    name:
      typeof diagnostic?.name === "string" &&
      /^[A-Za-z][A-Za-z0-9]{0,79}$/.test(diagnostic.name)
        ? diagnostic.name
        : "Error",
    code:
      Number.isSafeInteger(diagnostic?.code) ||
      (typeof diagnostic?.code === "string" &&
        /^[A-Z0-9_]{1,60}$/.test(diagnostic.code))
        ? diagnostic.code
        : null,
    codeName:
      typeof diagnostic?.codeName === "string" &&
      /^[A-Za-z0-9_]{1,60}$/.test(diagnostic.codeName)
        ? diagnostic.codeName
        : null,
    errorLabels: labels,
    message: message || null,
  };
  try {
    console.error("Login attempt limiter operation failed", details);
  } catch {
    // Diagnostics must not change authentication behavior.
  }
}

function logLimiterTiming(stage, durationMs, outcome) {
  if (!TIMING_STAGES.has(stage)) return;
  const details = {
    stage,
    durationMs:
      Number.isFinite(durationMs) && durationMs >= 0
        ? Math.round(durationMs * 100) / 100
        : null,
    outcome:
      typeof outcome === "string" &&
      /^[a-z_]{1,40}$/.test(outcome)
        ? outcome
        : "unknown",
  };
  try {
    console.info(`[login-limiter-timing] ${JSON.stringify(details)}`);
  } catch {
    // Diagnostics must not change authentication behavior.
  }
}

function limiterUnavailable(stage, cause) {
  const error = new Error(
    "Login protection is temporarily unavailable",
    cause ? { cause } : undefined,
  );
  error.status = 503;
  error.code = "LOGIN_LIMITER_UNAVAILABLE";
  error.retryAfter = 2;
  error.failureStage = stage;
  logLimiterFailure(stage, cause);
  return error;
}

function bucketId(kind, identity, secret) {
  if (typeof secret !== "string" || secret.length < 1) {
    throw limiterUnavailable("LOGIN_LIMITER_CONFIGURATION_FAILED");
  }
  return `${kind}:${createHmac("sha256", secret)
    .update(identity)
    .digest("hex")}`;
}

function normalizeEmail(email) {
  if (typeof email !== "string" || !email.trim()) {
    throw limiterUnavailable("LOGIN_LIMITER_CONFIGURATION_FAILED");
  }
  return email.trim().toLowerCase();
}

function pruneAttempts(bucket, now, windowMs, pendingReservationTtlMs) {
  return (bucket?.attempts || []).filter((attempt) => {
    const createdAt = new Date(attempt.createdAt).getTime();
    if (!Number.isFinite(createdAt)) return false;
    const ttl =
      attempt.state === "pending" ? pendingReservationTtlMs : windowMs;
    return now - createdAt < ttl;
  });
}

function retryAfterSeconds(
  attempts,
  now,
  windowMs,
  pendingReservationTtlMs,
) {
  if (!attempts.length) return 1;
  const nextAvailableAt = Math.min(
    ...attempts.map((attempt) => {
      const ttl =
        attempt.state === "pending" ? pendingReservationTtlMs : windowMs;
      return new Date(attempt.createdAt).getTime() + ttl;
    }),
  );
  return Math.max(1, Math.ceil((nextAvailableAt - now) / 1000));
}

function createLoginAttemptLimiter({
  mongoose: mongo = mongoose,
  collection = LoginAttemptBucket.collection,
  secretProvider = () =>
    process.env.LOGIN_LIMITER_HASH_SECRET || process.env.JWT_SECRET,
  now = () => Date.now(),
  windowMs = LIMITER_CONFIG.windowMs,
  accountLimit = LIMITER_CONFIG.accountLimit,
  pendingReservationTtlMs = LIMITER_CONFIG.pendingReservationTtlMs,
  transactionTimeoutMs = TRANSACTION_TIMEOUT_MS,
  indexCheckIntervalMs = INDEX_CHECK_INTERVAL_MS,
  monotonicNow = () => performance.now(),
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  let indexCheckedAt = 0;
  let indexCheckPromise = null;

  const timingNow = () => {
    try {
      const timestamp = monotonicNow();
      return Number.isFinite(timestamp) ? timestamp : performance.now();
    } catch {
      return performance.now();
    }
  };

  const measure = async (stage, operation) => {
    const startedAt = timingNow();
    let outcome = "success";
    try {
      return await operation();
    } catch (error) {
      outcome = "failure";
      throw error;
    } finally {
      logLimiterTiming(stage, timingNow() - startedAt, outcome);
    }
  };

  const getKeys = (email) => {
    const normalizedEmail = normalizeEmail(email);
    const secret = secretProvider();
    return {
      account: bucketId("account", normalizedEmail, secret),
    };
  };

  const verifyTtlIndex = async () => {
    if (mongo.connection?.readyState !== 1 || !collection) {
      throw limiterUnavailable("LOGIN_LIMITER_DATABASE_NOT_READY");
    }
    if (
      indexCheckPromise &&
      now() - indexCheckedAt < indexCheckIntervalMs
    ) {
      return indexCheckPromise;
    }

    indexCheckedAt = now();
    indexCheckPromise = (async () => {
      try {
        const indexes = await collection
          .listIndexes({ maxTimeMS: transactionTimeoutMs })
          .toArray();
        const ttlIndex = indexes.find((index) => index.name === INDEX_NAME);
        const indexKeys = Object.keys(ttlIndex?.key || {});
        if (
          !ttlIndex ||
          indexKeys.length !== 1 ||
          indexKeys[0] !== "expiresAt" ||
          ttlIndex.key?.expiresAt !== 1 ||
          ttlIndex.expireAfterSeconds !== 0
        ) {
          throw Object.assign(
            new Error("Required TTL index is missing or misconfigured"),
            { code: "LOGIN_LIMITER_TTL_INDEX_INVALID" },
          );
        }
      } catch (error) {
        indexCheckPromise = null;
        throw limiterUnavailable("LOGIN_LIMITER_INDEX_CHECK_FAILED", error);
      }
    })();
    return indexCheckPromise;
  };

  const ensureBucketsExist = async (keys) => {
    try {
      try {
        await collection.updateOne(
          { _id: keys.account },
          {
            $setOnInsert: {
              _id: keys.account,
              attempts: [],
              expiresAt: new Date(now() + windowMs),
            },
          },
          { upsert: true, maxTimeMS: transactionTimeoutMs },
        );
      } catch (error) {
        // A concurrent upsert may win on the unique _id index.
        if (error?.code !== 11000) throw error;
      }
    } catch (error) {
      throw limiterUnavailable("LOGIN_LIMITER_BUCKET_UPSERT_FAILED", error);
    }
  };

  const withTransaction = async (keys, operation) => {
    await measure("ttl_index_verification", verifyTtlIndex);
    await measure("bucket_upsert", () => ensureBucketsExist(keys));
    let session;
    let timeoutId;
    let transactionPending = false;
    let endSessionOnce = async () => {};
    let transactionTimedOut = false;
    let timeoutError;
    let timeoutCause;
    let callbackActive = false;
    let callbackCompleted = false;
    let resolveTimeout;
    try {
      session = await measure("session_creation", () => mongo.startSession());

      let endSessionPromise;
      endSessionOnce = () => {
        if (!endSessionPromise) {
          endSessionPromise = (async () => {
            try {
              await session.endSession();
            } catch (error) {
              logLimiterFailure(
                "LOGIN_LIMITER_SESSION_CLEANUP_FAILED",
                error,
              );
            }
          })();
        }
        return endSessionPromise;
      };

      const transactionStartedAt = timingNow();
      const deadlineAt = transactionStartedAt + transactionTimeoutMs;
      const markTransactionTimedOut = () => {
        if (!transactionTimedOut) {
          transactionTimedOut = true;
          timeoutCause = Object.assign(
            new Error("Login attempt limiter transaction timed out."),
            { code: "LOGIN_LIMITER_TRANSACTION_TIMEOUT" },
          );
          timeoutError = limiterUnavailable(
            "LOGIN_LIMITER_TRANSACTION_TIMEOUT",
            timeoutCause,
          );
          resolveTimeout({ kind: "timeout", error: timeoutError });
        }
      };
      const assertWithinDeadline = () => {
        if (transactionTimedOut) throw timeoutCause;
        if (timingNow() >= deadlineAt) {
          markTransactionTimedOut();
          throw timeoutCause;
        }
      };
      const getRemainingMaxTimeMS = () => {
        if (transactionTimedOut) throw timeoutCause;
        const remainingMs = deadlineAt - timingNow();
        if (remainingMs <= 0) {
          markTransactionTimedOut();
          throw timeoutCause;
        }
        return Math.max(1, Math.ceil(remainingMs));
      };
      const timeoutPromise = new Promise((resolve) => {
        resolveTimeout = resolve;
        timeoutId = setTimeoutFn(() => {
          // Avoid reporting failure while the driver may still commit.
          if (!callbackActive && callbackCompleted) return;
          markTransactionTimedOut();
        }, transactionTimeoutMs);
      });

      transactionPending = true;
      const transactionPromise = Promise.resolve().then(() =>
        session.withTransaction(
          () => {
            callbackActive = true;
            return measure("transaction_callback", async () => {
              try {
                assertWithinDeadline();
                const result = await operation(
                  session,
                  getRemainingMaxTimeMS,
                );
                assertWithinDeadline();
                callbackCompleted = true;
                clearTimeoutFn(timeoutId);
                return result;
              } finally {
                callbackActive = false;
              }
            });
          },
          { maxCommitTimeMS: transactionTimeoutMs },
        ),
      );
      const transactionResultPromise = transactionPromise.then(
        (value) => {
          transactionPending = false;
          return { kind: "success", value };
        },
        (error) => {
          transactionPending = false;
          return { kind: "failure", error };
        },
      );

      const finalizeTransaction = async (result, late) => {
        clearTimeoutFn(timeoutId);
        const outcome = late
          ? `late_${result.kind}_after_timeout`
          : result.kind;
        logLimiterTiming(
          "transaction_completion_commit",
          timingNow() - transactionStartedAt,
          outcome,
        );
        await endSessionOnce();
      };

      const result = await Promise.race([
        transactionResultPromise,
        timeoutPromise,
      ]);
      if (result.kind === "timeout") {
        void transactionResultPromise.then((settledResult) =>
          finalizeTransaction(settledResult, true),
        );
        throw result.error;
      }

      await finalizeTransaction(result, transactionTimedOut);
      if (transactionTimedOut) throw timeoutError;
      if (result.kind === "failure") {
        if (
          result.error?.status === 503 &&
          result.error?.code === "LOGIN_LIMITER_UNAVAILABLE"
        ) {
          throw result.error;
        }
        throw limiterUnavailable(
          "LOGIN_LIMITER_TRANSACTION_FAILED",
          result.error,
        );
      }
      return result.value;
    } catch (error) {
      if (error?.status === 503 && error?.code === "LOGIN_LIMITER_UNAVAILABLE") {
        throw error;
      }
      if (transactionTimedOut) throw timeoutError;
      throw limiterUnavailable("LOGIN_LIMITER_TRANSACTION_FAILED", error);
    } finally {
      if (timeoutId !== undefined && !transactionTimedOut) {
        clearTimeoutFn(timeoutId);
      }
      if (session && !transactionPending) {
        await endSessionOnce();
      }
    }
  };

  const readAccountAttempts = async (
    keys,
    session,
    timestamp,
    getRemainingMaxTimeMS,
  ) => {
    const accountBucket = await measure("account_bucket_read", () =>
      collection.findOne(
        { _id: keys.account },
        { session, maxTimeMS: getRemainingMaxTimeMS() },
      ),
    );
    return pruneAttempts(
      accountBucket,
      timestamp,
      windowMs,
      pendingReservationTtlMs,
    );
  };

  const writeBucket = async (
    id,
    attempts,
    timestamp,
    session,
    getRemainingMaxTimeMS,
  ) => {
    await measure("account_bucket_write", async () => {
      if (!attempts.length) {
        await collection.deleteOne(
          { _id: id },
          { session, maxTimeMS: getRemainingMaxTimeMS() },
        );
        return;
      }
      const expiry = Math.max(
        ...attempts.map((attempt) => {
          const ttl =
            attempt.state === "pending" ? pendingReservationTtlMs : windowMs;
          return new Date(attempt.createdAt).getTime() + ttl;
        }),
      );
      await collection.replaceOne(
        { _id: id },
        {
          _id: id,
          attempts,
          expiresAt: new Date(Math.max(timestamp, expiry)),
        },
        { upsert: true, session, maxTimeMS: getRemainingMaxTimeMS() },
      );
    });
  };

  const updateReservation = async (
    email,
    transformAccount,
  ) => {
    const keys = getKeys(email);
    return withTransaction(keys, async (session, getRemainingMaxTimeMS) => {
      const timestamp = now();
      const attempts = await readAccountAttempts(
        keys,
        session,
        timestamp,
        getRemainingMaxTimeMS,
      );
      await writeBucket(
        keys.account,
        transformAccount(attempts),
        timestamp,
        session,
        getRemainingMaxTimeMS,
      );
    });
  };

  const reserveLoginAttempt = async (email) => {
    const keys = getKeys(email);
    return withTransaction(keys, async (session, getRemainingMaxTimeMS) => {
      const timestamp = now();
      const attempts = await readAccountAttempts(
        keys,
        session,
        timestamp,
        getRemainingMaxTimeMS,
      );
      if (attempts.length >= accountLimit) {
        return {
          allowed: false,
          source: "account",
          retryAfter: retryAfterSeconds(
            attempts,
            timestamp,
            windowMs,
            pendingReservationTtlMs,
          ),
        };
      }

      const reservationId = randomUUID();
      const reservation = {
        reservationId,
        createdAt: new Date(timestamp),
        state: "pending",
      };
      await writeBucket(
        keys.account,
        [...attempts, reservation],
        timestamp,
        session,
        getRemainingMaxTimeMS,
      );
      return { allowed: true, reservationId, source: "account" };
    });
  };

  const releaseLoginAttempt = (email, reservationId) =>
    updateReservation(email, (attempts) =>
      attempts.filter((attempt) => attempt.reservationId !== reservationId),
    );

  const markLoginAttemptFailed = (email, reservationId) =>
    updateReservation(
      email,
      (attempts) =>
        attempts.map((attempt) =>
          attempt.reservationId === reservationId
            ? { ...attempt, state: "failed" }
            : attempt,
        ),
    );

  const completeLoginAttempt = async (email, reservationId) => {
    const keys = getKeys(email);
    return withTransaction(keys, async (session, getRemainingMaxTimeMS) => {
      const timestamp = now();
      const attempts = await readAccountAttempts(
        keys,
        session,
        timestamp,
        getRemainingMaxTimeMS,
      );
      const accountAttempts = attempts.filter(
        (attempt) => attempt.state === "pending" &&
          attempt.reservationId !== reservationId,
      );
      await writeBucket(
        keys.account,
        accountAttempts,
        timestamp,
        session,
        getRemainingMaxTimeMS,
      );
    });
  };

  return {
    reserveLoginAttempt,
    releaseLoginAttempt,
    markLoginAttemptFailed,
    completeLoginAttempt,
    verifyTtlIndex,
  };
}

const defaultLimiter = createLoginAttemptLimiter();

module.exports = {
  INDEX_NAME,
  LIMITER_CONFIG,
  createLoginAttemptLimiter,
  reserveLoginAttempt: (...args) =>
    defaultLimiter.reserveLoginAttempt(...args),
  releaseLoginAttempt: (...args) =>
    defaultLimiter.releaseLoginAttempt(...args),
  markLoginAttemptFailed: (...args) =>
    defaultLimiter.markLoginAttemptFailed(...args),
  completeLoginAttempt: (...args) =>
    defaultLimiter.completeLoginAttempt(...args),
};
