"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");
const {
  CLIENTS,
  CONTROLLED_RECONNECT_COUNT,
  DEFAULT_HTTP_P95_TARGET_MS,
  DEFAULT_PROFILE_NAME,
  evaluateHttpLatency,
  evaluateGpsDelivery,
  LOGIN_REQUEST_TIMEOUT_MS,
  isGpsPublisherEvent,
  isPublisherLocationEvent,
  readEndpointFor,
  resolveRunConfig,
  runCombinedCapacityTest,
  SMOKE_PROFILE_NAME,
  isValidSocketAssignment,
  sanitizeLoginHttpFailure,
  sanitizeLoginTransportFailure,
  selectUniqueAccounts,
} = require("../load-tests/combined-student-capacity-test.cjs");

function fixture(count = CLIENTS) {
  return Array.from({ length: count }, (_, index) => ({
    email: `test-student-${index + 1}@example.invalid`,
    password: `synthetic-password-${index + 1}`,
  }));
}

function response(status, data, statusText = "", responseHeaders = {}) {
  return {
    status,
    statusText,
    ok: status >= 200 && status < 300,
    headers: {
      get(name) {
        return (
          responseHeaders[name] ||
          responseHeaders[name.toLowerCase()] ||
          null
        );
      },
    },
    json: async () => data,
    clone: () => ({ text: async () => JSON.stringify(data) }),
  };
}

const ASSIGNMENT = {
  success: true,
  assignmentStatus: "assigned",
  busNo: "21",
  assignedBusId: "bus-1",
  assignedRoom: "assigned_bus_bus-1",
  roomJoined: true,
};

function gpsEvent() {
  return {
    eventId: "synthetic-location:1",
    busId: "bus-1",
    targetRooms: ["assigned_bus_bus-1"],
    locationVersion: "1",
    providerTimestamp: new Date().toISOString(),
    publishedAt: new Date().toISOString(),
    source: "gps",
    latitude: 42,
    longitude: -71,
    is_online: true,
  };
}

function createSocketFactory({
  publishGps = true,
  locationEvent = gpsEvent(),
  dropGpsClientIndices = [],
} = {}) {
  const sockets = [];
  const droppedGpsClientIndices = new Set(dropGpsClientIndices);
  class FakeSocket extends EventEmitter {
    constructor() {
      super();
      this.connected = false;
      this.disconnectCalls = 0;
      this.id = "synthetic-socket";
      this.io = new EventEmitter();
    }

    connect() {
      this.connected = true;
      setImmediate(() => {
        this.emit("connect");
        this.assignment = {
          ...ASSIGNMENT,
          roomJoinedAt: new Date().toISOString(),
        };
        this.emit("assigned-bus-update", this.assignment);
        if (publishGps) {
          const payload = {
            ...locationEvent,
            publishedAt: new Date().toISOString(),
          };
          if (
            typeof payload.busId === "string" &&
            Array.isArray(payload.targetRooms)
          ) {
            for (const [recipientIndex, recipient] of sockets.entries()) {
              if (
                !droppedGpsClientIndices.has(recipientIndex) &&
                recipient.connected &&
                recipient.assignment?.assignedBusId === payload.busId &&
                recipient.assignment?.roomJoined
              ) {
                recipient.emit("locationUpdate", payload);
              }
            }
          } else {
            this.emit("locationUpdate", payload);
          }
        }
      });
    }

    disconnect() {
      this.disconnectCalls += 1;
      this.connected = false;
      this.emit("disconnect", "io client disconnect");
    }
  }
  return {
    sockets,
    ioFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
  };
}

function testConfig(overrides = {}, baseConfig = resolveRunConfig({})) {
  return {
    ...baseConfig,
    rampMs: 0,
    holdMs: 80,
    httpIntervalMs: 20,
    requestTimeoutMs: 100,
    loginTimeoutMs: 100,
    socketTimeoutMs: 100,
    gpsEventTimeoutMs: 20,
    controlledReconnectStartMs: 5,
    controlledReconnectSpreadMs: 5,
    controlledReconnectPauseMs: 1,
    monitorIntervalMs: 2,
    ...overrides,
  };
}

function mockFetch(requests) {
  return async (url, options) => {
    requests.push({ url, method: options.method });
    if (url.endsWith("/api/auth/login")) {
      return response(200, {
        token: "synthetic-token",
        user: { role: "student", is_active: true },
      });
    }
    return response(200, ASSIGNMENT);
  };
}

const quietLogger = { error() {}, log() {}, warn() {} };

async function runHttpFailureScenario(readFetch, configOverrides = {}) {
  const smokeProfile = resolveRunConfig({
    BTMS_CAPACITY_PROFILE: SMOKE_PROFILE_NAME,
  });
  const { ioFactory, sockets } = createSocketFactory();
  const report = await runCombinedCapacityTest({
    config: testConfig(
      { holdMs: 80, ...configOverrides },
      smokeProfile,
    ),
    accounts: fixture(20),
    fetchImpl: (url, options) =>
      url.endsWith("/api/auth/login")
        ? Promise.resolve(
            response(200, {
              token: "synthetic-token",
              user: { role: "student", is_active: true },
            }),
          )
        : readFetch(url, options),
    ioFactory,
    logger: quietLogger,
  });
  return { report, sockets };
}

async function runLoginRetryScenario(
  loginFetch,
  {
    configOverrides = {},
    clock,
    random,
    retryWait,
    rampWait,
  } = {},
) {
  const smokeProfile = resolveRunConfig({
    BTMS_CAPACITY_PROFILE: SMOKE_PROFILE_NAME,
  });
  const { ioFactory, sockets } = createSocketFactory();
  const report = await runCombinedCapacityTest({
    config: testConfig(
      { holdMs: 50, ...configOverrides },
      smokeProfile,
    ),
    accounts: fixture(20),
    fetchImpl: (url, options) =>
      url.endsWith("/api/auth/login")
        ? loginFetch(url, options)
        : Promise.resolve(response(200, ASSIGNMENT)),
    ioFactory,
    logger: quietLogger,
    clock,
    random,
    retryWait,
    rampWait,
  });
  return { report, sockets };
}

