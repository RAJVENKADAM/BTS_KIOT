"use strict";

const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const { test } = require("node:test");
const {
  INDEX_NAME,
  createLoginAttemptLimiter,
} = require("../src/utils/loginAttemptLimiter");

function createFakeMongo({
  indexes = true,
  transactionError = null,
  listIndexesError = null,
  upsertError = null,
  findOneError = null,
  replaceOneGate = null,
  startSessionError = null,
  transactionOperation = null,
} = {}) {
  let documents = new Map();
  let transactionTail = Promise.resolve();
  let abortCount = 0;
  let abortDuringTransactionCount = 0;
  let endSessionCount = 0;
  let endBeforeTransactionSettledCount = 0;
  let transactionOptions;
  const commandMaxTimeMS = {
    listIndexes: [],
    upsert: [],
    findOne: [],
    replaceOne: [],
    deleteOne: [],
  };
  let resolveReplaceOneStarted;
  let resolveCallbackCompleted;
  const replaceOneStarted = new Promise((resolve) => {
    resolveReplaceOneStarted = resolve;
  });
  const callbackCompleted = new Promise((resolve) => {
    resolveCallbackCompleted = resolve;
  });
  const indexList = indexes
    ? [
        { name: "_id_", key: { _id: 1 } },
        {
          name: INDEX_NAME,
          key: { expiresAt: 1 },
          expireAfterSeconds: 0,
        },
      ]
    : [{ name: "_id_", key: { _id: 1 } }];

  const collection = {
    listIndexes: (options = {}) => {
      commandMaxTimeMS.listIndexes.push(options.maxTimeMS);
      return {
        toArray: async () => {
          if (listIndexesError) throw listIndexesError;
          return indexList;
        },
      };
    },
    updateOne: async ({ _id }, update, options = {}) => {
      commandMaxTimeMS.upsert.push(options.maxTimeMS);
      if (upsertError) throw upsertError;
      if (!documents.has(_id) && options.upsert) {
        documents.set(_id, structuredClone(update.$setOnInsert));
      }
      return { acknowledged: true };
    },
    findOne: async ({ _id }, options = {}) => {
      commandMaxTimeMS.findOne.push(options.maxTimeMS);
      if (findOneError) throw findOneError;
      const source = options.session?.documents || documents;
      const document = source.get(_id);
      return document ? structuredClone(document) : null;
    },
    replaceOne: async ({ _id }, replacement, options = {}) => {
      commandMaxTimeMS.replaceOne.push(options.maxTimeMS);
      resolveReplaceOneStarted();
      if (replaceOneGate) await replaceOneGate;
      (options.session?.documents || documents).set(
        _id,
        structuredClone(replacement),
      );
      return { acknowledged: true };
    },
    deleteOne: async ({ _id }, options = {}) => {
      commandMaxTimeMS.deleteOne.push(options.maxTimeMS);
      (options.session?.documents || documents).delete(_id);
      return { acknowledged: true };
    },
  };
  const mongo = {
    connection: { readyState: 1 },
    startSession: async () => {
      if (startSessionError) throw startSessionError;
      let transactionPending = false;
      let driverManagedAbort = false;
      const session = {
        documents: null,
        withTransaction: async function (operation, options) {
          transactionOptions = options;
          let release;
          const previous = transactionTail;
          transactionTail = new Promise((resolve) => {
            release = resolve;
          });
          await previous;
          transactionPending = true;
          this.documents = new Map(
            [...documents].map(([key, value]) => [key, structuredClone(value)]),
          );
          try {
            if (transactionError) throw transactionError;
            const trackedOperation = async (...args) => {
              const result = await operation(...args);
              resolveCallbackCompleted();
              return result;
            };
            const result = transactionOperation
              ? await transactionOperation(trackedOperation, this)
              : await trackedOperation(this);
            documents = this.documents;
            return result;
          } catch (error) {
            driverManagedAbort = true;
            try {
              await this.abortTransaction();
            } finally {
              driverManagedAbort = false;
            }
            throw error;
          } finally {
            this.documents = null;
            transactionPending = false;
            release();
          }
        },
        abortTransaction: async () => {
          abortCount += 1;
          if (transactionPending && !driverManagedAbort) {
            abortDuringTransactionCount += 1;
          }
        },
        endSession: async () => {
          endSessionCount += 1;
          if (transactionPending) endBeforeTransactionSettledCount += 1;
        },
      };
      return session;
    },
  };

  return {
    collection,
    mongo,
    documents: () => documents,
    getAbortCount: () => abortCount,
    getAbortDuringTransactionCount: () => abortDuringTransactionCount,
    getEndSessionCount: () => endSessionCount,
    getEndBeforeTransactionSettledCount: () =>
      endBeforeTransactionSettledCount,
    getCommandMaxTimeMS: () => commandMaxTimeMS,
    getTransactionOptions: () => transactionOptions,
    replaceOneStarted,
    callbackCompleted,
  };
}

