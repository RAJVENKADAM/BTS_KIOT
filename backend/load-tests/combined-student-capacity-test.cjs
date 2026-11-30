"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { io } = require("socket.io-client");
const {
  SOCKET_RECONNECTION_ATTEMPTS,
  SOCKET_RECONNECTION_DELAY_MS,
  SOCKET_RECONNECTION_MAX_DELAY_MS,
  SOCKET_RECONNECTION_RANDOMIZATION_FACTOR,
} = require(path.resolve(
  __dirname,
  "..",
  "..",
  "frontend",
  "src",
  "utils",
  "socketConnectionPolicy.cjs",
));
const {
  MAX_HOLD_MS,
  MAX_RECONNECTION_ATTEMPTS,
  MAX_REQUEST_TIMEOUT_MS,
  MAX_TEST_DURATION_MS,
  cleanupSockets,
  summarizeLatencies,
  validateAccounts,
  validateCapacityLimits,
  validatePositiveSafeInteger,
  validateTarget,
} = require("./capacity-test-core.cjs");

const ACCOUNT_FILE = path.join(__dirname, "accounts.json");
const REPORTS_DIR = path.join(__dirname, "reports");
const CLIENTS = 150;
const RAMP_MS = 60_000;
const HOLD_MS = 60 * 60 * 1000;
const HTTP_INTERVAL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const LOGIN_REQUEST_TIMEOUT_MS = MAX_REQUEST_TIMEOUT_MS;
const AUTH_BUSY_RETRY_LIMIT = 3;
const AUTH_BUSY_RETRY_JITTER_MS = 250;
const LOGIN_SEQUENCE_DEADLINE_MS = 120_000;
const SOCKET_TIMEOUT_MS = 30_000;
const GPS_EVENT_TIMEOUT_MS = 120_000;
const CONTROLLED_RECONNECT_PERCENT = 5;
const CONTROLLED_RECONNECT_COUNT = Math.ceil(
  (CLIENTS * CONTROLLED_RECONNECT_PERCENT) / 100,
);
const CONTROLLED_RECONNECT_START_MS = 10 * 60 * 1000;
const CONTROLLED_RECONNECT_SPREAD_MS = 60_000;
const CONTROLLED_RECONNECT_PAUSE_MS = 1_000;
const MONITOR_INTERVAL_MS = 5_000;
const DEFAULT_PROFILE_NAME = "DEFAULT_150_60_MINUTES";
const SMOKE_PROFILE_NAME = "SMOKE_20_2_MINUTES";
const PROFILES = Object.freeze({
  [DEFAULT_PROFILE_NAME]: Object.freeze({
    name: DEFAULT_PROFILE_NAME,
    clients: CLIENTS,
    rampMs: RAMP_MS,
    holdMs: HOLD_MS,
    controlledReconnectCount: CONTROLLED_RECONNECT_COUNT,
    controlledReconnectStartMs: CONTROLLED_RECONNECT_START_MS,
    controlledReconnectSpreadMs: CONTROLLED_RECONNECT_SPREAD_MS,
  }),
  [SMOKE_PROFILE_NAME]: Object.freeze({
    name: SMOKE_PROFILE_NAME,
    clients: 20,
    rampMs: 10_000,
    holdMs: 2 * 60 * 1000,
    controlledReconnectCount: Math.ceil(
      (20 * CONTROLLED_RECONNECT_PERCENT) / 100,
    ),
    controlledReconnectStartMs: 30_000,
    controlledReconnectSpreadMs: CONTROLLED_RECONNECT_SPREAD_MS,
  }),
});
const SOCKET_POLICY = {
  attempts: Math.min(
    SOCKET_RECONNECTION_ATTEMPTS,
    MAX_RECONNECTION_ATTEMPTS,
  ),
  delayMs: SOCKET_RECONNECTION_DELAY_MS,
  maxDelayMs: SOCKET_RECONNECTION_MAX_DELAY_MS,
  randomizationFactor: SOCKET_RECONNECTION_RANDOMIZATION_FACTOR,
};
const READ_ENDPOINTS = Object.freeze([
  "my-assignment",
  "routes",
  "location",
]);
const SAFE_LOGIN_RESPONSE_CODES = new Set([
  "INVALID_CREDENTIALS",
  "LOGIN_RATE_LIMITED",
  "ACCOUNT_DELETED",
  "ACCOUNT_DEACTIVATED",
  "AUTH_BUSY",
  "LOGIN_LIMITER_UNAVAILABLE",
  "INTERNAL_SERVER_ERROR",
]);
const SAFE_LOGIN_RESPONSE_ERRORS = new Set([
  "Email and password are required",
  "Too many login attempts. Please wait before trying again.",
  "Invalid credentials",
  "Account has been deleted. Credentials are invalid.",
  "Account deactivated. Contact admin.",
  "Authentication service is busy. Please try again shortly.",
  "Internal server error",
]);
const SAFE_TRANSPORT_ERROR_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

function resolveRunConfig(env = process.env) {
  const baseUrl = validateTarget(
    env.BTMS_CAPACITY_BASE_URL || "http://127.0.0.1:5000",
    env,
  );
  const profileName =
    env.BTMS_CAPACITY_PROFILE === undefined
      ? DEFAULT_PROFILE_NAME
      : env.BTMS_CAPACITY_PROFILE;
  const profile = PROFILES[profileName];
  if (!profile) {
    throw new Error(
      `Unknown BTMS_CAPACITY_PROFILE. Choose ${Object.keys(PROFILES).join(" or ")}.`,
    );
  }
  const totalDurationMs =
    profile.rampMs +
    profile.holdMs +
    LOGIN_REQUEST_TIMEOUT_MS +
    REQUEST_TIMEOUT_MS +
    SOCKET_TIMEOUT_MS +
    GPS_EVENT_TIMEOUT_MS +
    profile.controlledReconnectCount *
      (CONTROLLED_RECONNECT_PAUSE_MS + SOCKET_TIMEOUT_MS);

  validateCapacityLimits({
    clients: profile.clients,
    rampMs: profile.rampMs,
    holdMs: profile.holdMs,
    requestTimeoutMs: Math.max(
      LOGIN_REQUEST_TIMEOUT_MS,
      REQUEST_TIMEOUT_MS,
    ),
    reconnectionAttempts: SOCKET_POLICY.attempts,
    totalDurationMs,
  });
  validatePositiveSafeInteger(
    SOCKET_TIMEOUT_MS,
    "Socket timeout",
    MAX_REQUEST_TIMEOUT_MS,
  );
  validatePositiveSafeInteger(
    LOGIN_REQUEST_TIMEOUT_MS,
    "Login request timeout",
    MAX_REQUEST_TIMEOUT_MS,
  );
  validatePositiveSafeInteger(
    GPS_EVENT_TIMEOUT_MS,
    "GPS event timeout",
    MAX_REQUEST_TIMEOUT_MS,
  );
  validatePositiveSafeInteger(
    totalDurationMs,
    "Total test duration",
    MAX_TEST_DURATION_MS,
  );

  return {
    baseUrl,
    profile: profile.name,
    clients: profile.clients,
    rampMs: profile.rampMs,
    holdMs: profile.holdMs,
    httpIntervalMs: HTTP_INTERVAL_MS,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    loginTimeoutMs: LOGIN_REQUEST_TIMEOUT_MS,
    loginSequenceDeadlineMs: LOGIN_SEQUENCE_DEADLINE_MS,
    authBusyRetryLimit: AUTH_BUSY_RETRY_LIMIT,
    authBusyRetryJitterMs: AUTH_BUSY_RETRY_JITTER_MS,
    socketTimeoutMs: SOCKET_TIMEOUT_MS,
    gpsEventTimeoutMs: GPS_EVENT_TIMEOUT_MS,
    controlledReconnectCount: profile.controlledReconnectCount,
    controlledReconnectStartMs: profile.controlledReconnectStartMs,
    controlledReconnectSpreadMs: profile.controlledReconnectSpreadMs,
    controlledReconnectPauseMs: CONTROLLED_RECONNECT_PAUSE_MS,
    monitorIntervalMs: MONITOR_INTERVAL_MS,
    reconnectionAttempts: SOCKET_POLICY.attempts,
  };
}