test("the default profile remains 150 clients for a 60-minute hold behind the staging allowlist", () => {
  const host = "bts-kiot-1.onrender.com";
  const config = resolveRunConfig({
    BTMS_CAPACITY_BASE_URL: `https://${host}`,
    BTMS_CAPACITY_STAGING_HOSTS: host,
    BTMS_CAPACITY_CONFIRM_STAGING: "YES",
  });
  assert.equal(config.profile, DEFAULT_PROFILE_NAME);
  assert.equal(config.httpP95TargetMs, DEFAULT_HTTP_P95_TARGET_MS);
  assert.equal(config.httpP95TargetMs, 2_000);
  assert.equal(config.clients, 150);
  assert.equal(config.holdMs, 60 * 60 * 1000);
  assert.equal(config.rampMs, 60_000);
  assert.equal(config.httpIntervalMs, 60_000);
  assert.equal(config.requestTimeoutMs, 15_000);
  assert.equal(config.loginTimeoutMs, LOGIN_REQUEST_TIMEOUT_MS);
  assert.equal(config.loginTimeoutMs, 120_000);
  assert.equal(config.loginSequenceDeadlineMs, 120_000);
  assert.equal(config.authBusyRetryLimit, 3);
  assert.equal(config.authBusyRetryJitterMs, 250);
  assert.equal(config.socketTimeoutMs, 30_000);
  assert.equal(config.gpsEventTimeoutMs, 120_000);
  assert.equal(config.controlledReconnectCount, 8);
  assert.equal(config.controlledReconnectStartMs, 10 * 60 * 1000);
  assert.equal(config.controlledReconnectSpreadMs, 60_000);
  assert.equal(config.controlledReconnectPauseMs, 1_000);
  assert.equal(config.reconnectionAttempts, 5);
  assert.throws(
    () =>
      resolveRunConfig({
        BTMS_CAPACITY_BASE_URL: "https://bts-kiot.onrender.com",
        BTMS_CAPACITY_STAGING_HOSTS: "bts-kiot.onrender.com",
        BTMS_CAPACITY_CONFIRM_STAGING: "YES",
      }),
    /production host is permanently blocked/,
  );
  assert.throws(
    () =>
      resolveRunConfig({
        BTMS_CAPACITY_BASE_URL: `https://${host}`,
        BTMS_CAPACITY_CONFIRM_STAGING: "YES",
      }),
    /not in BTMS_CAPACITY_STAGING_HOSTS/,
  );
});

test("login timeout is bounded separately from the periodic GET timeout", () => {
  const config = resolveRunConfig({});
  assert.equal(config.loginTimeoutMs, 120_000);
  assert.equal(config.requestTimeoutMs, 15_000);
  assert.ok(config.loginTimeoutMs <= 120_000);
});

test("the smoke profile selects exactly 20 clients with a two-minute hold", () => {
  const config = resolveRunConfig({
    BTMS_CAPACITY_PROFILE: SMOKE_PROFILE_NAME,
  });
  assert.equal(config.profile, SMOKE_PROFILE_NAME);
  assert.equal(config.httpP95TargetMs, 2_000);
  assert.equal(config.clients, 20);
  assert.equal(config.rampMs, 10_000);
  assert.equal(config.holdMs, 2 * 60 * 1000);
  assert.equal(config.httpIntervalMs, 60_000);
  assert.equal(config.socketTimeoutMs, 30_000);
  assert.equal(config.gpsEventTimeoutMs, 120_000);
  assert.equal(config.controlledReconnectCount, 1);
  assert.equal(config.controlledReconnectStartMs, 30_000);
  assert.equal(config.controlledReconnectPauseMs, 1_000);
  assert.equal(config.reconnectionAttempts, 5);
  assert.throws(
    () => resolveRunConfig({ BTMS_CAPACITY_PROFILE: "UNKNOWN_PROFILE" }),
    /Unknown BTMS_CAPACITY_PROFILE/,
  );

  assert.equal(selectUniqueAccounts(fixture(20), config.clients).length, 20);
  assert.throws(
    () => selectUniqueAccounts(fixture(19), config.clients),
    /requires 20 unique accounts/,
  );
});

test("step profiles provide a consistent two-minute workload from 20 to 150 clients", () => {
  for (const clients of [20, 40, 60, 100, 150]) {
    const config = resolveRunConfig({
      BTMS_CAPACITY_PROFILE: `STEP_${clients}_2_MINUTES`,
    });
    assert.equal(config.profile, `STEP_${clients}_2_MINUTES`);
    assert.equal(config.clients, clients);
    assert.equal(config.rampMs, 60_000);
    assert.equal(config.holdMs, 2 * 60 * 1000);
    assert.equal(config.httpP95TargetMs, 2_000);
    assert.equal(
      config.controlledReconnectCount,
      Math.ceil((clients * 5) / 100),
    );
    assert.ok(
      config.controlledReconnectStartMs +
        (config.controlledReconnectCount - 1) *
          config.controlledReconnectSpreadMs <
        config.holdMs,
    );
    assert.equal(selectUniqueAccounts(fixture(150), clients).length, clients);
  }
  assert.equal(
    resolveRunConfig({
      BTMS_CAPACITY_PROFILE: SMOKE_PROFILE_NAME,
      BTMS_CAPACITY_HTTP_P95_TARGET_MS: "1500",
    }).httpP95TargetMs,
    1_500,
  );
});

test("exactly 150 distinct accounts are selected by the default profile; short or duplicate fixtures fail", () => {
  const accounts = fixture(160);
  assert.equal(selectUniqueAccounts(accounts).length, CLIENTS);
  assert.equal(
    new Set(
      selectUniqueAccounts(accounts).map((account) =>
        account.email.toLowerCase(),
      ),
    ).size,
    CLIENTS,
  );
  assert.throws(() => selectUniqueAccounts(fixture(149)), /requires 150 unique accounts/);
  const duplicate = fixture();
  duplicate[149].email = duplicate[0].email;
  assert.throws(() => selectUniqueAccounts(duplicate), /unique accounts/);
});

test("periodic requests use only existing student GET endpoints and URL-encode assigned buses", () => {
  assert.deepEqual(readEndpointFor(0, 0, "21"), {
    endpoint: "my-assignment",
    route: "/api/bus/my-assignment",
  });
  assert.deepEqual(readEndpointFor(1, 0, "Bus 21/A"), {
    endpoint: "routes",
    route: "/api/bus/routes/Bus%2021%2FA",
  });
  assert.deepEqual(readEndpointFor(2, 0, "21"), {
    endpoint: "location",
    route: "/api/bus/location/21",
  });
});