function createFakeTimers() {
  let nextId = 0;
  const timers = new Map();
  return {
    setTimeout(callback, delayMs) {
      const id = ++nextId;
      timers.set(id, { callback, delayMs });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    fireAll() {
      const pending = [...timers.values()];
      timers.clear();
      for (const timer of pending) timer.callback();
    },
    pendingCount() {
      return timers.size;
    },
  };
}

function createLimiter(fake, options = {}) {
  return createLoginAttemptLimiter({
    mongoose: fake.mongo,
    collection: fake.collection,
    secretProvider:
      options.secretProvider || (() => "unit-test-only-stable-secret"),
    now: options.now || (() => 1_000_000),
    windowMs: options.windowMs || 900_000,
    accountLimit: options.accountLimit || 10,
    pendingReservationTtlMs: options.pendingReservationTtlMs || 120_000,
    transactionTimeoutMs: options.transactionTimeoutMs ?? 100,
    indexCheckIntervalMs: 60_000,
    monotonicNow: options.monotonicNow,
    setTimeoutFn: options.setTimeoutFn,
    clearTimeoutFn: options.clearTimeoutFn,
  });
}

test("account failures are shared atomically across limiter instances and source IPs", async () => {
  const fake = createFakeMongo();
  const options = { accountLimit: 2 };
  const firstInstance = createLimiter(fake, options);
  const secondInstance = createLimiter(fake, options);
  const results = await Promise.all([
    firstInstance.reserveLoginAttempt("student@example.edu", { ip: "192.0.2.1" }),
    secondInstance.reserveLoginAttempt("student@example.edu", { ip: "192.0.2.2" }),
    firstInstance.reserveLoginAttempt("student@example.edu", { ip: "192.0.2.3" }),
  ]);

  assert.equal(results.filter((result) => result.allowed).length, 2);
  assert.equal(results.find((result) => !result.allowed).source, "account");
  assert.equal(fake.documents().size, 1);
});

test("concurrent failed reservations for one account cannot exceed the account budget", async () => {
  const fake = createFakeMongo();
  const limiter = createLimiter(fake, {
    accountLimit: 2,
  });
  const reservations = await Promise.all([
    limiter.reserveLoginAttempt("race@example.edu", { ip: "192.0.2.1" }),
    limiter.reserveLoginAttempt("race@example.edu", { ip: "192.0.2.2" }),
    limiter.reserveLoginAttempt("race@example.edu", { ip: "192.0.2.3" }),
  ]);
  assert.equal(reservations.filter(({ allowed }) => allowed).length, 2);
  for (const [index, reservation] of reservations.entries()) {
    if (!reservation.allowed) continue;
    await limiter.markLoginAttemptFailed(
      "race@example.edu",
      reservation.reservationId,
      `192.0.2.${index + 1}`,
    );
  }
  const afterFailures = await limiter.reserveLoginAttempt(
    "race@example.edu",
    { ip: "192.0.2.4" },
  );
  assert.equal(afterFailures.allowed, false);
  assert.equal(afterFailures.source, "account");
});

test("50 distinct accounts sharing a campus IP are not throttled", async () => {
  const fake = createFakeMongo();
  const limiter = createLimiter(fake, {
    accountLimit: 10,
  });
  const results = [];
  for (let offset = 0; offset < 50; offset += 10) {
    results.push(
      ...(await Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          limiter.reserveLoginAttempt(
            `student-${offset + index}@example.edu`,
            { ip: "198.51.100.8" },
          ),
        ),
      )),
    );
  }
  assert.equal(results.filter((result) => result.allowed).length, 50);
  assert.ok(results.every((result) => result.source === "account"));
  assert.equal(fake.documents().size, 50);
  assert.ok([...fake.documents().keys()].every((key) => key.startsWith("account:")));
});

