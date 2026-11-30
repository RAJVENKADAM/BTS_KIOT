const {
  MAX_CONCURRENT_IMPORT_PASSWORD_HASHES,
  MAX_QUEUED_IMPORT_PASSWORD_HASHES,
} = require("./userImportLimits");

let nextLimiterId = 0;

const createBusyError = (diagnostic) => {
  const error = new Error("Authentication service is busy");
  error.status = 503;
  error.code = "AUTH_BUSY";
  error.retryAfter = 2;
  Object.defineProperty(error, "limiterDiagnostic", {
    value: Object.freeze(diagnostic),
  });
  return error;
};

function readIntegerEnv(name, fallback, { min = 1, max = 1000 } = {}) {
  const value = process.env[name];
  if (value === undefined || value === "") return fallback;
  if (!/^\d+$/.test(value)) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

function createWorkLimiter({
  limiterId,
  maxActive,
  maxQueued,
  maxWaitMs = 5000,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
}) {
  if (!Number.isSafeInteger(maxActive) || maxActive < 1) {
    throw new TypeError("maxActive must be a positive integer");
  }
  if (!Number.isSafeInteger(maxQueued) || maxQueued < 0) {
    throw new TypeError("maxQueued must be a non-negative integer");
  }
  if (!Number.isSafeInteger(maxWaitMs) || maxWaitMs < 0) {
    throw new TypeError("maxWaitMs must be a non-negative integer");
  }
  if (typeof setTimeoutFn !== "function" || typeof clearTimeoutFn !== "function") {
    throw new TypeError("Limiter timer functions must be callable");
  }
  const identifier =
    typeof limiterId === "string" && limiterId.trim()
      ? limiterId.trim()
      : `work-limiter-${++nextLimiterId}`;

  let active = 0;
  const queue = [];

  const start = (entry) => {
    if (entry.timer !== null) clearTimeoutFn(entry.timer);
    entry.started = true;
    active += 1;
    Promise.resolve()
      .then(entry.task)
      .then(
        (value) => {
          active -= 1;
          drain();
          entry.resolve(value);
        },
        (error) => {
          active -= 1;
          drain();
          entry.reject(error);
        },
      );
  };

  const drain = () => {
    while (active < maxActive && queue.length > 0) {
      const entry = queue.shift();
      if (!entry.settled) start(entry);
    }
  };

  const run = (task) =>
    new Promise((resolve, reject) => {
      if (typeof task !== "function") {
        reject(new TypeError("Limited work must be a function"));
        return;
      }

      const entry = {
        task,
        resolve,
        reject,
        timer: null,
        started: false,
        settled: false,
      };

      if (active < maxActive) {
        start(entry);
        return;
      }
      const getDiagnostic = (rejectionReason) => ({
        limiterId: identifier,
        rejectionReason,
        maxActive,
        maxQueued,
        activeAtRejection: active,
        queuedAtRejection: queue.length,
      });
      if (queue.length >= maxQueued) {
        reject(createBusyError(getDiagnostic("queue_full")));
        return;
      }

      queue.push(entry);
      if (maxWaitMs === 0) {
        entry.settled = true;
        queue.splice(queue.indexOf(entry), 1);
        reject(
          createBusyError({
            ...getDiagnostic("queue_timeout"),
            queuedAtRejection: 1,
          }),
        );
        return;
      }
      entry.timer = setTimeoutFn(() => {
        if (entry.started || entry.settled) return;
        const diagnostic = getDiagnostic("queue_timeout");
        entry.settled = true;
        const index = queue.indexOf(entry);
        if (index !== -1) queue.splice(index, 1);
        reject(createBusyError(diagnostic));
      }, maxWaitMs);
    });

  return {
    run,
    getStatus: () => ({ active, queued: queue.length }),
  };
}

const authOperationLimiter = createWorkLimiter({
  limiterId: "auth-operation",
  maxActive: readIntegerEnv("AUTH_MAX_CONCURRENT_OPERATIONS", 8, {
    max: 64,
  }),
  maxQueued: readIntegerEnv("AUTH_MAX_QUEUED_OPERATIONS", 64, {
    min: 0,
    max: 512,
  }),
  maxWaitMs: readIntegerEnv("AUTH_QUEUE_WAIT_MS", 30000, {
    min: 1,
    max: 120000,
  }),
});

const passwordCheckLimiter = createWorkLimiter({
  limiterId: "password-check",
  maxActive: readIntegerEnv("AUTH_MAX_CONCURRENT_PASSWORD_CHECKS", 4, {
    max: 64,
  }),
  maxQueued: readIntegerEnv("AUTH_MAX_QUEUED_PASSWORD_CHECKS", 64, {
    min: 0,
    max: 512,
  }),
  maxWaitMs: readIntegerEnv(
    "AUTH_PASSWORD_QUEUE_WAIT_MS",
    readIntegerEnv("AUTH_QUEUE_WAIT_MS", 60000, {
      min: 1,
      max: 120000,
    }),
    { min: 1, max: 120000 },
  ),
});

const importPasswordHashLimiter = createWorkLimiter({
  limiterId: "import-password-hash",
  maxActive: MAX_CONCURRENT_IMPORT_PASSWORD_HASHES,
  maxQueued: MAX_QUEUED_IMPORT_PASSWORD_HASHES,
  maxWaitMs: 30000,
});

const runLimitedAuthOperation = (task) => authOperationLimiter.run(task);
const runLimitedPasswordCheck = (task) => passwordCheckLimiter.run(task);
const runLimitedImportPasswordHash = (task) =>
  importPasswordHashLimiter.run(task);

module.exports = {
  createWorkLimiter,
  readIntegerEnv,
  runLimitedAuthOperation,
  runLimitedPasswordCheck,
  runLimitedImportPasswordHash,
};