test("per-endpoint p95 requires five samples and compares each endpoint independently", () => {
  const inconclusive = evaluateHttpLatency(
    {
      "my-assignment": [100, 200, 300, 400, 500],
      routes: [100, 200, 300, 400],
      location: [100, 200, 300, 400, 500],
    },
    2_000,
  );
  assert.equal(inconclusive.status, "INCONCLUSIVE");
  assert.equal(inconclusive.pass, false);
  assert.equal(
    inconclusive.endpoints["GET /api/bus/routes/:busNo"].status,
    "INCONCLUSIVE",
  );
  assert.equal(
    inconclusive.endpoints["GET /api/bus/routes/:busNo"].count,
    4,
  );

  const failed = evaluateHttpLatency(
    {
      "my-assignment": [100, 200, 300, 400, 2_001],
      routes: [100, 200, 300, 400, 2_000],
      location: [100, 200, 300, 400, 500],
    },
    2_000,
  );
  assert.equal(failed.status, "FAIL");
  assert.equal(
    failed.endpoints["GET /api/bus/my-assignment"].p95Ms,
    2_001,
  );
  assert.equal(
    failed.endpoints["GET /api/bus/my-assignment"].status,
    "FAIL",
  );
  assert.equal(
    failed.endpoints["GET /api/bus/location/:busNo"].status,
    "PASS",
  );
  assert.equal(
    failed.endpoints["GET /api/bus/routes/:busNo"].p95Ms,
    2_000,
  );
  assert.equal(
    failed.endpoints["GET /api/bus/routes/:busNo"].status,
    "PASS",
  );
});

test("GPS delivery is valid only for a received publisher-shaped locationUpdate event", () => {
  assert.equal(isGpsPublisherEvent(gpsEvent()), true);
  assert.equal(isValidSocketAssignment({ ...ASSIGNMENT, roomJoinedAt: new Date().toISOString() }), true);
  assert.equal(
    isValidSocketAssignment({
      ...ASSIGNMENT,
      assignedRoom: "assigned_bus_client-supplied",
      roomJoinedAt: new Date().toISOString(),
    }),
    false,
  );
  assert.equal(
    isPublisherLocationEvent({
      ...gpsEvent(),
      is_online: false,
    }),
    true,
  );
  assert.equal(
    isGpsPublisherEvent({
      ...gpsEvent(),
      eventId: undefined,
    }),
    false,
  );
  assert.equal(
    isGpsPublisherEvent({
      ...gpsEvent(),
      is_online: false,
    }),
    false,
  );
});

test("GPS delivery correlates distinct buses and multiple eligible students", () => {
  const publishedAtMs = Date.now();
  const sessions = [
    { clientLabel: "student-001", assignmentHistory: [], connectionHistory: [] },
    { clientLabel: "student-002", assignmentHistory: [], connectionHistory: [] },
    { clientLabel: "student-003", assignmentHistory: [], connectionHistory: [] },
  ];
  for (const [index, session] of sessions.entries()) {
    const busId = index === 2 ? "bus-b" : "bus-a";
    session.assignmentHistory.push({
      assignedBusId: busId,
      assignedRoom: `assigned_bus_${busId}`,
      roomJoined: true,
      confirmedAtMs: publishedAtMs - 1_000,
    });
    session.connectionHistory.push({
      connectedAtMs: publishedAtMs - 2_000,
      disconnectedAtMs: null,
      serverClockOffsetMs: 0,
    });
  }
  const events = [
    {
      eventId: "bus-a:1",
      busId: "bus-a",
      locationVersion: "1",
      providerTimestamp: new Date(publishedAtMs).toISOString(),
      targetRooms: ["assigned_bus_bus-a"],
      publicationTimesMs: new Set([publishedAtMs]),
      actualRecipients: new Set(["student-001", "student-002"]),
    },
    {
      eventId: "bus-b:1",
      busId: "bus-b",
      locationVersion: "1",
      providerTimestamp: new Date(publishedAtMs).toISOString(),
      targetRooms: ["assigned_bus_bus-b"],
      publicationTimesMs: new Set([publishedAtMs]),
      actualRecipients: new Set(["student-003"]),
    },
  ];

  const result = evaluateGpsDelivery(sessions, events);

  assert.equal(result.pass, true);
  assert.deepEqual(
    result.events.map((event) => [
      event.busId,
      event.expectedConnectedRecipients,
      event.actualRecipients,
      event.missingEligibleRecipients,
    ]),
    [
      ["bus-a", 2, 2, []],
      ["bus-b", 1, 1, []],
    ],
  );
});

test("GPS correlation honors assignment changes, reconnect intervals, and room-join time", () => {
  const start = Date.now();
  const session = {
    clientLabel: "student-001",
    assignmentHistory: [
      {
        assignedBusId: "bus-a",
        assignedRoom: "assigned_bus_bus-a",
        roomJoined: true,
        confirmedAtMs: start,
      },
      {
        assignedBusId: "bus-b",
        assignedRoom: "assigned_bus_bus-b",
        roomJoined: true,
        confirmedAtMs: start + 2_000,
      },
    ],
    connectionHistory: [
      {
        connectedAtMs: start - 500,
        disconnectedAtMs: start + 1_000,
        serverClockOffsetMs: 0,
      },
      {
        connectedAtMs: start + 2_100,
        disconnectedAtMs: null,
        serverClockOffsetMs: 0,
      },
    ],
  };
  const event = (eventId, busId, publishedAtMs, actualRecipient) => ({
    eventId,
    busId,
    locationVersion: "1",
    providerTimestamp: new Date(publishedAtMs).toISOString(),
    targetRooms: [`assigned_bus_${busId}`],
    publicationTimesMs: new Set([publishedAtMs]),
    actualRecipients: new Set(actualRecipient ? ["student-001"] : []),
  });

  const result = evaluateGpsDelivery(
    [session],
    [
      event("before-join:1", "bus-a", start - 1, true),
      event("before-reconnect:1", "bus-a", start + 1_500, false),
      event("after-reassignment:1", "bus-b", start + 2_200, true),
    ],
  );

  assert.equal(result.pass, false);
  assert.equal(result.events[0].expectedConnectedRecipients, 0);
  assert.deepEqual(result.events[0].unexpectedRecipients, ["student-001"]);
  assert.equal(result.events[1].expectedConnectedRecipients, 0);
  assert.equal(result.events[2].expectedConnectedRecipients, 1);
  assert.equal(result.events[2].deliveryResult, "PASS");
});

test("direct combined-runner calls still block production before any HTTP request", async () => {
  let fetchCalls = 0;
  const smokeConfig = resolveRunConfig({
    BTMS_CAPACITY_PROFILE: SMOKE_PROFILE_NAME,
  });
  for (const config of [testConfig(), testConfig({}, smokeConfig)]) {
    await assert.rejects(
      () =>
        runCombinedCapacityTest({
          config: { ...config, baseUrl: "https://bts-kiot.onrender.com" },
          accounts: fixture(config.clients),
          fetchImpl: async () => {
            fetchCalls += 1;
            throw new Error("Network access must not occur.");
          },
          ioFactory: () => {
            throw new Error("Socket access must not occur.");
          },
          logger: quietLogger,
        }),
      /production host is permanently blocked/,
    );
  }
  assert.equal(fetchCalls, 0);
});

