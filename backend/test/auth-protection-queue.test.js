"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  createWorkLimiter,
  readIntegerEnv,
} = require("../src/utils/authProtection");

test("work limiter bounds concurrent and queued operations", async () => {
  const limiter = createWorkLimiter({
    limiterId: "auth-operation",
    maxActive: 1,
    maxQueued: 1,
    maxWaitMs: 1000,
  });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const first = limiter.run(() => gate);
  const second = limiter.run(async () => "queued");

  assert.deepEqual(limiter.getStatus(), { active: 1, queued: 1 });
  await assert.rejects(
    limiter.run(async () => "overflow"),
    (error) => {
      assert.equal(error.status, 503);
      assert.equal(error.code, "AUTH_BUSY");
      assert.equal(
        Object.keys(error).includes("limiterDiagnostic"),
        false,
      );
      assert.deepEqual(error.limiterDiagnostic, {
        limiterId: "auth-operation",
        rejectionReason: "queue_full",
        maxActive: 1,
        maxQueued: 1,
        activeAtRejection: 1,
        queuedAtRejection: 1,
      });
      return true;
    },
  );
  release("active");
  assert.equal(await first, "active");
  assert.equal(await second, "queued");
  assert.deepEqual(limiter.getStatus(), { active: 0, queued: 0 });
});

test("password-check limiter queue-full rejection identifies the limiter and limits", async () => {
  const limiter = createWorkLimiter({
    limiterId: "password-check",
    maxActive: 1,
    maxQueued: 1,
    maxWaitMs: 1000,
  });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const active = limiter.run(() => gate);
  const queued = limiter.run(async () => "queued");

  await assert.rejects(
    limiter.run(async () => "overflow"),
    (error) => {
      assert.equal(error.status, 503);
      assert.equal(error.code, "AUTH_BUSY");
      assert.deepEqual(error.limiterDiagnostic, {
        limiterId: "password-check",
        rejectionReason: "queue_full",
        maxActive: 1,
        maxQueued: 1,
        activeAtRejection: 1,
        queuedAtRejection: 1,
      });
      return true;
    },
  );
  release("complete");
  await Promise.all([active, queued]);
});

test("queue-timeout diagnostics identify both authentication limiters", async () => {
  for (const limiterId of ["auth-operation", "password-check"]) {
    let expireQueuedTask;
    const limiter = createWorkLimiter({
      limiterId,
      maxActive: 1,
      maxQueued: 1,
      maxWaitMs: 1000,
      setTimeoutFn(callback) {
        expireQueuedTask = callback;
        return 1;
      },
      clearTimeoutFn() {},
    });
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const active = limiter.run(() => gate);
    const queued = limiter.run(async () => "must not run");
    const rejected = assert.rejects(queued, (error) => {
      assert.equal(error.status, 503);
      assert.equal(error.code, "AUTH_BUSY");
      assert.deepEqual(error.limiterDiagnostic, {
        limiterId,
        rejectionReason: "queue_timeout",
        maxActive: 1,
        maxQueued: 1,
        activeAtRejection: 1,
        queuedAtRejection: 1,
      });
      return true;
    });

    expireQueuedTask();
    await rejected;
    assert.deepEqual(limiter.getStatus(), { active: 1, queued: 0 });
    release("complete");
    assert.equal(await active, "complete");
  }
});

test("queue configuration rejects invalid, non-integer, and out-of-range values", () => {
  const original = process.env.TEST_QUEUE_LIMIT;
  try {
    delete process.env.TEST_QUEUE_LIMIT;
    assert.equal(readIntegerEnv("TEST_QUEUE_LIMIT", 4, { max: 8 }), 4);
    process.env.TEST_QUEUE_LIMIT = "0";
    assert.throws(
      () => readIntegerEnv("TEST_QUEUE_LIMIT", 4, { max: 8 }),
      /between 1 and 8/,
    );
    process.env.TEST_QUEUE_LIMIT = "1.5";
    assert.throws(
      () => readIntegerEnv("TEST_QUEUE_LIMIT", 4, { max: 8 }),
      /must be an integer/,
    );
    process.env.TEST_QUEUE_LIMIT = "9";
    assert.throws(
      () => readIntegerEnv("TEST_QUEUE_LIMIT", 4, { max: 8 }),
      /between 1 and 8/,
    );
  } finally {
    if (original === undefined) delete process.env.TEST_QUEUE_LIMIT;
    else process.env.TEST_QUEUE_LIMIT = original;
  }
});