test("account threshold applies across IPs and retry delay expires with the window", async () => {
  let timestamp = 2_000_000;
  const fake = createFakeMongo();
  const limiter = createLoginAttemptLimiter({
    mongoose: fake.mongo,
    collection: fake.collection,
    secretProvider: () => "unit-test-only-stable-secret",
    now: () => timestamp,
    windowMs: 10_000,
    accountLimit: 2,
    transactionTimeoutMs: 100,
  });

  const first = await limiter.reserveLoginAttempt("person@example.edu", {
    ip: "192.0.2.1",
  });
  const second = await limiter.reserveLoginAttempt("person@example.edu", {
    ip: "192.0.2.2",
  });
  assert.equal(first.allowed, true);
  assert.equal(second.allowed, true);
  await limiter.markLoginAttemptFailed(
    "person@example.edu",
    first.reservationId,
    "192.0.2.1",
  );
  await limiter.markLoginAttemptFailed(
    "person@example.edu",
    second.reservationId,
    "192.0.2.2",
  );
  const blocked = await limiter.reserveLoginAttempt("person@example.edu", {
    ip: "192.0.2.3",
  });
  assert.deepEqual(
    { allowed: blocked.allowed, source: blocked.source, retryAfter: blocked.retryAfter },
    { allowed: false, source: "account", retryAfter: 10 },
  );

  timestamp += 10_000;
  const afterExpiry = await limiter.reserveLoginAttempt("person@example.edu", {
    ip: "192.0.2.3",
  });
  assert.equal(afterExpiry.allowed, true);
});

test("successful login truly clears account failures but retains in-flight reservations", async () => {
  const fake = createFakeMongo();
  const limiter = createLimiter(fake, { accountLimit: 3 });
  const failed = await limiter.reserveLoginAttempt("person@example.edu", {
    ip: "192.0.2.1",
  });
  await limiter.markLoginAttemptFailed(
    "person@example.edu",
    failed.reservationId,
    "192.0.2.1",
  );
  const pendingDevice = await limiter.reserveLoginAttempt("person@example.edu", {
    ip: "192.0.2.2",
  });
  const successful = await limiter.reserveLoginAttempt("person@example.edu", {
    ip: "192.0.2.3",
  });
  await limiter.completeLoginAttempt(
    "person@example.edu",
    successful.reservationId,
    "192.0.2.3",
  );

  const nextAccountAttempt = await limiter.reserveLoginAttempt(
    "person@example.edu",
    { ip: "192.0.2.3" },
  );
  assert.equal(nextAccountAttempt.allowed, true);

  const blockedIpAttempt = await limiter.reserveLoginAttempt(
    "another@example.edu",
    { ip: "192.0.2.1" },
  );
  assert.equal(blockedIpAttempt.allowed, true);

  const firstAccountAttempt = nextAccountAttempt;
  const secondAccountAttempt = await limiter.reserveLoginAttempt(
    "person@example.edu",
    { ip: "192.0.2.5" },
  );
  assert.equal(firstAccountAttempt.allowed, true);
  assert.equal(secondAccountAttempt.allowed, true);
  const thirdAccountAttempt = await limiter.reserveLoginAttempt(
    "person@example.edu",
    { ip: "192.0.2.6" },
  );
  assert.equal(thirdAccountAttempt.allowed, false);
  assert.equal(thirdAccountAttempt.source, "account");
  await limiter.releaseLoginAttempt(
    "person@example.edu",
    pendingDevice.reservationId,
    "192.0.2.2",
  );
});

test("multiple active devices for one account reserve independently", async () => {
  const limiter = createLimiter(createFakeMongo(), {
    accountLimit: 3,
  });
  const attempts = await Promise.all(
    ["192.0.2.1", "192.0.2.2", "192.0.2.3"].map((ip) =>
      limiter.reserveLoginAttempt("shared@example.edu", { ip }),
    ),
  );
  assert.equal(attempts.filter(({ allowed }) => allowed).length, 3);
});