test("login diagnostics classify status and retain only allowlisted response details", () => {
  const rateLimited = sanitizeLoginHttpFailure(429, {
    code: "LOGIN_RATE_LIMITED",
    error: "Too many login attempts. Please wait before trying again.",
    retryAfter: 30,
    limitScope: "account",
    email: "private@example.invalid",
    token: "private-token",
  });
  assert.deepEqual(rateLimited, {
    httpStatus: 429,
    failureType: "rate_limit",
    responseCode: "LOGIN_RATE_LIMITED",
    responseError: "Too many login attempts. Please wait before trying again.",
    retryAfterSeconds: 30,
    limitScope: "account",
  });
  const backendError = sanitizeLoginHttpFailure(503, {
    code: "AUTH_BUSY",
    error: "Authentication service is busy. Please try again shortly.",
    retryAfter: 2,
  });
  assert.equal(backendError.failureType, "backend_or_database_error");
  assert.equal(backendError.responseCode, "AUTH_BUSY");
  assert.equal(
    JSON.stringify(rateLimited).includes("private@example.invalid"),
    false,
  );
  assert.deepEqual(
    sanitizeLoginTransportFailure(Object.assign(new Error("aborted"), {
      name: "AbortError",
    })),
    {
      httpStatus: null,
      failureType: "timeout",
      errorName: "AbortError",
      errorCode: null,
    },
  );
  assert.equal(
    sanitizeLoginTransportFailure(
      Object.assign(new Error("cancelled"), { name: "AbortError" }),
      { cancelledByRun: true },
    ).failureType,
    "cancelled_by_run_stop",
  );
});

test("combined run exercises real event listeners, periodic GETs, and only eight controlled reconnects", async () => {
  const requests = [];
  const { ioFactory, sockets } = createSocketFactory();
  const report = await runCombinedCapacityTest({
    config: testConfig(),
    accounts: fixture(),
    fetchImpl: mockFetch(requests),
    ioFactory,
    logger: quietLogger,
  });

  assert.equal(report.pass, true, JSON.stringify(report, null, 2));
  assert.equal(report.plannedStudents, 150);
  assert.ok(Number.isFinite(Date.parse(report.testStartedAt)));
  assert.ok(Number.isFinite(Date.parse(report.testEndedAt)));
  assert.ok(report.actualHoldDurationMs > 0);
  assert.equal(report.holdCompleted, true);
  assert.equal(report.uniqueAccountsUsed, 150);
  assert.equal(report.sockets.assignmentConfirmations, 158);
  assert.equal(report.sockets.controlledDisconnects, 8);
  assert.equal(report.sockets.controlledReconnects, 8);
  assert.equal(report.sockets.studentsReceivingActualGpsEvents, 150);
  assert.equal(report.gpsDelivery.status, "TESTED");
  assert.equal(report.gpsDelivery.outcome, "PASS");
  assert.equal(report.gpsDelivery.pass, true);
  assert.equal(report.gpsDelivery.studentsWithNoEligibleGpsEvents, 0);
  assert.equal(report.gpsDelivery.events[0].expectedConnectedRecipients, 150);
  assert.equal(report.gpsDelivery.events[0].actualRecipients, 150);
  assert.equal(report.clients[0].assignedBusId, "bus-1");
  assert.equal(report.clients[0].gpsDeliveryResult, "PASS");
  assert.ok(report.http.readOnlyRequestCount > 0);
  assert.ok(
    Object.values(report.http.endpointLatency).every(
      (latency) =>
        latency.count >= 5 &&
        Number.isFinite(latency.p50Ms) &&
        Number.isFinite(latency.p90Ms) &&
        Number.isFinite(latency.p95Ms) &&
        Number.isFinite(latency.p99Ms) &&
        Number.isFinite(latency.maxMs),
    ),
  );
  assert.equal(report.http.p95TargetMs, 2_000);
  assert.equal(report.http.latencyAcceptance.status, "PASS");
  assert.ok(sockets.every((socket) => socket.connected === false));
  assert.ok(
    requests.every(({ url, method }) =>
      url.endsWith("/api/auth/login")
        ? method === "POST"
        : method === "GET" &&
          [
            "/api/bus/my-assignment",
            "/api/bus/routes/21",
            "/api/bus/location/21",
          ].some((route) => url.endsWith(route)),
    ),
  );
  assert.doesNotMatch(
    JSON.stringify(report),
    /test-student-\d+@example\.invalid|synthetic-password|synthetic-token|latitude|longitude/,
  );
});

test("smoke profile uses 20 clients, one controlled reconnect, and requires received GPS events", async () => {
  const smokeProfile = resolveRunConfig({
    BTMS_CAPACITY_PROFILE: SMOKE_PROFILE_NAME,
  });
  const requests = [];
  const { ioFactory, sockets } = createSocketFactory();
  const report = await runCombinedCapacityTest({
    config: testConfig({ holdMs: 500 }, smokeProfile),
    accounts: fixture(20),
    fetchImpl: mockFetch(requests),
    ioFactory,
    logger: quietLogger,
  });

  assert.equal(report.pass, true, JSON.stringify(report, null, 2));
  assert.equal(report.profile, SMOKE_PROFILE_NAME);
  assert.equal(report.plannedStudents, 20);
  assert.equal(report.uniqueAccountsUsed, 20);
  assert.equal(report.sockets.assignmentConfirmations, 21);
  assert.equal(report.sockets.controlledDisconnects, 1);
  assert.equal(report.sockets.controlledReconnects, 1);
  assert.equal(report.sockets.studentsReceivingActualGpsEvents, 20);
  assert.equal(report.sockets.activeConnectionsAtEnd, 20);
  assert.equal(report.gpsDelivery.status, "TESTED");
  assert.equal(report.gpsDelivery.outcome, "PASS");
  assert.equal(report.gpsDelivery.pass, true);
  assert.equal(report.gpsDelivery.events[0].expectedConnectedRecipients, 20);
  assert.equal(report.gpsDelivery.events[0].actualRecipients, 20);
  assert.ok(report.http.readOnlyRequestCount > 0);
  assert.ok(sockets.every((socket) => socket.connected === false));
  assert.equal(report.authentication.uniqueStudentsScheduled, 20);
  assert.equal(report.authentication.initialLoginRequests, 20);
  assert.equal(report.authentication.totalLoginHttpRequests, 20);
  assert.equal(report.authentication.authBusyResponses, 0);
  assert.equal(report.authentication.authBusyRetries, 0);
  assert.equal(report.authentication.successfulFinalStudentLogins, 20);
  assert.equal(report.authentication.backpressureOccurred, false);
  assert.equal(
    report.authentication.clientLoginCompletionDurationsMs.length,
    20,
  );
  assert.ok(
    requests.every(({ url, method }) =>
      url.endsWith("/api/auth/login")
        ? method === "POST"
        : method === "GET" &&
          [
            "/api/bus/my-assignment",
            "/api/bus/routes/21",
            "/api/bus/location/21",
          ].some((route) => url.endsWith(route)),
    ),
  );
});