function readAccounts(filePath = ACCOUNT_FILE) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    throw new Error(
      "Could not read the local load-tests/accounts.json fixture; no credentials were displayed.",
    );
  }
  return validateAccounts(parsed?.accounts);
}

function selectUniqueAccounts(accounts, count = CLIENTS) {
  validateAccounts(accounts);
  if (
    !Number.isSafeInteger(count) ||
    !Object.values(PROFILES).some((profile) => profile.clients === count)
  ) {
    throw new Error(
      `The combined test requires a supported profile with ${Object.values(PROFILES)
        .map((profile) => profile.clients)
        .join(" or ")} unique accounts.`,
    );
  }
  if (accounts.length < count) {
    throw new Error(
      `The combined test requires ${count} unique accounts; only ${accounts.length} are available.`,
    );
  }
  const selected = accounts.slice(0, count);
  if (
    new Set(
      selected.map((account) => account.email.trim().toLowerCase()),
    ).size !== count
  ) {
    throw new Error("Account reuse detected. Combined test aborted.");
  }
  return selected;
}

function isValidAssignment(snapshot) {
  return (
    snapshot?.success === true &&
    snapshot?.assignmentStatus === "assigned" &&
    typeof snapshot.busNo === "string" &&
    snapshot.busNo.trim().length > 0
  );
}

function isPublisherLocationEvent(payload) {
  const providerTimestamp = Date.parse(payload?.providerTimestamp || "");
  const version = payload?.locationVersion;
  return (
    typeof payload?.eventId === "string" &&
    payload.eventId.length > 0 &&
    (typeof version === "string" ||
      (typeof version === "number" && Number.isFinite(version))) &&
    Number.isFinite(providerTimestamp) &&
    typeof payload?.is_online === "boolean"
  );
}

function isGpsPublisherEvent(payload) {
  return (
    isPublisherLocationEvent(payload) &&
    payload.is_online === true &&
    Number.isFinite(payload.latitude) &&
    payload.latitude >= -90 &&
    payload.latitude <= 90 &&
    Number.isFinite(payload.longitude) &&
    payload.longitude >= -180 &&
    payload.longitude <= 180
  );
}

function readEndpointFor(clientIndex, cycle, busNo) {
  const endpoint = READ_ENDPOINTS[(clientIndex + cycle) % READ_ENDPOINTS.length];
  if (endpoint === "my-assignment") {
    return { endpoint, route: "/api/bus/my-assignment" };
  }
  const encodedBus = encodeURIComponent(busNo);
  return {
    endpoint,
    route: `/api/bus/${endpoint}/${encodedBus}`,
  };
}

