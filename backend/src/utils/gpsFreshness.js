"use strict";

const DEFAULT_GPS_OFFLINE_THRESHOLD_MS = 3 * 60 * 1000;

function getGpsOfflineThresholdMs(env = process.env) {
  const configured = Number(env.GPS_OFFLINE_THRESHOLD_MS);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_GPS_OFFLINE_THRESHOLD_MS;
}

function isGpsLocationFresh(
  location,
  now = Date.now(),
  thresholdMs = getGpsOfflineThresholdMs(),
) {
  if (
    location?.is_online !== true ||
    !Number.isFinite(location.latitude) ||
    location.latitude < -90 ||
    location.latitude > 90 ||
    !Number.isFinite(location.longitude) ||
    location.longitude < -180 ||
    location.longitude > 180
  ) {
    return false;
  }

  const lastSuccessfulUpdate =
    location.lastSuccessfulGpsUpdate instanceof Date
      ? location.lastSuccessfulGpsUpdate.getTime()
      : Date.parse(location.lastSuccessfulGpsUpdate);
  const ageMs = now - lastSuccessfulUpdate;
  return Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= thresholdMs;
}

module.exports = {
  DEFAULT_GPS_OFFLINE_THRESHOLD_MS,
  getGpsOfflineThresholdMs,
  isGpsLocationFresh,
};