test("a login slower than the GET timeout succeeds within its separate login timeout", async () => {
  const smokeProfile = resolveRunConfig({
    BTMS_CAPACITY_PROFILE: SMOKE_PROFILE_NAME,
  });
  const requests = [];
  const { ioFactory } = createSocketFactory();
  const config = testConfig(
    {
      requestTimeoutMs: 5,
      loginTimeoutMs: 80,
      holdMs: 100,
      httpIntervalMs: 1_000,
    },
    smokeProfile,
  );
  const report = await runCombinedCapacityTest({
    config,
    accounts: fixture(20),
    fetchImpl: async (url, options) => {
      requests.push({ url, method: options.method });
      if (url.endsWith("/api/auth/login")) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return response(200, {
          token: "synthetic-token",
          user: { role: "student", is_active: true },
        });
      }
      return response(200, ASSIGNMENT);
    },
    ioFactory,
    logger: quietLogger,
  });

  assert.equal(report.pass, false);
  assert.equal(report.authentication.successfulResponses, 20);
  assert.equal(report.http.latencyAcceptance.status, "INCONCLUSIVE");
  assert.equal(report.authentication.loginRequestTimeoutMs, 80);
  assert.equal(report.http.requestTimeoutMs, 5);
  assert.equal(config.loginTimeoutMs, 80);
  assert.equal(config.requestTimeoutMs, 5);
  assert.ok(requests.some(({ method }) => method === "GET"));
});

test("AUTH_BUSY retries respect Retry-After, bounded jitter, and preserve the ramped login sequence", async () => {
  const firstEmail = fixture(20)[0].email;
  const attemptsByEmail = new Map();
  const delays = [];
  const rampDelays = [];
  let fakeNow = 10_000;
  const { report } = await runLoginRetryScenario(
    async (url, options) => {
      const email = JSON.parse(options.body).email;
      const attempts = (attemptsByEmail.get(email) || 0) + 1;
      attemptsByEmail.set(email, attempts);
      if (email === firstEmail && attempts === 1) {
        return response(
          503,
          {
            code: "AUTH_BUSY",
            error: "Authentication service is busy. Please try again shortly.",
            retryAfter: 2,
          },
          "Service Unavailable",
          { "Retry-After": "3" },
        );
      }
      return response(200, {
        token: "synthetic-token",
        user: { role: "student", is_active: true },
      });
    },
    {
      configOverrides: { rampMs: 10_000 },
      clock: () => fakeNow,
      random: () => 1,
      rampWait: async (delayMs, signal) => {
        assert.equal(signal.aborted, false);
        rampDelays.push(delayMs);
      },
      retryWait: async (delayMs, signal) => {
        assert.equal(signal.aborted, false);
        delays.push(delayMs);
        fakeNow += delayMs;
      },
    },
  );
  const retryEvent = report.authentication.authBusyDetails[0];
  const firstClientDuration =
    report.authentication.clientLoginCompletionDurationsMs.find(
      (entry) => entry.client === "student-001",
    );

  assert.equal(report.pass, true, JSON.stringify(report, null, 2));
  assert.equal(report.authentication.uniqueStudentsScheduled, 20);
  assert.equal(report.authentication.initialLoginRequests, 20);
  assert.equal(report.authentication.totalLoginHttpRequests, 21);
  assert.equal(report.authentication.authBusyResponses, 1);
  assert.equal(report.authentication.authBusyRetries, 1);
  assert.equal(report.authentication.successfulFinalStudentLogins, 20);
  assert.equal(report.authentication.failures, 0);
  assert.equal(report.authentication.backpressureOccurred, true);
  assert.deepEqual(delays, [3250]);
  assert.deepEqual(
    rampDelays,
    Array.from({ length: 20 }, (_, index) => index * 500),
  );
  assert.equal(retryEvent.retryAfterMs, 3000);
  assert.equal(retryEvent.jitterMs, 250);
  assert.equal(retryEvent.retryDelayMs, 3250);
  assert.equal(retryEvent.decision, "retry_issued");
  assert.equal(attemptsByEmail.get(firstEmail), 2);
  assert.equal(firstClientDuration.durationMs, 3250);
  assert.equal(report.authentication.loginCompletionDurationMs.maxMs, 3250);
});

test("multiple AUTH_BUSY responses are retried until the same student authenticates", async () => {
  const firstEmail = fixture(20)[0].email;
  const attemptsByEmail = new Map();
  let fakeNow = 0;
  const { report } = await runLoginRetryScenario(
    async (url, options) => {
      const email = JSON.parse(options.body).email;
      const attempts = (attemptsByEmail.get(email) || 0) + 1;
      attemptsByEmail.set(email, attempts);
      if (email === firstEmail && attempts <= 2) {
        return response(
          503,
          { code: "AUTH_BUSY", retryAfter: 2 },
          "Service Unavailable",
          { "Retry-After": "2" },
        );
      }
      return response(200, {
        token: "synthetic-token",
        user: { role: "student", is_active: true },
      });
    },
    {
      clock: () => fakeNow,
      random: () => 0,
      retryWait: async (delayMs, signal) => {
        assert.equal(signal.aborted, false);
        fakeNow += delayMs;
      },
    },
  );

  assert.equal(report.pass, true, JSON.stringify(report, null, 2));
  assert.equal(report.authentication.totalLoginHttpRequests, 22);
  assert.equal(report.authentication.authBusyResponses, 2);
  assert.equal(report.authentication.authBusyRetries, 2);
  assert.equal(report.authentication.successfulFinalStudentLogins, 20);
  assert.equal(report.authentication.failures, 0);
  assert.equal(attemptsByEmail.get(firstEmail), 3);
  assert.deepEqual(
    report.authentication.authBusyDetails.map((entry) => entry.retryDelayMs),
    [2000, 2000],
  );
});