test("missing TTL index, disconnected MongoDB, and unsupported transactions fail closed", async () => {
  const missingIndex = createLimiter(createFakeMongo({ indexes: false }));
  await assert.rejects(
    missingIndex.reserveLoginAttempt("person@example.edu", { ip: "192.0.2.1" }),
    (error) =>
      error.status === 503 && error.code === "LOGIN_LIMITER_UNAVAILABLE",
  );

  const disconnectedFake = createFakeMongo();
  disconnectedFake.mongo.connection.readyState = 0;
  const disconnected = createLimiter(disconnectedFake);
  await assert.rejects(
    disconnected.reserveLoginAttempt("person@example.edu", { ip: "192.0.2.1" }),
    (error) =>
      error.status === 503 && error.code === "LOGIN_LIMITER_UNAVAILABLE",
  );

  const unsupported = createLimiter(
    createFakeMongo({
      transactionError: new Error("Transaction numbers are only allowed"),
    }),
  );
  await assert.rejects(
    unsupported.reserveLoginAttempt("person@example.edu", { ip: "192.0.2.1" }),
    (error) =>
      error.status === 503 &&
      error.code === "LOGIN_LIMITER_UNAVAILABLE" &&
      error.failureStage === "LOGIN_LIMITER_TRANSACTION_FAILED" &&
      error.cause.message === "Transaction numbers are only allowed",
  );
});

test("TTL verification rejects missing, extra-key, and incorrect-expiration indexes", async (t) => {
  const invalidIndexes = [
    { name: INDEX_NAME, key: { expiresAt: 1 } },
    {
      name: INDEX_NAME,
      key: { expiresAt: 1, account: 1 },
      expireAfterSeconds: 0,
    },
    {
      name: INDEX_NAME,
      key: { expiresAt: 1 },
      expireAfterSeconds: 60,
    },
  ];
  for (const [index, ttlIndex] of invalidIndexes.entries()) {
    await t.test(`invalid index ${index + 1}`, async () => {
      const fake = createFakeMongo();
      fake.collection.listIndexes = () => ({
        toArray: async () => [{ name: "_id_", key: { _id: 1 } }, ttlIndex],
      });
      const limiter = createLimiter(fake);
      await assert.rejects(
        limiter.reserveLoginAttempt("index@example.edu"),
        (error) =>
          error.failureStage === "LOGIN_LIMITER_INDEX_CHECK_FAILED" &&
          error.cause.code === "LOGIN_LIMITER_TTL_INDEX_INVALID",
      );
    });
  }
});

test("index inspection failure preserves MongoDB error metadata and fails closed", async () => {
  const mongoError = Object.assign(
    new Error("not authorized to list indexes"),
    { code: 13, codeName: "Unauthorized" },
  );
  const limiter = createLimiter(createFakeMongo({ listIndexesError: mongoError }));
  await assert.rejects(
    limiter.reserveLoginAttempt("index-failure@example.edu"),
    (error) =>
      error.status === 503 &&
      error.failureStage === "LOGIN_LIMITER_INDEX_CHECK_FAILED" &&
      error.cause === mongoError &&
      error.cause.code === 13 &&
      error.cause.codeName === "Unauthorized",
  );
});

test("bucket upsert failures preserve cause and stage", async () => {
  const mongoError = Object.assign(new Error("bucket write denied"), {
    code: 13,
    codeName: "Unauthorized",
  });
  const limiter = createLimiter(createFakeMongo({ upsertError: mongoError }));
  await assert.rejects(
    limiter.reserveLoginAttempt("upsert-failure@example.edu"),
    (error) =>
      error.status === 503 &&
      error.failureStage === "LOGIN_LIMITER_BUCKET_UPSERT_FAILED" &&
      error.cause === mongoError,
  );
});

test("transaction start failures are diagnosed as transaction failures", async () => {
  const mongoError = Object.assign(new Error("session start rejected"), {
    code: 20,
    codeName: "IllegalOperation",
  });
  const limiter = createLimiter(
    createFakeMongo({ startSessionError: mongoError }),
  );
  await assert.rejects(
    limiter.reserveLoginAttempt("session-failure@example.edu"),
    (error) =>
      error.failureStage === "LOGIN_LIMITER_TRANSACTION_FAILED" &&
      error.cause === mongoError &&
      error.cause.codeName === "IllegalOperation",
  );
});

