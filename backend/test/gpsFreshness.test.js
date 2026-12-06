"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  getGpsOfflineThresholdMs,
  isGpsLocationFresh,
} = require("../src/utils/gpsFreshness");

test("GPS locations are only fresh while their last successful update is recent", () => {
  const now = Date.now();
  const recent = {
    latitude: 11,
    longitude: 78,
    is_online: true,
    lastSuccessfulGpsUpdate: new Date(now - 1000),
  };
  assert.equal(isGpsLocationFresh(recent, now, 3000), true);
  assert.equal(
    isGpsLocationFresh(
      { ...recent, lastSuccessfulGpsUpdate: new Date(now - 4000) },
      now,
      3000,
    ),
    false,
  );
  assert.equal(
    isGpsLocationFresh(
      { ...recent, lastSuccessfulGpsUpdate: new Date(now + 1000) },
      now,
      3000,
    ),
    false,
  );
});

test("GPS freshness uses the existing offline threshold with a safe default", () => {
  assert.equal(getGpsOfflineThresholdMs({ GPS_OFFLINE_THRESHOLD_MS: "45000" }), 45000);
  assert.equal(getGpsOfflineThresholdMs({ GPS_OFFLINE_THRESHOLD_MS: "invalid" }), 180000);
});