test("Retry-After that exceeds the login deadline stops without sleeping or retrying", async () => {
  const firstEmail = fixture(20)[0].email;
  const attemptsByEmail = new Map();
  let retryWaitCalls = 0;
  const { report } = await runLoginRetryScenario(
    async (url, options) => {
      const email = JSON.parse(options.body).email;
      attemptsByEmail.set(email, (attemptsByEmail.get(email) || 0) + 1);
      if (email === firstEmail) {
        return response(
          503,
          { code: "AUTH_BUSY", retryAfter: 2 },
          "Service Unavailable",
          { "Retry-After": "2" },
        );
      }
      return response(200, {
        token: "synthetic-token",
        user: { role: "student", is_active: true },
      });
    },
    {
      configOverrides: { loginSequenceDeadlineMs: 1_500 },
      clock: () => 0,
      random: () => 0,
      retryWait: async () => {
        retryWaitCalls += 1;
      },
    },
  );

  assert.equal(report.pass, false);
  assert.equal(attemptsByEmail.get(firstEmail), 1);
  assert.equal(retryWaitCalls, 0);
  assert.equal(report.authentication.authBusyRetries, 0);
  assert.equal(report.authentication.studentsExhaustedRetries, 1);
  assert.equal(
    report.authentication.finalFailureDetails[0].failureType,
    "auth_busy_deadline_exhausted",
  );
  assert.equal(
    report.authentication.authBusyDetails[0].decision,
    "login_deadline_exhausted",
  );
});

test("AUTH_BUSY retry exhaustion fails one student without counting transient responses as final failures", async () => {
  const firstEmail = fixture(20)[0].email;
  const attemptsByEmail = new Map();
  let fakeNow = 0;
  const { report } = await runLoginRetryScenario(
    async (url, options) => {
      const email = JSON.parse(options.body).email;
      const attempts = (attemptsByEmail.get(email) || 0) + 1;
      attemptsByEmail.set(email, attempts);
      if (email === firstEmail) {
        return response(
          503,
          { code: "AUTH_BUSY", retryAfter: 2 },
          "Service Unavailable",
        );
      }
      return response(200, {
        token: "synthetic-token",
        user: { role: "student", is_active: true },
      });
    },
    {
      clock: () => fakeNow,
      random: () => 0,
      retryWait: async (delayMs, signal) => {
        assert.equal(signal.aborted, false);
        fakeNow += delayMs;
      },
    },
  );

  assert.equal(report.pass, false);
  assert.equal(attemptsByEmail.get(firstEmail), 4);
  assert.equal(report.authentication.authBusyRetries, 3);
  assert.equal(report.authentication.studentsExhaustedRetries, 1);
  assert.equal(report.authentication.finalFailureDetails.length, 1);
  assert.equal(
    report.authentication.finalFailureDetails[0].failureType,
    "auth_busy_retries_exhausted",
  );
  assert.match(report.stopReason, /AUTH_BUSY retry limit exhausted/);
});

test("rate limits, generic server errors, malformed AUTH_BUSY, and transport errors are not retried", async () => {
  const scenarios = [
    {
      name: "rate limited",
      fetch: () =>
        response(429, {
          code: "LOGIN_RATE_LIMITED",
          error: "Too many login attempts. Please wait before trying again.",
        }),
      failureType: "rate_limit",
    },
    {
      name: "generic server error",
      fetch: () =>
        response(503, {
          code: "INTERNAL_SERVER_ERROR",
          error: "Internal server error",
        }),
      failureType: "backend_or_database_error",
    },
    {
      name: "malformed AUTH_BUSY code",
      fetch: () => response(503, { code: "AUTH_BUSY " }),
      failureType: "backend_or_database_error",
    },
    {
      name: "transport error",
      fetch: () => {
        throw new TypeError("fetch failed");
      },
      failureType: "network_error",
    },
  ];

  for (const scenario of scenarios) {
    const firstEmail = fixture(20)[0].email;
    const attemptsByEmail = new Map();
    const { report } = await runLoginRetryScenario(async (url, options) => {
      const email = JSON.parse(options.body).email;
      const attempts = (attemptsByEmail.get(email) || 0) + 1;
      attemptsByEmail.set(email, attempts);
      if (email === firstEmail) return scenario.fetch();
      return response(200, {
        token: "synthetic-token",
        user: { role: "student", is_active: true },
      });
    });

    assert.equal(report.pass, false, scenario.name);
    assert.equal(attemptsByEmail.get(firstEmail), 1, scenario.name);
    assert.equal(report.authentication.authBusyRetries, 0, scenario.name);
    assert.equal(
      report.authentication.finalFailureDetails[0].failureType,
      scenario.failureType,
      scenario.name,
    );
  }
});

test("cancellation during AUTH_BUSY retry delay prevents a retry request", async () => {
  const [firstEmail, secondEmail] = fixture(20).slice(0, 2).map((a) => a.email);
  const attemptsByEmail = new Map();
  let notifyRetryDelayStarted;
  const retryDelayStarted = new Promise((resolve) => {
    notifyRetryDelayStarted = resolve;
  });
  const { report } = await runLoginRetryScenario(
    async (url, options) => {
      const email = JSON.parse(options.body).email;
      const attempts = (attemptsByEmail.get(email) || 0) + 1;
      attemptsByEmail.set(email, attempts);
      if (email === firstEmail) {
        return response(503, { code: "AUTH_BUSY", retryAfter: 2 });
      }
      if (email === secondEmail) {
        await retryDelayStarted;
        return response(500, {
          code: "INTERNAL_SERVER_ERROR",
          error: "Internal server error",
        });
      }
      return response(200, {
        token: "synthetic-token",
        user: { role: "student", is_active: true },
      });
    },
    {
      retryWait: (delayMs, signal) => {
        notifyRetryDelayStarted();
        return new Promise((resolve, reject) => {
          const abort = () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
        });
      },
    },
  );

  assert.equal(report.pass, false);
  assert.equal(attemptsByEmail.get(firstEmail), 1);
  assert.equal(report.authentication.authBusyRetries, 0);
  assert.ok(report.authentication.cancelledSequences >= 1);
  assert.ok(
    report.authentication.cancellationDetails.some(
      (detail) => detail.cancelledDuring === "retry_delay",
    ),
  );
  assert.ok(
    report.authentication.authBusyDetails.some(
      (detail) => detail.decision === "cancelled_during_retry_delay",
    ),
  );
});