test("transaction permission rejection retains its cause and metadata", async () => {
  const mongoError = Object.assign(
    new Error("not authorized to execute transaction"),
    { code: 13, codeName: "Unauthorized", errorLabels: ["TransientTransactionError"] },
  );
  const limiter = createLimiter(createFakeMongo({ transactionError: mongoError }));
  await assert.rejects(
    limiter.reserveLoginAttempt("transaction-permission@example.edu"),
    (error) =>
      error.failureStage === "LOGIN_LIMITER_TRANSACTION_FAILED" &&
      error.cause === mongoError &&
      error.cause.code === 13 &&
      error.cause.errorLabels.includes("TransientTransactionError"),
  );
});

test("transaction callback failure uses the driver's abort handling", async () => {
  const mongoError = Object.assign(new Error("bucket read failed"), {
    code: 91,
    codeName: "ShutdownInProgress",
  });
  const fake = createFakeMongo({ findOneError: mongoError });
  const limiter = createLimiter(fake);
  await assert.rejects(
    limiter.reserveLoginAttempt("transaction-abort@example.edu"),
    (error) =>
      error.status === 503 &&
      error.failureStage === "LOGIN_LIMITER_TRANSACTION_FAILED" &&
      error.cause === mongoError,
  );
  assert.equal(fake.getAbortCount(), 1);
  assert.equal(fake.getAbortDuringTransactionCount(), 0);
  assert.equal(fake.getEndBeforeTransactionSettledCount(), 0);
});

test("a delayed callback times out but keeps its session until the driver settles", async () => {
  let releaseWrite;
  const replaceOneGate = new Promise((resolve) => {
    releaseWrite = resolve;
  });
  const timers = createFakeTimers();
  const fake = createFakeMongo({ replaceOneGate });
  const limiter = createLimiter(fake, {
    transactionTimeoutMs: 5,
    setTimeoutFn: timers.setTimeout,
    clearTimeoutFn: timers.clearTimeout,
  });
  const pendingRequest = limiter.reserveLoginAttempt(
    "transaction-timeout@example.edu",
  );
  await fake.replaceOneStarted;
  assert.equal(timers.pendingCount(), 1);

  timers.fireAll();
  await assert.rejects(
    pendingRequest,
    (error) =>
      error.status === 503 &&
      error.code === "LOGIN_LIMITER_UNAVAILABLE" &&
      error.failureStage === "LOGIN_LIMITER_TRANSACTION_TIMEOUT" &&
      error.cause.code === "LOGIN_LIMITER_TRANSACTION_TIMEOUT" &&
      error.message === "Login protection is temporarily unavailable" &&
      !`${error.message} ${error.cause.message}`.includes(
        "transaction-timeout@example.edu",
      ),
  );
  assert.equal(fake.getAbortCount(), 0);
  assert.equal(fake.getAbortDuringTransactionCount(), 0);
  assert.equal(fake.getEndSessionCount(), 0);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fake.getEndSessionCount(), 0);
  }

  releaseWrite();
  for (let attempt = 0; attempt < 10 && fake.getEndSessionCount() === 0; attempt += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(fake.getAbortCount(), 1);
  assert.equal(fake.getAbortDuringTransactionCount(), 0);
  assert.equal(fake.getEndSessionCount(), 1);
  assert.equal(fake.getEndBeforeTransactionSettledCount(), 0);
  assert.deepEqual(
    [...fake.documents().values()][0].attempts,
    [],
  );
});