function sleep(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(new Error("Test stopped."));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(new Error("Test stopped."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchWithTimeout(
  url,
  options,
  timeoutMs,
  parentSignal,
  fetchImpl,
  captureErrorBody = false,
) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const abortFromParent = () => controller.abort();
  if (parentSignal?.aborted) abortFromParent();
  parentSignal?.addEventListener("abort", abortFromParent, { once: true });
  try {
    const response = await fetchImpl(url, {
      ...options,
      signal: controller.signal,
    });
    let responseBodyTextPromise = null;
    if (
      captureErrorBody &&
      !response.ok &&
      typeof response.clone === "function"
    ) {
      try {
        responseBodyTextPromise = Promise.resolve(
          response.clone().text(),
        ).catch(() => null);
      } catch {
        responseBodyTextPromise = Promise.resolve(null);
      }
    }
    const data = await parseResponse(response);
    const responseBodyText = responseBodyTextPromise
      ? await responseBodyTextPromise
      : null;
    if (timedOut) throw createRequestTimeoutError();
    return { response, data, responseBodyText };
  } catch (error) {
    if (timedOut && error?.name !== "TimeoutError") {
      throw createRequestTimeoutError();
    }
    throw error;
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", abortFromParent);
  }
}

function createRequestTimeoutError() {
  const error = new Error("Request timed out.");
  error.name = "TimeoutError";
  return error;
}

async function parseResponse(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function createMetrics() {
  return {
    loginAttempts: 0,
    initialLoginRequests: 0,
    totalLoginHttpRequests: 0,
    authBusyResponses: 0,
    authBusyRetries: 0,
    authBusyDetails: [],
    studentsExhaustedRetries: 0,
    successfulLoginResponses: 0,
    loginFailures: 0,
    loginFailureDetails: [],
    loginCancellations: 0,
    loginCancellationDetails: [],
    loginSequenceCancellations: 0,
    loginCompletionDurations: [],
    httpRequests: 0,
    httpFailures: 0,
    httpCancellations: 0,
    httpFailureDetails: [],
    httpLatencies: [],
    socketConnections: 0,
    socketConnectionFailures: 0,
    unexpectedDisconnections: 0,
    controlledDisconnects: 0,
    controlledReconnects: 0,
    controlledReconnectFailures: 0,
    assignmentConfirmations: 0,
    invalidAssignments: 0,
    receivedPublisherLocationEvents: 0,
    receivedGpsPublisherEvents: 0,
    invalidLocationEvents: 0,
    clientsWithGpsEvents: 0,
  };
}

function sanitizeLoginHttpFailure(status, body) {
  const responseCode = SAFE_LOGIN_RESPONSE_CODES.has(body?.code)
    ? body.code
    : null;
  const responseError = SAFE_LOGIN_RESPONSE_ERRORS.has(body?.error)
    ? body.error
    : "Unrecognized login error response";
  let failureType = "http_error";
  if (status === 429 || responseCode === "LOGIN_RATE_LIMITED") {
    failureType = "rate_limit";
  } else if (status === 401) {
    failureType = "account_or_credential";
  } else if (status === 408 || status === 504) {
    failureType = "timeout";
  } else if (status >= 500) {
    failureType = "backend_or_database_error";
  }

  const retryAfter = Number(body?.retryAfter);
  return {
    httpStatus: status,
    failureType,
    responseCode,
    responseError,
    retryAfterSeconds:
      (responseCode === "LOGIN_RATE_LIMITED" ||
        responseCode === "AUTH_BUSY") &&
      Number.isSafeInteger(retryAfter) &&
      retryAfter > 0 &&
      retryAfter <= 3600
        ? retryAfter
        : null,
    limitScope:
      responseCode === "LOGIN_RATE_LIMITED" &&
      ["account", "ip"].includes(body?.limitScope)
        ? body.limitScope
        : null,
  };
}

function getRetryAfterMs(response, body, nowMs) {
  const headers = response?.headers;
  const header =
    typeof headers?.get === "function"
      ? headers.get("Retry-After")
      : headers?.["Retry-After"] || headers?.["retry-after"];
  if (typeof header === "string" && header.trim()) {
    const seconds = Number(header);
    if (/^\d+$/.test(header.trim()) && Number.isFinite(seconds)) {
      return Math.min(86_400_000, Math.ceil(seconds * 1000));
    }
    const retryAt = Date.parse(header);
    if (Number.isFinite(retryAt)) {
      return Math.min(86_400_000, Math.max(0, retryAt - nowMs));
    }
  }
  const bodyRetryAfter = sanitizeLoginHttpFailure(503, body).retryAfterSeconds;
  return (bodyRetryAfter ?? 2) * 1000;
}

function getBoundedJitterMs(random, maximumMs) {
  const sample = Number(random());
  if (!Number.isFinite(sample)) return 0;
  const boundedSample = Math.max(0, Math.min(1 - Number.EPSILON, sample));
  return Math.floor(boundedSample * (maximumMs + 1));
}

function sanitizeLoginTransportFailure(error, { cancelledByRun = false } = {}) {
  const errorName = ["AbortError", "TimeoutError", "TypeError"].includes(
    error?.name,
  )
    ? error.name
    : "Other";
  const rawCode = error?.cause?.code || error?.code;
  const errorCode = SAFE_TRANSPORT_ERROR_CODES.has(rawCode)
    ? rawCode
    : null;
  return {
    httpStatus: null,
    failureType: cancelledByRun
      ? "cancelled_by_run_stop"
      : errorName === "AbortError" || errorName === "TimeoutError"
        ? "timeout"
        : "network_error",
    errorName,
    errorCode,
  };
}

function recordLoginFailure(metrics, clientLabel, details) {
  metrics.loginFailures += 1;
  metrics.loginFailureDetails.push({
    client: clientLabel,
    ...details,
  });
}

function recordLoginCancellation(metrics, clientLabel, details) {
  metrics.loginCancellations += 1;
  metrics.loginCancellationDetails.push({
    client: clientLabel,
    ...details,
  });
}

function recordLoginSequenceCancellation(
  metrics,
  clientLabel,
  cancelledDuring,
) {
  metrics.loginSequenceCancellations += 1;
  metrics.loginCancellationDetails.push({
    client: clientLabel,
    httpStatus: null,
    failureType: "cancelled_by_run_stop",
    errorName: "AbortError",
    errorCode: null,
    cancelledDuring,
  });
}

function throwIfLoginCancelled(signal, metrics, clientLabel, httpStatus = null) {
  if (!signal.aborted) return;
  recordLoginCancellation(metrics, clientLabel, {
    httpStatus,
    failureType: "cancelled_by_run_stop",
    errorName: "AbortError",
    errorCode: null,
    cancelledDuring: "response_acceptance",
  });
  const error = new Error("Login response discarded after test cancellation.");
  error.name = "AbortError";
  throw error;
}

function createSession({
  clientLabel,
  token,
  ioFactory,
  config,
  metrics,
  sessions,
  requestStop,
}) {
  const socket = ioFactory(config.baseUrl, {
    autoConnect: false,
    forceNew: true,
    path: "/socket.io",
    transports: ["websocket"],
    auth: { token },
    reconnection: true,
    reconnectionAttempts: config.reconnectionAttempts,
    reconnectionDelay: SOCKET_POLICY.delayMs,
    reconnectionDelayMax: SOCKET_POLICY.maxDelayMs,
    randomizationFactor: SOCKET_POLICY.randomizationFactor,
    timeout: config.socketTimeoutMs,
  });
  const session = {
    clientLabel,
    token,
    socket,
    assignment: null,
    connectionCount: 0,
    locationEvents: 0,
    firstGpsEventAt: null,
    reconnectInProgress: false,
    intentionalCleanup: false,
    readRequests: 0,
  };
  sessions.push(session);

  socket.on("connect", () => {
    session.connectionCount += 1;
    metrics.socketConnections += 1;
  });
  socket.on("connect_error", () => {
    metrics.socketConnectionFailures += 1;
  });
  socket.on("assigned-bus-update", (snapshot) => {
    if (!isValidAssignment(snapshot)) {
      metrics.invalidAssignments += 1;
      return;
    }
    session.assignment = snapshot;
    metrics.assignmentConfirmations += 1;
  });
  socket.on("locationUpdate", (payload) => {
    if (!isPublisherLocationEvent(payload)) {
      metrics.invalidLocationEvents += 1;
      return;
    }
    metrics.receivedPublisherLocationEvents += 1;
    if (!payload.is_online) return;
    if (!isGpsPublisherEvent(payload)) {
      metrics.invalidLocationEvents += 1;
      return;
    }
    if (session.locationEvents === 0) metrics.clientsWithGpsEvents += 1;
    session.locationEvents += 1;
    session.firstGpsEventAt ||= Date.now();
    metrics.receivedGpsPublisherEvents += 1;
  });
  socket.on("disconnect", (reason) => {
    if (session.intentionalCleanup) return;
    if (session.reconnectInProgress && reason === "io client disconnect") {
      metrics.controlledDisconnects += 1;
      return;
    }
    metrics.unexpectedDisconnections += 1;
    requestStop(`Unexpected Socket.IO disconnection for ${clientLabel}.`);
  });
  socket.io.on("reconnect_failed", () => {
    metrics.socketConnectionFailures += 1;
    requestStop(`Socket.IO reconnection failed for ${clientLabel}.`);
  });
  return session;
}

function waitForAssignment(session, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    let connected = session.socket.connected;
    let settled = false;
    const timeout = setTimeout(
      () => finish(new Error("Socket connection or assignment timed out.")),
      timeoutMs,
    );
    const onConnect = () => {
      connected = true;
    };
    const onAssignment = (snapshot) => {
      if (!connected) return;
      if (!isValidAssignment(snapshot)) {
        finish(new Error("Student did not receive a valid assigned-bus confirmation."));
      } else {
        finish(null, snapshot);
      }
    };
    const onConnectError = () =>
      finish(new Error("Socket.IO connection failed."));
    const onAbort = () => finish(new Error("Test stopped."));

    function finish(error, snapshot) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      session.socket.off("connect", onConnect);
      session.socket.off("assigned-bus-update", onAssignment);
      session.socket.off("connect_error", onConnectError);
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve(snapshot);
    }

    session.socket.on("connect", onConnect);
    session.socket.on("assigned-bus-update", onAssignment);
    session.socket.once("connect_error", onConnectError);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function startClient({
  account,
  index,
  config,
  metrics,
  sessions,
  fetchImpl,
  ioFactory,
  signal,
  requestStop,
  clock,
  random,
  retryWait,
  rampWait,
}) {
  const clientLabel = `student-${String(index + 1).padStart(3, "0")}`;
  await rampWait(
    Math.floor((index * config.rampMs) / config.clients),
    signal,
  );
  if (signal.aborted) {
    recordLoginSequenceCancellation(
      metrics,
      clientLabel,
      "before_initial_request",
    );
    throw new Error(`Login sequence cancelled for ${clientLabel}.`);
  }

  const loginSequenceStartedAt = clock();
  const loginDeadline =
    loginSequenceStartedAt + config.loginSequenceDeadlineMs;
  metrics.initialLoginRequests += 1;
  let retriesUsed = 0;
  let isRetry = false;
  let login;
  let acceptedLoginStatus = null;
  const failLogin = (details, reason) => {
    recordLoginFailure(metrics, clientLabel, details);
    const failure = new Error(reason);
    requestStop(reason, failure);
    throw failure;
  };

  while (!login) {
    if (signal.aborted) {
      recordLoginSequenceCancellation(
        metrics,
        clientLabel,
        "before_retry_request",
      );
      throw new Error(`Login sequence cancelled for ${clientLabel}.`);
    }

    const remainingMs = loginDeadline - clock();
    if (remainingMs <= 0) {
      if (retriesUsed > 0) metrics.studentsExhaustedRetries += 1;
      failLogin(
        {
          httpStatus: null,
          failureType: "login_sequence_deadline_exceeded",
          responseCode: null,
          responseError: null,
          attempts: retriesUsed + 1,
        },
        `Login sequence deadline exceeded for ${clientLabel}.`,
      );
    }

    if (isRetry) metrics.authBusyRetries += 1;
    metrics.loginAttempts += 1;
    metrics.totalLoginHttpRequests += 1;
    let loginResult;
    try {
      loginResult = await fetchWithTimeout(
        `${config.baseUrl}/api/auth/login`,
        {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            email: account.email.trim(),
            password: account.password,
          }),
        },
        Math.max(1, Math.min(config.loginTimeoutMs, Math.floor(remainingMs))),
        signal,
        fetchImpl,
      );
    } catch (error) {
      const cancelledByRun =
        signal.aborted && error?.name !== "TimeoutError";
      const details = sanitizeLoginTransportFailure(error, {
        cancelledByRun,
      });
      if (cancelledByRun) {
        recordLoginCancellation(metrics, clientLabel, {
          ...details,
          attempt: metrics.loginAttempts,
          cancelledDuring: "login_request",
        });
        throw new Error(`Login request cancelled for ${clientLabel}.`);
      }
      failLogin(
        {
          ...details,
          attempt: metrics.loginAttempts,
        },
        `Login request failed for ${clientLabel} (${details.failureType}).`,
      );
    }

    throwIfLoginCancelled(
      signal,
      metrics,
      clientLabel,
      loginResult.response.status,
    );
    const loginResponse = loginResult.response;
    const loginBody = loginResult.data;
    if (!loginResponse.ok) {
      if (
        loginResponse.status === 503 &&
        loginBody?.code === "AUTH_BUSY"
      ) {
        metrics.authBusyResponses += 1;
        const retryAfterMs = getRetryAfterMs(
          loginResponse,
          loginBody,
          clock(),
        );
        const retryAllowed =
          retriesUsed < config.authBusyRetryLimit;
        const jitterMs = retryAllowed
          ? getBoundedJitterMs(random, config.authBusyRetryJitterMs)
          : 0;
        const retryDelayMs = retryAfterMs + jitterMs;
        const retryEvent = {
          client: clientLabel,
          responseNumber: retriesUsed + 1,
          httpStatus: 503,
          retryAfterMs,
          jitterMs,
          retryDelayMs,
        };

        if (!retryAllowed) {
          metrics.studentsExhaustedRetries += 1;
          metrics.authBusyDetails.push({
            ...retryEvent,
            decision: "retry_limit_exhausted",
          });
          const details = sanitizeLoginHttpFailure(503, loginBody);
          failLogin(
            {
              ...details,
              failureType: "auth_busy_retries_exhausted",
              authBusyResponsesForClient: retriesUsed + 1,
              retriesUsed,
            },
            `Login AUTH_BUSY retry limit exhausted for ${clientLabel}.`,
          );
        }

        if (clock() + retryDelayMs >= loginDeadline) {
          metrics.studentsExhaustedRetries += 1;
          metrics.authBusyDetails.push({
            ...retryEvent,
            decision: "login_deadline_exhausted",
          });
          const details = sanitizeLoginHttpFailure(503, loginBody);
          failLogin(
            {
              ...details,
              failureType: "auth_busy_deadline_exhausted",
              authBusyResponsesForClient: retriesUsed + 1,
              retriesUsed,
            },
            `Login AUTH_BUSY retry deadline exceeded for ${clientLabel}.`,
          );
        }

        try {
          await retryWait(retryDelayMs, signal);
        } catch (error) {
          if (signal.aborted) {
            metrics.authBusyDetails.push({
              ...retryEvent,
              decision: "cancelled_during_retry_delay",
            });
            recordLoginSequenceCancellation(
              metrics,
              clientLabel,
              "retry_delay",
            );
            throw new Error(
              `Login retry delay cancelled for ${clientLabel}.`,
            );
          }
          failLogin(
            {
              httpStatus: null,
              failureType: "retry_delay_error",
              errorName: error?.name || "Error",
              errorCode: null,
              attempt: metrics.loginAttempts,
            },
            `Login retry delay failed for ${clientLabel}.`,
          );
        }
        if (signal.aborted) {
          metrics.authBusyDetails.push({
            ...retryEvent,
            decision: "cancelled_during_retry_delay",
          });
          recordLoginSequenceCancellation(metrics, clientLabel, "retry_delay");
          throw new Error(`Login retry delay cancelled for ${clientLabel}.`);
        }
        if (clock() >= loginDeadline) {
          metrics.studentsExhaustedRetries += 1;
          metrics.authBusyDetails.push({
            ...retryEvent,
            decision: "login_deadline_exhausted_after_wait",
          });
          const details = sanitizeLoginHttpFailure(503, loginBody);
          failLogin(
            {
              ...details,
              failureType: "auth_busy_deadline_exhausted",
              authBusyResponsesForClient: retriesUsed + 1,
              retriesUsed,
            },
            `Login AUTH_BUSY retry deadline exceeded for ${clientLabel}.`,
          );
        }

        retriesUsed += 1;
        metrics.authBusyDetails.push({
          ...retryEvent,
          decision: "retry_issued",
        });
        isRetry = true;
        continue;
      }

      const details = sanitizeLoginHttpFailure(
        loginResponse.status,
        loginBody,
      );
      failLogin(
        {
          ...details,
          attempt: metrics.loginAttempts,
        },
        `Login HTTP ${loginResponse.status} for ${clientLabel} (${details.failureType}).`,
      );
    }

    if (
      typeof loginBody?.token !== "string" ||
      !loginBody.token ||
      String(loginBody.user?.role || "").toLowerCase() !== "student" ||
      loginBody.user?.is_active !== true
    ) {
      failLogin(
        {
          httpStatus: loginResponse.status,
          failureType: "invalid_login_response",
          responseCode: null,
          responseError:
            "Successful response did not contain an active student session",
          attempt: metrics.loginAttempts,
        },
        `Active student authentication failed for ${clientLabel}.`,
      );
    }

    throwIfLoginCancelled(
      signal,
      metrics,
      clientLabel,
      loginResponse.status,
    );
    login = loginBody;
    acceptedLoginStatus = loginResponse.status;
    metrics.successfulLoginResponses += 1;
    metrics.loginCompletionDurations.push({
      client: clientLabel,
      durationMs: Math.max(0, clock() - loginSequenceStartedAt),
    });
  }

  const session = createSession({
    clientLabel,
    token: login.token,
    ioFactory,
    config,
    metrics,
    sessions,
    requestStop,
  });
  throwIfLoginCancelled(signal, metrics, clientLabel, acceptedLoginStatus);
  const assignmentWait = waitForAssignment(
    session,
    config.socketTimeoutMs,
    signal,
  );
  if (signal.aborted) {
    throwIfLoginCancelled(signal, metrics, clientLabel, acceptedLoginStatus);
  }
  session.socket.connect();
  try {
    const assignment = await assignmentWait;
    session.assignment = assignment;
  } catch (error) {
    requestStop(`Socket assignment failed for ${clientLabel}.`);
    throw error;
  }
  return session;
}

const SENSITIVE_RESPONSE_BODY_KEY =
  /(?:password|passwd|token|jwt|secret|private[_-]?key|authorization|cookie|credential|e-?mail|username|api[_-]?key|session|latitude|longitude|coordinates|location|user|name)/i;
const SENSITIVE_INLINE_VALUE =
  /(["']?(?:authorization|set-cookie|cookie|password|passwd|token|jwt|secret|private[_-]?key|credential|e-?mail|username|api[_ -]?key|session(?:id)?)(["']?)\s*[:=]\s*["']?)[^"'\\s,;&}]+/gi;

function sanitizeHttpDiagnosticText(value) {
  return String(value)
    .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[REDACTED]@")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, "$1 [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[REDACTED_EMAIL]")
    .replace(SENSITIVE_INLINE_VALUE, "$1[REDACTED]");
}

function sanitizeResponseBodyValue(value) {
  if (Array.isArray(value)) {
    return value.map(sanitizeResponseBodyValue);
  }
  if (value && typeof value === "object") {
    return Object.keys(value).reduce((sanitized, key) => {
      sanitized[key] = SENSITIVE_RESPONSE_BODY_KEY.test(key)
        ? "[REDACTED]"
        : sanitizeResponseBodyValue(value[key]);
      return sanitized;
    }, {});
  }
  return typeof value === "string"
    ? sanitizeHttpDiagnosticText(value)
    : value;
}

function sanitizeResponseBodyExcerpt(data, rawBodyText = null) {
  let body = data;
  if (typeof rawBodyText === "string" && rawBodyText.length > 0) {
    try {
      body = JSON.parse(rawBodyText);
    } catch {
      body = rawBodyText;
    }
  }
  if (body === null || body === undefined) return null;

  try {
    const sanitizedBody = sanitizeResponseBodyValue(body);
    const serialized =
      typeof sanitizedBody === "string"
        ? sanitizedBody
        : JSON.stringify(sanitizedBody);
    if (typeof serialized !== "string") return null;
    return sanitizeHttpDiagnosticText(serialized).slice(0, 500);
  } catch {
    return null;
  }
}

function createHttpFailureDetail({
  session,
  endpoint,
  response,
  error,
  failureType,
  requestStartedAt,
  testStartedAt,
  data,
  responseBodyText,
  signal,
}) {
  const failedAt = performance.now();
  const detail = {
    client: session.clientLabel,
    method: "GET",
    endpoint: endpoint.endpoint,
    path: endpoint.route,
    timestamp: new Date().toISOString(),
    elapsedTestMs: Math.max(0, Math.round(failedAt - testStartedAt)),
    requestDurationMs: Math.max(0, Math.round(failedAt - requestStartedAt)),
    httpStatus: Number.isInteger(response?.status) ? response.status : null,
    statusText:
      typeof response?.statusText === "string"
        ? sanitizeHttpDiagnosticText(response.statusText).slice(0, 120)
        : null,
    errorName:
      error && typeof error.name === "string"
        ? sanitizeHttpDiagnosticText(error.name).slice(0, 80)
        : null,
    errorMessage:
      error && typeof error.message === "string"
        ? sanitizeHttpDiagnosticText(error.message).slice(0, 500)
        : null,
    failureType,
    secondaryToFailure: failureType === "cancellation",
  };
  const responseBodyExcerpt = sanitizeResponseBodyExcerpt(
    data,
    responseBodyText,
  );
  if (responseBodyExcerpt !== null) {
    detail.responseBodyExcerpt = responseBodyExcerpt;
  }
  if (failureType === "cancellation") {
    detail.cancellationReason =
      typeof signal?.reason?.message === "string"
        ? sanitizeHttpDiagnosticText(signal.reason.message).slice(0, 300)
        : "Runner stopped while the request was in flight.";
  }
  return detail;
}

function formatHttpFailure(detail) {
  const status =
    detail.httpStatus === null
      ? ""
      : ` returned HTTP ${detail.httpStatus}${
          detail.statusText ? ` ${detail.statusText}` : ""
        }`;
  const error =
    detail.errorName && detail.errorMessage
      ? ` (${detail.errorName}: ${detail.errorMessage})`
      : "";
  return `Read-only HTTP ${detail.failureType} for ${detail.client}: ${detail.method} ${detail.path}${status} after ${detail.requestDurationMs}ms${error}.`;
}

function recordHttpFailure(metrics, detail) {
  metrics.httpFailureDetails.push(detail);
  if (detail.failureType === "cancellation") {
    metrics.httpCancellations += 1;
  } else {
    metrics.httpFailures += 1;
  }
}

async function requestReadOnlyEndpoint({
  session,
  clientIndex,
  cycle,
  config,
  fetchImpl,
  signal,
  metrics,
  testStartedAt,
}) {
  const endpoint = readEndpointFor(
    clientIndex,
    cycle,
    String(session.assignment.busNo),
  );
  const startedAt = performance.now();
  let response;
  let data;
  let responseBodyText = null;
  metrics.httpRequests += 1;
  session.readRequests += 1;
  try {
    const result = await fetchWithTimeout(
      `${config.baseUrl}${endpoint.route}`,
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${session.token}`,
        },
      },
      config.requestTimeoutMs,
      signal,
      fetchImpl,
      true,
    );
    response = result.response;
    data = result.data;
    responseBodyText = result.responseBodyText;
    metrics.httpLatencies.push(performance.now() - startedAt);
    if (signal.aborted) {
      const cancellation = new Error(
        "Request completed after the runner had stopped.",
      );
      cancellation.name = "AbortError";
      throw cancellation;
    }
    if (!response.ok) {
      const httpError = new Error("The server returned a non-success status.");
      httpError.name = "HttpResponseError";
      throw httpError;
    }
    if (!isValidAssignment(data)) {
      const invalidResponse = new Error(
        "The response did not contain a valid assigned-bus confirmation.",
      );
      invalidResponse.name = "HttpResponseError";
      throw invalidResponse;
    }
  } catch (error) {
    const failureType =
      signal.aborted && error?.name !== "TimeoutError"
        ? "cancellation"
        : error?.name === "TimeoutError"
          ? "timeout"
          : response
            ? "http_error"
            : "network_error";
    const detail = createHttpFailureDetail({
      session,
      endpoint,
      response,
      error,
      failureType,
      requestStartedAt: startedAt,
      testStartedAt,
      data,
      responseBodyText,
      signal,
    });
    recordHttpFailure(metrics, detail);
    const failure = new Error(formatHttpFailure(detail));
    failure.diagnostic = detail;
    throw failure;
  }
}

async function runReadLoop({
  session,
  clientIndex,
  config,
  fetchImpl,
  signal,
  holdDeadline,
  metrics,
  requestStop,
  testStartedAt,
}) {
  try {
    const offset = Math.floor(
      (clientIndex * config.httpIntervalMs) / config.clients,
    );
    await sleep(offset, signal);
    let cycle = 0;
    while (Date.now() < holdDeadline && !signal.aborted) {
      if (!session.socket.connected) {
        if (session.reconnectInProgress) {
          await sleep(config.monitorIntervalMs, signal);
          continue;
        }
        throw new Error("Socket disconnected during the authenticated read loop.");
      }
      await requestReadOnlyEndpoint({
        session,
        clientIndex,
        cycle,
        config,
        fetchImpl,
        signal,
        metrics,
        testStartedAt,
      });
      cycle += 1;
      await sleep(
        Math.min(config.httpIntervalMs, holdDeadline - Date.now()),
        signal,
      );
    }
  } catch (error) {
    if (!signal.aborted) {
      requestStop(
        error?.message || `Read-only request failed for ${session.clientLabel}.`,
        error,
      );
    }
  }
}

async function waitForDisconnect(session, timeoutMs, signal) {
  await new Promise((resolve, reject) => {
    let settled = false;
    const timeout = setTimeout(
      () => finish(new Error("Controlled socket disconnect timed out.")),
      timeoutMs,
    );
    const onDisconnect = () => finish(null);
    const onAbort = () => finish(new Error("Test stopped."));
    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      session.socket.off("disconnect", onDisconnect);
      signal.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve();
    }
    session.socket.once("disconnect", onDisconnect);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function controlledReconnect({
  session,
  config,
  signal,
  metrics,
  requestStop,
}) {
  session.reconnectInProgress = true;
  try {
    const disconnected = waitForDisconnect(
      session,
      config.socketTimeoutMs,
      signal,
    );
    session.socket.disconnect();
    await disconnected;
    await sleep(config.controlledReconnectPauseMs, signal);
    const assignmentWait = waitForAssignment(
      session,
      config.socketTimeoutMs,
      signal,
    );
    session.socket.connect();
    const assignment = await assignmentWait;
    session.assignment = assignment;
    metrics.controlledReconnects += 1;
  } catch {
    metrics.controlledReconnectFailures += 1;
    requestStop(`Controlled reconnect failed for ${session.clientLabel}.`);
  } finally {
    session.reconnectInProgress = false;
  }
}

function publicClientResults(sessions) {
  return sessions.map((session) => ({
    client: session.clientLabel,
    assignmentConfirmed: isValidAssignment(session.assignment),
    socketConnections: session.connectionCount,
    readOnlyRequests: session.readRequests,
    receivedGpsPublisherEvents: session.locationEvents,
  }));
}

async function runCombinedCapacityTest({
  config,
  accounts,
  fetchImpl = globalThis.fetch,
  ioFactory = io,
  processRef = process,
  logger = console,
  writeReport = false,
  env = process.env,
  clock = Date.now,
  random = Math.random,
  retryWait = sleep,
  rampWait = sleep,
}) {
  validateTarget(config.baseUrl, env);
  const profile = PROFILES[config.profile];
  if (
    !profile ||
    config.clients !== profile.clients ||
    config.controlledReconnectCount !== profile.controlledReconnectCount
  ) {
    throw new Error("The combined runner configuration must match a fixed profile.");
  }
  validateCapacityLimits({
    clients: config.clients,
    rampMs: config.rampMs,
    holdMs: config.holdMs,
    requestTimeoutMs: Math.max(
      config.loginSequenceDeadlineMs,
      config.loginTimeoutMs,
      config.requestTimeoutMs,
    ),
    reconnectionAttempts: config.reconnectionAttempts,
    totalDurationMs:
      config.rampMs +
      config.holdMs +
      config.loginSequenceDeadlineMs +
      config.requestTimeoutMs +
      config.socketTimeoutMs +
      config.gpsEventTimeoutMs +
      config.controlledReconnectCount *
        (config.controlledReconnectPauseMs + config.socketTimeoutMs),
  });
  validatePositiveSafeInteger(
    config.loginTimeoutMs,
    "Login request timeout",
    MAX_REQUEST_TIMEOUT_MS,
  );
  validatePositiveSafeInteger(
    config.loginSequenceDeadlineMs,
    "Login sequence deadline",
    MAX_REQUEST_TIMEOUT_MS,
  );
  if (
    config.authBusyRetryLimit !== AUTH_BUSY_RETRY_LIMIT ||
    config.authBusyRetryJitterMs !== AUTH_BUSY_RETRY_JITTER_MS
  ) {
    throw new Error("The combined runner AUTH_BUSY retry policy is fixed.");
  }
  if (
    typeof clock !== "function" ||
    typeof random !== "function" ||
    typeof retryWait !== "function" ||
    typeof rampWait !== "function"
  ) {
    throw new Error("Login clock, randomness, and wait functions must be callable.");
  }
  validatePositiveSafeInteger(
    config.requestTimeoutMs,
    "HTTP request timeout",
    MAX_REQUEST_TIMEOUT_MS,
  );
  validatePositiveSafeInteger(
    config.httpIntervalMs,
    "HTTP interval",
    MAX_HOLD_MS,
  );
  validatePositiveSafeInteger(
    config.socketTimeoutMs,
    "Socket timeout",
    MAX_REQUEST_TIMEOUT_MS,
  );
  validatePositiveSafeInteger(
    config.gpsEventTimeoutMs,
    "GPS event timeout",
    MAX_REQUEST_TIMEOUT_MS,
  );
  const selectedAccounts = selectUniqueAccounts(accounts, config.clients);
  if (typeof fetchImpl !== "function" || typeof ioFactory !== "function") {
    throw new Error("HTTP fetch and Socket.IO client implementations are required.");
  }

  const metrics = createMetrics();
  const sessions = [];
  const startedAt = Date.now();
  const testStartedAt = performance.now();
  const stopController = new AbortController();
  let stopReason = null;
  let fatalError = null;
  let holdStartedAt = null;
  let holdCompleted = false;
  let cleanupCompleted = false;
  let activeAtEnd = 0;
  let stopError = null;
  const requestStop = (reason, cause = null) => {
    if (stopController.signal.aborted) return;
    stopReason = reason;
    stopError = cause instanceof Error ? cause : new Error(reason);
    stopController.abort(stopError);
    logger.error(`Combined capacity test stopping: ${reason}`);
  };
  const onSigint = () => requestStop("received SIGINT (Ctrl+C)");
  const onSigterm = () => requestStop("received SIGTERM");

  try {
    processRef.once("SIGINT", onSigint);
    processRef.once("SIGTERM", onSigterm);
    logger.warn(
      "This runner creates sustained load. Confirm isolated staging and monitor it for the full run.",
    );
    logger.log(
      `Starting ${config.clients} unique students; ramp ${config.rampMs}ms; hold ${config.holdMs}ms.`,
    );

    const startupTasks = selectedAccounts.map((account, index) =>
      startClient({
        account,
        index,
        config,
        metrics,
        sessions,
        fetchImpl,
        ioFactory,
        signal: stopController.signal,
        requestStop,
        clock,
        random,
        retryWait,
        rampWait,
      }).catch((error) => {
        if (!stopController.signal.aborted) {
          requestStop(
            error?.message ||
              `Student startup failed for student-${index + 1}.`,
            error,
          );
        }
        throw error;
      }),
    );
    const startupResults = await Promise.allSettled(startupTasks);
    if (stopController.signal.aborted) {
      throw stopError || new Error(stopReason || "Combined capacity test stopped.");
    }
    const startupFailure = startupResults.find(
      (result) => result.status === "rejected",
    );
    if (startupFailure) throw startupFailure.reason;
    if (
      sessions.length !== config.clients ||
      sessions.filter((session) => isValidAssignment(session.assignment)).length !==
        config.clients ||
      sessions.filter((session) => session.socket.connected).length !==
        config.clients
    ) {
      throw new Error("Not all unique students connected with an assigned-bus confirmation.");
    }

    holdStartedAt = Date.now();
    const holdDeadline = holdStartedAt + config.holdMs;
    const readTasks = sessions.map((session, index) =>
      runReadLoop({
        session,
        clientIndex: index,
        config,
        fetchImpl,
        signal: stopController.signal,
        holdDeadline,
        metrics,
        requestStop,
        testStartedAt,
      }),
    );
    const reconnectTasks = Array.from(
      { length: config.controlledReconnectCount },
      (_, reconnectIndex) => (async () => {
        const delay =
          config.controlledReconnectStartMs +
          reconnectIndex * config.controlledReconnectSpreadMs;
        await sleep(delay, stopController.signal);
        const session = sessions[reconnectIndex];
        await controlledReconnect({
          session,
          config,
          signal: stopController.signal,
          metrics,
          requestStop,
        });
      })().catch((error) => {
        if (!stopController.signal.aborted) {
          requestStop(error?.message || "Controlled reconnect schedule failed.");
        }
      }),
    );

    while (Date.now() < holdDeadline && !stopController.signal.aborted) {
      await sleep(
        Math.min(config.monitorIntervalMs, holdDeadline - Date.now()),
        stopController.signal,
      ).catch(() => {});
      if (stopController.signal.aborted) break;
      const disconnected = sessions.some(
        (session) =>
          !session.socket.connected && !session.reconnectInProgress,
      );
      if (disconnected) {
        requestStop("A student socket was not connected during the hold.");
        break;
      }
      const gpsFeedTested = metrics.receivedPublisherLocationEvents > 0;
      const missingGpsDelivery =
        gpsFeedTested &&
        sessions.some(
          (session) =>
            session.locationEvents === 0 &&
            Date.now() - holdStartedAt >= config.gpsEventTimeoutMs,
        );
      if (missingGpsDelivery) {
        requestStop(
          "One or more assigned-bus rooms received no valid GPS publisher event within the delivery window.",
        );
        break;
      }
    }
    holdCompleted =
      !stopController.signal.aborted && Date.now() >= holdDeadline;
    await Promise.all([...readTasks, ...reconnectTasks]);
    if (stopController.signal.aborted) throw new Error(stopReason);
  } catch (error) {
    fatalError = error?.message || "Combined capacity test failed.";
    if (!stopController.signal.aborted) stopController.abort();
  } finally {
    activeAtEnd = sessions.filter((session) => session.socket.connected).length;
    for (const session of sessions) session.intentionalCleanup = true;
    try {
      cleanupSockets(sessions);
      cleanupCompleted = true;
    } catch (error) {
      fatalError = [fatalError, error?.message || "Socket cleanup failed."]
        .filter(Boolean)
        .join("; ");
    }
    processRef.removeListener("SIGINT", onSigint);
    processRef.removeListener("SIGTERM", onSigterm);
  }

  const clients = publicClientResults(sessions);
  const allClientsReceivedGps =
    sessions.length === config.clients &&
    sessions.every((session) => session.locationEvents > 0);
  const gpsFeedTested = metrics.receivedPublisherLocationEvents > 0;
  const gpsDeliveryPassed =
    gpsFeedTested &&
    allClientsReceivedGps &&
    metrics.invalidLocationEvents === 0;
  const socketsPassed =
    sessions.length === config.clients &&
    sessions.every(
      (session) =>
        session.connectionCount >= 1 &&
        isValidAssignment(session.assignment),
    ) &&
    activeAtEnd === config.clients &&
    metrics.unexpectedDisconnections === 0 &&
    metrics.controlledReconnects === config.controlledReconnectCount &&
    metrics.controlledReconnectFailures === 0;
  const pass =
    !fatalError &&
    holdCompleted &&
    cleanupCompleted &&
    metrics.loginFailures === 0 &&
    metrics.loginCancellations === 0 &&
    metrics.loginSequenceCancellations === 0 &&
    metrics.successfulLoginResponses === config.clients &&
    metrics.httpFailures === 0 &&
    metrics.invalidAssignments === 0 &&
    (!gpsFeedTested || gpsDeliveryPassed) &&
    socketsPassed;
  const report = {
    test: "combined_authenticated_student_http_socket_capacity",
    profile: config.profile,
    generatedAt: new Date().toISOString(),
    targetHostname: new URL(config.baseUrl).hostname,
    plannedStudents: config.clients,
    uniqueAccountsUsed: selectedAccounts.length,
    rampDurationMs: config.rampMs,
    requestedHoldDurationMs: config.holdMs,
    actualHoldDurationMs: holdStartedAt
      ? Math.max(0, Date.now() - holdStartedAt)
      : 0,
    holdStartedOnlyAfterAllAssignmentsConfirmed: holdStartedAt !== null,
    holdCompleted,
    authentication: {
      loginRequestTimeoutMs: config.loginTimeoutMs,
      loginSequenceDeadlineMs: config.loginSequenceDeadlineMs,
      authBusyRetryLimit: config.authBusyRetryLimit,
      authBusyRetryJitterMs: config.authBusyRetryJitterMs,
      uniqueStudentsScheduled: selectedAccounts.length,
      initialLoginRequests: metrics.initialLoginRequests,
      totalLoginHttpRequests: metrics.totalLoginHttpRequests,
      authBusyResponses: metrics.authBusyResponses,
      authBusyRetries: metrics.authBusyRetries,
      authBusyDetails: metrics.authBusyDetails,
      successfulFinalStudentLogins: metrics.successfulLoginResponses,
      studentsExhaustedRetries: metrics.studentsExhaustedRetries,
      clientLoginCompletionDurationsMs:
        metrics.loginCompletionDurations,
      loginCompletionDurationMs: summarizeLatencies(
        metrics.loginCompletionDurations.map((entry) => entry.durationMs),
      ),
      backpressureOccurred: metrics.authBusyResponses > 0,
      attempts: metrics.totalLoginHttpRequests,
      successfulResponses: metrics.successfulLoginResponses,
      failures: metrics.loginFailures,
      activeStudentLoginsVerified: metrics.successfulLoginResponses,
      cancelledRequests: metrics.loginCancellations,
      cancelledSequences: metrics.loginSequenceCancellations,
      failureDetails: metrics.loginFailureDetails,
      finalFailureDetails: metrics.loginFailureDetails,
      cancellationDetails: metrics.loginCancellationDetails,
    },
    http: {
      requestTimeoutMs: config.requestTimeoutMs,
      readOnlyRequestCount: metrics.httpRequests,
      failures: metrics.httpFailures,
      cancelledRequests: metrics.httpCancellations,
      failureDetails: metrics.httpFailureDetails,
      methodsDuringHold: ["GET"],
      endpoints: [
        "GET /api/bus/my-assignment",
        "GET /api/bus/routes/:busNo",
        "GET /api/bus/location/:busNo",
      ],
      latencyMs: summarizeLatencies(metrics.httpLatencies),
    },
    sockets: {
      connectionEvents: metrics.socketConnections,
      connectionFailures: metrics.socketConnectionFailures,
      unexpectedDisconnections: metrics.unexpectedDisconnections,
      assignmentConfirmations: metrics.assignmentConfirmations,
      controlledDisconnects: metrics.controlledDisconnects,
      controlledReconnects: metrics.controlledReconnects,
      controlledReconnectFailures: metrics.controlledReconnectFailures,
      actualPublisherLocationEventsReceived:
        metrics.receivedPublisherLocationEvents,
      actualGpsPublisherEventsReceived: metrics.receivedGpsPublisherEvents,
      invalidLocationEventsIgnored: metrics.invalidLocationEvents,
      studentsReceivingActualGpsEvents: metrics.clientsWithGpsEvents,
      activeConnectionsAtEnd: activeAtEnd,
    },
    gpsDelivery: {
      status: gpsFeedTested ? "TESTED" : "NOT_TESTED",
      outcome: !gpsFeedTested
        ? "NOT_TESTED"
        : gpsDeliveryPassed
          ? "PASS"
          : "FAIL",
      pass: gpsFeedTested ? gpsDeliveryPassed : null,
      unavailableReason: gpsFeedTested
        ? null
        : "No valid GPS publisher-shaped locationUpdate event was received; GPS delivery was not evaluated.",
      publisherLocationEventsReceived:
        metrics.receivedPublisherLocationEvents,
      actualGpsPublisherEventsReceived: metrics.receivedGpsPublisherEvents,
      invalidLocationEventsIgnored: metrics.invalidLocationEvents,
      studentsReceivingActualGpsEvents: metrics.clientsWithGpsEvents,
      studentsWithoutActualGpsEvents: gpsFeedTested
        ? sessions.filter((session) => session.locationEvents === 0).length
        : null,
    },
    gpsDeliveryEvidence:
      "Counted only received locationUpdate socket events containing eventId, locationVersion, providerTimestamp, online status, and valid coordinates. Student sockets use the server-resolved assigned_bus_<id> room; no location event is synthesized or requested by the runner.",
    clients,
    elapsedDurationMs: Date.now() - startedAt,
    stopReason,
    fatalError,
    cleanupCompleted,
    pass,
  };

  if (writeReport) {
    const timestamp = report.generatedAt.replace(/[:.]/g, "-");
    const profileName = config.profile.toLowerCase().replace(/_/g, "-");
    const reportPath = path.join(
      REPORTS_DIR,
      `combined-capacity-${profileName}-${timestamp}.json`,
    );
    fs.mkdirSync(REPORTS_DIR, { recursive: true });
    fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, {
      flag: "wx",
    });
    report.reportPath = reportPath;
  }
  return report;
}

async function main(env = process.env) {
  const config = resolveRunConfig(env);
  const accounts = readAccounts();
  const report = await runCombinedCapacityTest({
    config,
    accounts,
    writeReport: true,
    env,
  });
  console.log(JSON.stringify(report, null, 2));
  if (!report.pass) process.exitCode = 1;
  return report;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`Combined capacity test not started: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  CLIENTS,
  CONTROLLED_RECONNECT_COUNT,
  DEFAULT_PROFILE_NAME,
  HOLD_MS,
  HTTP_INTERVAL_MS,
  LOGIN_REQUEST_TIMEOUT_MS,
  SMOKE_PROFILE_NAME,
  RAMP_MS,
  isGpsPublisherEvent,
  isPublisherLocationEvent,
  isValidAssignment,
  readEndpointFor,
  resolveRunConfig,
  runCombinedCapacityTest,
  sanitizeLoginHttpFailure,
  sanitizeLoginTransportFailure,
  selectUniqueAccounts,
};