test("the first login failure cancels siblings and startup settles before reporting", async () => {
  const smokeProfile = resolveRunConfig({
    BTMS_CAPACITY_PROFILE: SMOKE_PROFILE_NAME,
  });
  let loginRequests = 0;
  let settledRequests = 0;
  let releaseFirstFailure;
  const { ioFactory, sockets } = createSocketFactory();
  const report = await runCombinedCapacityTest({
    config: testConfig({}, smokeProfile),
    accounts: fixture(20),
    fetchImpl: (url, { signal }) => {
      if (!url.endsWith("/api/auth/login")) {
        return Promise.resolve(response(200, ASSIGNMENT));
      }
      loginRequests += 1;
      return new Promise((resolve, reject) => {
        if (loginRequests === 1) {
          releaseFirstFailure = () => {
            settledRequests += 1;
            resolve(
              response(503, {
                code: "INTERNAL_SERVER_ERROR",
                error: "Internal server error",
              }),
            );
          };
        } else {
          signal.addEventListener(
            "abort",
            () => {
              settledRequests += 1;
              reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
            },
            { once: true },
          );
        }
        if (loginRequests === 20) releaseFirstFailure();
      });
    },
    ioFactory,
    logger: quietLogger,
  });

  assert.equal(loginRequests, 20);
  assert.equal(settledRequests, 20);
  assert.equal(report.authentication.attempts, 20);
  assert.equal(report.authentication.failures, 1);
  assert.equal(report.authentication.cancelledRequests, 19);
  assert.equal(report.authentication.successfulResponses, 0);
  assert.equal(report.authentication.activeStudentLoginsVerified, 0);
  assert.equal(report.authentication.failureDetails[0].httpStatus, 503);
  assert.equal(
    report.authentication.failureDetails[0].failureType,
    "backend_or_database_error",
  );
  assert.match(report.stopReason, /Login HTTP 503 for student-001/);
  assert.ok(
    report.authentication.cancellationDetails.every(
      (detail) => detail.failureType === "cancelled_by_run_stop",
    ),
  );
  assert.equal(sockets.length, 0);
});

test("a late successful response after cancellation cannot create a socket", async () => {
  const smokeProfile = resolveRunConfig({
    BTMS_CAPACITY_PROFILE: SMOKE_PROFILE_NAME,
  });
  let loginRequests = 0;
  let releaseFirstFailure;
  let socketFactoryCalls = 0;
  const report = await runCombinedCapacityTest({
    config: testConfig({}, smokeProfile),
    accounts: fixture(20),
    fetchImpl: (url, { signal }) => {
      if (!url.endsWith("/api/auth/login")) {
        return Promise.resolve(response(200, ASSIGNMENT));
      }
      loginRequests += 1;
      return new Promise((resolve) => {
        if (loginRequests === 1) {
          releaseFirstFailure = () =>
            resolve(
              response(503, {
                code: "INTERNAL_SERVER_ERROR",
                error: "Internal server error",
              }),
            );
        } else {
          signal.addEventListener(
            "abort",
            () => queueMicrotask(() =>
              resolve(
                response(200, {
                  token: "late-token",
                  user: { role: "student", is_active: true },
                }),
              ),
            ),
            { once: true },
          );
        }
        if (loginRequests === 20) releaseFirstFailure();
      });
    },
    ioFactory: () => {
      socketFactoryCalls += 1;
      throw new Error("A cancelled login must not open a socket.");
    },
    logger: quietLogger,
  });

  assert.equal(report.pass, false);
  assert.equal(report.authentication.successfulResponses, 0);
  assert.equal(report.authentication.cancelledRequests, 19);
  assert.equal(socketFactoryCalls, 0);
  assert.deepEqual(
    report.authentication.cancellationDetails.map((detail) => detail.httpStatus),
    Array(19).fill(200),
  );
});

test("every socket created during failed startup is registered for cleanup", async () => {
  const smokeProfile = resolveRunConfig({
    BTMS_CAPACITY_PROFILE: SMOKE_PROFILE_NAME,
  });
  const { ioFactory, sockets } = createSocketFactory();
  let factoryCalls = 0;
  const report = await runCombinedCapacityTest({
    config: testConfig({}, smokeProfile),
    accounts: fixture(20),
    fetchImpl: mockFetch([]),
    ioFactory: (...args) => {
      factoryCalls += 1;
      if (factoryCalls === 4) throw new Error("Synthetic socket factory failure.");
      return ioFactory(...args);
    },
    logger: quietLogger,
  });

  assert.equal(report.pass, false);
  assert.equal(factoryCalls, 4);
  assert.equal(sockets.length, 3);
  assert.ok(sockets.every((socket) => socket.disconnectCalls === 1));
  assert.ok(sockets.every((socket) => socket.connected === false));
});

test("no valid live GPS data is NOT_TESTED and does not fail core capacity", async () => {
  const { ioFactory } = createSocketFactory({ locationEvent: {} });
  const report = await runCombinedCapacityTest({
    config: testConfig({ holdMs: 50, gpsEventTimeoutMs: 15 }),
    accounts: fixture(),
    fetchImpl: mockFetch([]),
    ioFactory,
    logger: quietLogger,
  });

  assert.equal(report.pass, true, JSON.stringify(report, null, 2));
  assert.equal(report.coreCapacityPass, true);
  assert.equal(
    report.sockets.assignmentConfirmations,
    CLIENTS + CONTROLLED_RECONNECT_COUNT,
  );
  assert.equal(report.sockets.actualGpsPublisherEventsReceived, 0);
  assert.equal(report.sockets.studentsReceivingActualGpsEvents, 0);
  assert.equal(report.gpsDelivery.status, "NOT_TESTED");
  assert.equal(report.gpsDelivery.outcome, "NOT_TESTED");
  assert.equal(report.gpsDelivery.pass, null);
  assert.equal(
    report.gpsDelivery.unavailableReason,
    "No valid live GPS source data available in staging.",
  );
  assert.equal(report.gpsDelivery.publisherLocationEventsReceived, 0);
  assert.ok(report.gpsDelivery.invalidLocationEventsIgnored >= CLIENTS);
  assert.equal(report.gpsDelivery.studentsWithNoEligibleGpsEvents, CLIENTS);
  assert.equal(report.stopReason, null);
});

test("offline publisher updates do not count as online GPS delivery evidence", async () => {
  const { ioFactory } = createSocketFactory({
    locationEvent: { ...gpsEvent(), is_online: false },
  });
  const report = await runCombinedCapacityTest({
    config: testConfig({ holdMs: 50, gpsEventTimeoutMs: 15 }),
    accounts: fixture(),
    fetchImpl: mockFetch([]),
    ioFactory,
    logger: quietLogger,
  });

  assert.equal(report.pass, true);
  assert.equal(report.gpsDelivery.status, "NOT_TESTED");
  assert.equal(report.gpsDelivery.outcome, "NOT_TESTED");
  assert.equal(report.gpsDelivery.pass, null);
  assert.equal(
    report.gpsDelivery.unavailableReason,
    "No valid live GPS source data available in staging.",
  );
  assert.ok(report.gpsDelivery.publisherLocationEventsReceived >= CLIENTS);
  assert.equal(report.gpsDelivery.actualGpsPublisherEventsReceived, 0);
  assert.equal(report.gpsDelivery.studentsReceivingActualGpsEvents, 0);
  assert.equal(report.gpsDelivery.studentsWithNoEligibleGpsEvents, CLIENTS);
  assert.equal(report.stopReason, null);
});