test("a commit completing after the callback deadline returns its actual result", async () => {
  const originalInfo = console.info;
  const timingEntries = [];
  console.info = (...args) => timingEntries.push(args.join(" "));
  let clock = 0;
  let releaseCommit;
  const commitGate = new Promise((resolve) => {
    releaseCommit = resolve;
  });
  const timers = createFakeTimers();
  const fake = createFakeMongo({
    transactionOperation: async (operation, session) => {
      const result = await operation(session);
      await commitGate;
      return result;
    },
  });
  try {
    const limiter = createLimiter(fake, {
      transactionTimeoutMs: 5_000,
      setTimeoutFn: timers.setTimeout,
      clearTimeoutFn: timers.clearTimeout,
      monotonicNow: () => clock,
    });
    const pendingRequest = limiter.reserveLoginAttempt(
      "late-transaction@example.edu",
    );
    await fake.callbackCompleted;
    assert.equal(timers.pendingCount(), 0);
    let requestSettled = false;
    pendingRequest.then(
      () => {
        requestSettled = true;
      },
      () => {
        requestSettled = true;
      },
    );
    await Promise.resolve();
    assert.equal(requestSettled, false);
    assert.equal(fake.getEndSessionCount(), 0);

    clock = 5_001;
    releaseCommit();
    const reservation = await pendingRequest;
    assert.equal(reservation.allowed, true);
    for (let attempt = 0; attempt < 10 && fake.getEndSessionCount() === 0; attempt += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(fake.getEndSessionCount(), 1);
    assert.equal(fake.getEndBeforeTransactionSettledCount(), 0);
    assert.equal(fake.getAbortCount(), 0);
    assert.equal(
      [...fake.documents().values()][0].attempts.length,
      1,
    );

    const completion = timingEntries
      .filter((entry) => entry.startsWith("[login-limiter-timing] "))
      .map((entry) =>
        JSON.parse(entry.slice("[login-limiter-timing] ".length)),
      )
      .find(({ stage }) => stage === "transaction_completion_commit");
    assert.equal(completion.outcome, "success");
  } finally {
    console.info = originalInfo;
  }
});

test("MongoDB commands receive server-side maxTimeMS bounds", async () => {
  const fake = createFakeMongo();
  const limiter = createLimiter(fake, { transactionTimeoutMs: 5_000 });
  const reservation = await limiter.reserveLoginAttempt(
    "command-timeout@example.edu",
  );
  await limiter.releaseLoginAttempt(
    "command-timeout@example.edu",
    reservation.reservationId,
  );

  const commandMaxTimeMS = fake.getCommandMaxTimeMS();
  assert.equal(fake.getTransactionOptions().maxCommitTimeMS, 5_000);
  assert.deepEqual(commandMaxTimeMS.listIndexes, [5_000]);
  assert.ok(commandMaxTimeMS.upsert.every((value) => value === 5_000));
  for (const command of ["findOne", "replaceOne", "deleteOne"]) {
    assert.ok(commandMaxTimeMS[command].length > 0);
    assert.ok(
      commandMaxTimeMS[command].every(
        (value) => Number.isInteger(value) && value > 0 && value <= 5_000,
      ),
      `${command} should have a positive maxTimeMS within the transaction deadline`,
    );
  }
});

test("operation timing diagnostics cover limiter stages without sensitive data", async () => {
  const originalInfo = console.info;
  const entries = [];
  const email = "private.timing@example.edu";
  const secret = "timing-diagnostic-secret";
  const accountId = `account:${createHmac("sha256", secret)
    .update(email)
    .digest("hex")}`;
  let clock = 0;
  console.info = (...args) => entries.push(args.join(" "));
  try {
    const limiter = createLimiter(createFakeMongo(), {
      secretProvider: () => secret,
      monotonicNow: () => ++clock,
    });
    await limiter.reserveLoginAttempt(email);
  } finally {
    console.info = originalInfo;
  }

  const timingEntries = entries
    .filter((entry) => entry.startsWith("[login-limiter-timing] "))
    .map((entry) =>
      JSON.parse(entry.slice("[login-limiter-timing] ".length)),
    );
  const stages = new Set(timingEntries.map(({ stage }) => stage));
  for (const stage of [
    "ttl_index_verification",
    "bucket_upsert",
    "session_creation",
    "transaction_callback",
    "account_bucket_read",
    "account_bucket_write",
    "transaction_completion_commit",
  ]) {
    assert.ok(stages.has(stage), `missing timing stage: ${stage}`);
  }
  assert.ok(timingEntries.every(({ durationMs }) => Number.isFinite(durationMs)));
  const serialized = JSON.stringify(timingEntries);
  assert.equal(serialized.includes(email), false);
  assert.equal(serialized.includes(accountId), false);
  assert.equal(serialized.includes(secret), false);
});

test("limiter diagnostics redact MongoDB URIs and account identifiers", async () => {
  const originalError = console.error;
  const originalUri = process.env.MONGODB_URI;
  const originalSecret = process.env.JWT_SECRET;
  const uri = "mongodb+srv://operator:password@private.example.test/db";
  const secret = "limiter-diagnostic-secret";
  const email = "private.student@example.edu";
  const accountId = `account:${createHmac("sha256", secret)
    .update(email)
    .digest("hex")}`;
  const entries = [];
  process.env.MONGODB_URI = uri;
  process.env.JWT_SECRET = secret;
  console.error = (...args) => entries.push(args);
  try {
    const mongoError = Object.assign(
      new Error(`denied ${uri} for ${email} (${accountId}); secret=${secret}`),
      { code: 13, codeName: "Unauthorized", errorLabels: ["TransientTransactionError"] },
    );
    const limiter = createLimiter(
      createFakeMongo({ listIndexesError: mongoError }),
    );
    await assert.rejects(limiter.reserveLoginAttempt(email));
  } finally {
    console.error = originalError;
    if (originalUri === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = originalUri;
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  }
  const serialized = JSON.stringify(entries);
  assert.match(serialized, /LOGIN_LIMITER_INDEX_CHECK_FAILED/);
  assert.match(serialized, /Unauthorized/);
  assert.equal(serialized.includes(uri), false);
  assert.equal(serialized.includes("password"), false);
  assert.equal(serialized.includes(email), false);
  assert.equal(serialized.includes(accountId), false);
  assert.equal(serialized.includes(secret), false);
});

test("single-instance login limiting succeeds without Redis configuration", async () => {
  const previousMode = process.env.SOCKET_IO_MODE;
  const previousRedisUrl = process.env.REDIS_URL;
  const previousSocketRedisUrl = process.env.SOCKET_IO_REDIS_URL;
  process.env.SOCKET_IO_MODE = "single-instance";
  delete process.env.REDIS_URL;
  delete process.env.SOCKET_IO_REDIS_URL;
  try {
    const limiter = createLimiter(createFakeMongo());
    const result = await limiter.reserveLoginAttempt("no-redis@example.edu");
    assert.equal(result.allowed, true);
    assert.equal(result.source, "account");
  } finally {
    if (previousMode === undefined) delete process.env.SOCKET_IO_MODE;
    else process.env.SOCKET_IO_MODE = previousMode;
    if (previousRedisUrl === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = previousRedisUrl;
    if (previousSocketRedisUrl === undefined) {
      delete process.env.SOCKET_IO_REDIS_URL;
    } else {
      process.env.SOCKET_IO_REDIS_URL = previousSocketRedisUrl;
    }
  }
});

test("pending reservations expire and report the correct retry delay", async () => {
  let timestamp = 10_000;
  const fake = createFakeMongo();
  const limiter = createLoginAttemptLimiter({
    mongoose: fake.mongo,
    collection: fake.collection,
    secretProvider: () => "unit-test-only-stable-secret",
    now: () => timestamp,
    windowMs: 10_000,
    accountLimit: 1,
    pendingReservationTtlMs: 1_000,
    transactionTimeoutMs: 100,
  });
  const first = await limiter.reserveLoginAttempt("pending@example.edu", {
    ip: "192.0.2.1",
  });
  assert.equal(first.allowed, true);
  const blocked = await limiter.reserveLoginAttempt("pending@example.edu", {
    ip: "192.0.2.1",
  });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfter, 1);
  timestamp += 1_001;
  const afterPendingExpiry = await limiter.reserveLoginAttempt(
    "pending@example.edu",
    { ip: "192.0.2.1" },
  );
  assert.equal(afterPendingExpiry.allowed, true);
});

test("failed attempts expire at the configured account window", async () => {
  let timestamp = 20_000;
  const fake = createFakeMongo();
  const limiter = createLoginAttemptLimiter({
    mongoose: fake.mongo,
    collection: fake.collection,
    secretProvider: () => "unit-test-only-stable-secret",
    now: () => timestamp,
    windowMs: 1_000,
    accountLimit: 1,
    pendingReservationTtlMs: 200,
    transactionTimeoutMs: 100,
  });
  const failed = await limiter.reserveLoginAttempt("failed@example.edu", {
    ip: "192.0.2.1",
  });
  await limiter.markLoginAttemptFailed(
    "failed@example.edu",
    failed.reservationId,
    "192.0.2.1",
  );
  timestamp += 1_001;
  const afterFailureExpiry = await limiter.reserveLoginAttempt(
    "failed@example.edu",
    { ip: "192.0.2.2" },
  );
  assert.equal(afterFailureExpiry.allowed, true);
});