test("GPS delivery failures remain separate from a successful core capacity result", async () => {
  const smokeProfile = resolveRunConfig({
    BTMS_CAPACITY_PROFILE: SMOKE_PROFILE_NAME,
  });
  const { ioFactory } = createSocketFactory({
    dropGpsClientIndices: [0],
  });
  const report = await runCombinedCapacityTest({
    config: testConfig({ holdMs: 50 }, smokeProfile),
    accounts: fixture(20),
    fetchImpl: mockFetch([]),
    ioFactory,
    logger: quietLogger,
  });

  assert.equal(report.holdCompleted, true);
  assert.equal(report.coreCapacityPass, true);
  assert.equal(report.pass, true);
  assert.equal(report.gpsDelivery.status, "TESTED");
  assert.equal(report.gpsDelivery.outcome, "FAIL");
  assert.equal(report.gpsDelivery.pass, false);
  assert.ok(
    report.gpsDelivery.studentsMissingEligibleGpsDelivery.includes(
      "student-001",
    ),
  );
});

test("HTTP 500 failures include sanitized per-request diagnostics and preserve the stop reason", async () => {
  const secrets = [
    "private-password-value",
    "private-access-token",
    "private-cookie-value",
    "private@example.invalid",
    "private-coordinate",
    "private-jwt-value",
  ];
  const { report } = await runHttpFailureScenario(async () =>
    response(
      500,
      {
        error: `Database request failed for ${secrets[3]}`,
        password: secrets[0],
        access_token: secrets[1],
        cookie: secrets[2],
        email: secrets[3],
        latitude: secrets[4],
        jwt: secrets[5],
        details: "diagnostic detail ".repeat(100),
      },
      "Internal Server Error",
    ),
  );
  const detail = report.http.failureDetails[0];

  assert.equal(report.http.failures, 1);
  assert.equal(report.http.cancelledRequests, 0);
  assert.equal(report.http.failureDetails.length, 1);
  assert.equal(detail.client, "student-001");
  assert.equal(detail.method, "GET");
  assert.equal(detail.endpoint, "my-assignment");
  assert.equal(detail.path, "/api/bus/my-assignment");
  assert.equal(detail.httpStatus, 500);
  assert.equal(detail.statusText, "Internal Server Error");
  assert.equal(detail.failureType, "http_error");
  assert.equal(detail.secondaryToFailure, false);
  assert.match(detail.timestamp, /^\d{4}-\d{2}-\d{2}T/);
  assert.ok(detail.elapsedTestMs >= 0);
  assert.ok(detail.requestDurationMs >= 0);
  assert.equal(detail.responseBodyExcerpt.length, 500);
  assert.doesNotMatch(
    JSON.stringify(detail),
    new RegExp(secrets.map((secret) => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")),
  );
  assert.match(report.stopReason, /HTTP 500 Internal Server Error/);
  assert.equal(report.fatalError, report.stopReason);
});

test("HTTP 401 and 403 responses are reported with status and sanitized body excerpts", async () => {
  for (const [status, statusText] of [
    [401, "Unauthorized"],
    [403, "Forbidden"],
  ]) {
    const { report } = await runHttpFailureScenario(async () =>
      response(status, { error: "Access denied", token: "hidden-token" }, statusText),
    );
    assert.equal(report.http.failures, 1);
    assert.equal(report.http.failureDetails.length, 1);
    assert.equal(report.http.failureDetails[0].httpStatus, status);
    assert.equal(report.http.failureDetails[0].statusText, statusText);
    assert.equal(report.http.failureDetails[0].failureType, "http_error");
    assert.doesNotMatch(
      report.http.failureDetails[0].responseBodyExcerpt,
      /hidden-token/,
    );
  }
});

test("read-only request timeouts have a timeout classification and duration", async () => {
  const { report } = await runHttpFailureScenario(
    async (url, { signal }) =>
      new Promise((resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => reject(Object.assign(new Error("request aborted"), { name: "AbortError" })),
          { once: true },
        );
      }),
    { requestTimeoutMs: 12 },
  );
  const detail = report.http.failureDetails[0];
  assert.equal(report.http.failures, 1);
  assert.equal(detail.failureType, "timeout");
  assert.equal(detail.httpStatus, null);
  assert.equal(detail.errorName, "TimeoutError");
  assert.ok(detail.requestDurationMs >= 8);
});

test("network errors have a network classification and sanitized thrown-error details", async () => {
  const { report } = await runHttpFailureScenario(async () => {
    const rootCause = Object.assign(
      new Error("socket reset token=network-secret"),
      { code: "ECONNRESET" },
    );
    const error = new TypeError("fetch failed with token=network-secret", {
      cause: rootCause,
    });
    throw error;
  });
  const detail = report.http.failureDetails[0];
  assert.equal(report.http.failures, 1);
  assert.equal(detail.failureType, "network_error");
  assert.equal(detail.httpStatus, null);
  assert.equal(detail.errorName, "TypeError");
  assert.match(detail.errorMessage, /fetch failed/);
  assert.equal(detail.responseReceived, false);
  assert.equal(detail.cancelled, false);
  assert.equal(detail.systemErrorCode, "ECONNRESET");
  assert.equal(detail.nestedErrorCauses[0].systemErrorCode, "ECONNRESET");
  assert.match(detail.nestedErrorCauses[0].errorMessage, /socket reset/);
  assert.doesNotMatch(detail.errorMessage, /network-secret/);
  assert.doesNotMatch(
    JSON.stringify(detail.nestedErrorCauses),
    /network-secret/,
  );
});

test("sibling aborts are recorded as cancellations, not independent HTTP failures", async () => {
  let startedRequests = 0;
  let releaseOriginalFailure;
  const { report } = await runHttpFailureScenario((url, { signal }) => {
    startedRequests += 1;
    return new Promise((resolve, reject) => {
      if (startedRequests === 1) {
        releaseOriginalFailure = () =>
          resolve(response(500, { error: "synthetic original failure" }));
      } else {
        signal.addEventListener(
          "abort",
          () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          { once: true },
        );
      }
      if (startedRequests === 20) releaseOriginalFailure();
    });
  });

  assert.equal(startedRequests, 20);
  assert.equal(report.http.readOnlyRequestCount, 20);
  assert.equal(report.http.failures, 1);
  assert.equal(report.http.cancelledRequests, 19);
  assert.equal(report.http.failureDetails.length, 20);
  assert.equal(
    report.http.failureDetails.filter(
      (detail) => detail.failureType === "http_error",
    ).length,
    1,
  );
  assert.equal(
    report.http.failureDetails.filter(
      (detail) =>
        detail.failureType === "cancellation" &&
        detail.secondaryToFailure === true,
    ).length,
    19,
  );
});
