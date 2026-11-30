"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  STAGES,
  assignVirtualClients,
  cleanupSockets,
  getStopReasons,
  summarizeLatencies,
  validateCapacityLimits,
  validateAccounts,
} = require("../load-tests/capacity-test-core.cjs");
const {
  loadConfiguration,
  plannedHttpRequests,
  runCapacityTest,
} = require("../load-tests/student-capacity-test");
const {
  main: runSocketCapacityTest,
  resolveRunConfig: resolveSocketRunConfig,
} = require("../load-tests/k6/student-socket-capacity.cjs");

function fixtures(count) {
  return Array.from({ length: count }, (_, index) => ({
    email: `test-${index + 1}@example.invalid`,
    password: `secret-${index + 1}`,
  }));
}

const VALID_ASSIGNMENT = {
  success: true,
  assignmentStatus: "assigned",
  busNo: "21",
};

const QUIET_LOGGER = {
  error() {},
  log() {},
  warn() {},
};

function fakeSocket({ autoConnect = true, sendAssignment = true } = {}) {
  class FakeSocket extends EventEmitter {
    constructor() {
      super();
      this.connected = false;
      this.io = new EventEmitter();
      this.connectEvents = 0;
      this.assignmentEvents = 0;
      this.disconnectCalls = 0;
    }

    connect() {
      if (!autoConnect) return;
      this.connected = true;
      setImmediate(() => {
        this.connectEvents += 1;
        this.emit("connect");
        if (sendAssignment) {
          this.assignmentEvents += 1;
          this.emit("assigned-bus-update", VALID_ASSIGNMENT);
        }
      });
    }

    disconnect() {
      this.disconnectCalls += 1;
      this.connected = false;
      this.emit("disconnect", "io client disconnect");
    }

    reconnectWithoutSnapshot() {
      this.connected = false;
      this.emit("disconnect", "transport close");
      this.io.emit("reconnect_attempt");
      setImmediate(() => {
        this.connected = true;
        this.connectEvents += 1;
        this.emit("connect");
      });
    }
  }

  return new FakeSocket();
}

function socketTestEnv(overrides = {}) {
  return {
    BASE_URL: "http://127.0.0.1:5000",
    CLIENTS: "20",
    RAMP_MS: "0",
    HOLD_MS: "1000",
    REQUEST_TIMEOUT_MS: "2000",
    ...overrides,
  };
}

async function waitUntil(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for expected test state.");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function runSocketHarness({
  env = socketTestEnv(),
  createSocket = () => fakeSocket(),
  processRef = new EventEmitter(),
  ...options
} = {}) {
  const sockets = [];
  const reportPromise = runSocketCapacityTest({
    env,
    accounts: fixtures(20),
    processRef,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        token: "synthetic-token",
        user: { role: "student", is_active: true },
      }),
    }),
    ioFactory: () => {
      const socket = createSocket();
      sockets.push(socket);
      return socket;
    },
    logger: QUIET_LOGGER,
    ...options,
  });
  return { sockets, processRef, reportPromise };
}

test("virtual assignment cycles through accounts without exposing identities in labels", () => {
  const clients = assignVirtualClients(fixtures(20), 500);
  assert.equal(clients.length, 500);
  assert.equal(new Set(clients.map(({ accountIndex }) => accountIndex)).size, 20);
  assert.equal(clients[0].label, "virtual-student-001");
  assert.equal(clients[20].label, "virtual-student-021");
  assert.equal(clients[20].accountIndex, clients[0].accountIndex);
  assert.deepEqual(STAGES, [20, 50, 100, 150, 200, 250, 300, 400, 500]);
});

test("fixture validation rejects duplicate account identities", () => {
  assert.throws(
    () => validateAccounts([{ email: "A@example.invalid", password: "x" }, { email: "a@example.invalid", password: "y" }]),
    /unique accounts/,
  );
});

test("latency summary uses nearest-rank percentiles", () => {
  assert.deepEqual(summarizeLatencies([1, 2, 3, 4, 5]), {
    count: 5,
    averageMs: 3,
    minMs: 1,
    p50Ms: 3,
    p90Ms: 5,
    p95Ms: 5,
    p99Ms: 5,
    maxMs: 5,
  });
});

test("stop thresholds include auth, server errors, socket failures, recovery, and readiness", () => {
  const reasons = getStopReasons({
    plannedClients: 100,
    authenticationAttempts: 100,
    authenticationFailures: 2,
    apiRequests: 100,
    api5xxErrors: 2,
    connectionFailures: 2,
    successfulSocketConnections: 100,
    unexpectedDisconnections: 2,
    reconnectionFailures: 3,
  }, "MongoDB unavailable");
  assert.equal(reasons.length, 6);
  assert.match(reasons.join(" "), /authentication failures/);
  assert.match(reasons.join(" "), /API 5xx/);
  assert.match(reasons.join(" "), /reconnection failures/);
  assert.match(reasons.join(" "), /MongoDB/);
});

test("production target cannot pass under formatting or confirmation variations", () => {
  for (const target of [
    "https://bts-kiot.onrender.com",
    "https://bts-kiot.onrender.com.",
    "https://BTS-KIOT.ONRENDER.COM",
    "http://bts-kiot.onrender.com",
    "https://bts-kiot.onrender.com:444",
  ]) {
    assert.throws(
      () => loadConfiguration(
        { scenario: "active", clients: "50" },
        {
          BTMS_CAPACITY_BASE_URL: target,
          BTMS_CAPACITY_STAGING_HOSTS: "bts-kiot.onrender.com",
          BTMS_CAPACITY_CONFIRM_STAGING: "YES",
          BTMS_CAPACITY_PRODUCTION_CONFIRMATION: "anything",
        },
      ),
      /production host is permanently blocked/,
    );
  }
});

test("remote staging requires allowlist and confirmation; local loopback allows HTTP", () => {
  assert.equal(
    loadConfiguration(
      { scenario: "active", clients: "20" },
      {
        BTMS_CAPACITY_BASE_URL: "https://stage.example.invalid",
        BTMS_CAPACITY_STAGING_HOSTS: "STAGE.EXAMPLE.INVALID.",
        BTMS_CAPACITY_CONFIRM_STAGING: "YES",
      },
    ).baseUrl,
    "https://stage.example.invalid",
  );
  assert.throws(
    () => loadConfiguration(
      { scenario: "active", clients: "20" },
      {
        BTMS_CAPACITY_BASE_URL: "https://unlisted.example.invalid",
        BTMS_CAPACITY_CONFIRM_STAGING: "YES",
      },
    ),
    /not in BTMS_CAPACITY_STAGING_HOSTS/,
  );
  assert.throws(
    () => loadConfiguration(
      { scenario: "active", clients: "20" },
      {
        BTMS_CAPACITY_BASE_URL: "https://stage.example.invalid",
        BTMS_CAPACITY_STAGING_HOSTS: "stage.example.invalid",
      },
    ),
    /require BTMS_CAPACITY_CONFIRM_STAGING=YES/,
  );
  assert.equal(
    loadConfiguration(
      { scenario: "active", clients: "20" },
      { BTMS_CAPACITY_BASE_URL: "http://[::1]:5000" },
    ).baseUrl,
    "http://[::1]:5000",
  );
});

test("capacity limits reject invalid, excessive, and inconsistent durations", () => {
  for (const value of [-1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, 600_001]) {
    assert.throws(
      () => loadConfiguration(
        { scenario: "active", clients: "20", "ramp-ms": String(value) },
        {},
      ),
    );
  }
  for (const options of [
    { scenario: "active", clients: "501" },
    { scenario: "active", clients: "20", "hold-ms": "0" },
    { scenario: "active", clients: "20", "hold-ms": "7200001" },
    { scenario: "active", clients: "20", "hold-ms": "9000000" },
    { scenario: "recovery", clients: "20", "hold-ms": "0" },
    { scenario: "login", clients: "20", "ramp-ms": "1" },
  ]) {
    assert.throws(() => loadConfiguration(options, {}));
  }
  assert.throws(
    () => validateCapacityLimits({
      clients: 20,
      rampMs: 1,
      holdMs: 1,
      requestTimeoutMs: 120_001,
      reconnectionAttempts: 1,
    }),
    /Request timeout/,
  );
  assert.throws(
    () => validateCapacityLimits({
      clients: 20,
      rampMs: 1,
      holdMs: 1,
      requestTimeoutMs: 1000,
      reconnectionAttempts: 6,
    }),
    /Reconnection attempts/,
  );
});

test("endurance requires a 60-minute hold and active planning accounts for recovery calls", () => {
  assert.throws(
    () => loadConfiguration(
      { scenario: "endurance", clients: "500", "hold-ms": "3599999" },
      {},
    ),
    /at least 60 minutes/,
  );
  const config = loadConfiguration(
    { scenario: "recovery", clients: "20", "hold-ms": "60000" },
    {},
  );
  assert.equal(plannedHttpRequests(config, fixtures(20)), 20 + 20 * 3 + 20 * 4 + 3);
});

test("cleanup emits room leaves and disconnects without issuing logout or account mutations", () => {
  const operations = [];
  const session = {
    previewRoomIds: ["4"],
    socket: {
      connected: true,
      emit: (...args) => operations.push(["emit", ...args]),
      disconnect: () => operations.push(["disconnect"]),
    },
  };
  cleanupSockets([session]);
  assert.deepEqual(operations, [
    ["emit", "leave-bus", "4"],
    ["disconnect"],
  ]);
});

test("login stage releases 100 requests together and keeps account reuse explicit", async () => {
  const accounts = fixtures(20);
  const config = loadConfiguration(
    { scenario: "login", clients: "100" },
    {},
  );
  let inFlight = 0;
  let maxInFlight = 0;
  const methods = [];
  const report = await runCapacityTest({
    config,
    accounts,
    fetchImpl: async (_url, options) => {
      methods.push(options.method);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          token: "synthetic-token",
          user: { role: "student", is_active: true },
        }),
      };
    },
  });

  assert.equal(report.authentication.attempts, 100);
  assert.equal(report.authentication.successful, 100);
  assert.equal(report.authentication.concurrentRequestsMaximum, 100);
  assert.equal(maxInFlight, 100);
  assert.equal(report.uniqueAccountsUsed, 20);
  assert.equal(report.accountReuseCount, 80);
  assert.ok(methods.every((method) => method === "POST"));
  assert.doesNotMatch(JSON.stringify(report), /test-\d+@example\.invalid|secret-\d+|synthetic-token/);
});

test("active stage stops before opening sockets when login failures exceed threshold", async () => {
  const accounts = fixtures(20);
  const config = loadConfiguration(
    { scenario: "active", clients: "20", "ramp-ms": "0", "hold-ms": "1000" },
    {},
  );
  let socketFactoryCalls = 0;
  let loginIndex = 0;
  const report = await runCapacityTest({
    config,
    accounts,
    ioFactory: () => {
      socketFactoryCalls += 1;
      throw new Error("Sockets must not start after the threshold is breached.");
    },
    fetchImpl: async () => {
      loginIndex += 1;
      if (loginIndex === 1) {
        return { ok: false, status: 401, json: async () => ({}) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          token: "synthetic-token",
          user: { role: "student", is_active: true, bus_no: "4" },
        }),
      };
    },
  });

  assert.equal(report.authentication.failed, 1);
  assert.equal(socketFactoryCalls, 0);
  assert.ok(report.stopReasons.includes("authentication failures exceeded 1%"));
});

test("direct runner invocation still rejects production before calling fetch", async () => {
  const config = {
    ...loadConfiguration({ scenario: "login", clients: "20" }, {}),
    baseUrl: "https://bts-kiot.onrender.com.",
  };
  let fetchCalls = 0;
  await assert.rejects(
    () => runCapacityTest({
      config,
      accounts: fixtures(20),
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error("Network access must not occur.");
      },
    }),
    /production host is permanently blocked/,
  );
  assert.equal(fetchCalls, 0);
});

test("active flow uses read-only app endpoints and receives the real socket event contract", async () => {
  const accounts = fixtures(20);
  const config = loadConfiguration(
    { scenario: "active", clients: "20", "ramp-ms": "0", "hold-ms": "5" },
    {},
  );
  const requests = [];
  const socketEvents = [];
  class FakeSocket extends EventEmitter {
    constructor() {
      super();
      this.connected = false;
      this.id = "synthetic-socket";
      this.io = new EventEmitter();
      this.io.engine = { transport: { name: "websocket" } };
    }

    connect() {
      this.connected = true;
      queueMicrotask(() => this.emit("connect"));
    }

    emit(event, ...args) {
      if (event === "request-bus-location") {
        socketEvents.push(event);
        queueMicrotask(() => super.emit("locationUpdate", {
          previewNumber: "4",
          latitude: 0,
          longitude: 0,
          lastUpdated: new Date().toISOString(),
        }));
        return true;
      }
      if (event === "join-bus" || event === "leave-bus") {
        socketEvents.push(event);
        return true;
      }
      return super.emit(event, ...args);
    }

    disconnect() {
      this.connected = false;
      super.emit("disconnect", "io client disconnect");
    }
  }

  const report = await runCapacityTest({
    config,
    accounts,
    ioFactory: () => new FakeSocket(),
    fetchImpl: async (url, options) => {
      requests.push({ url, method: options.method });
      if (url.endsWith("/ready")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            database: "CONNECTED",
            gpsWorker: {
              started: true,
              activeCycle: false,
              syncIntervalMs: 35000,
              lastCycleCompletedAt: new Date().toISOString(),
            },
            socketClients: 20,
          }),
        };
      }
      if (url.endsWith("/api/auth/login")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            token: "synthetic-token",
            user: {
              role: "student",
              is_active: true,
              bus_no: "4",
              previewNumber: "4",
            },
          }),
        };
      }
      if (url.endsWith("/api/bus/get-all-buses")) {
        return { ok: true, status: 200, json: async () => ({ buses: [] }) };
      }
      if (url.includes("/api/bus/location/")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, previewNumber: "4" }),
        };
      }
      if (url.includes("/api/bus/routes/")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, plans: {}, stops: [] }),
        };
      }
      throw new Error("Unexpected request endpoint");
    },
  });

  assert.equal(report.pass, true);
  assert.equal(report.sockets.successfulConnections, 20);
  assert.equal(report.sockets.locationUpdates, 20);
  assert.equal(report.sockets.clientsReceivingZeroUpdates, 0);
  assert.equal(socketEvents.filter((event) => event === "join-bus").length, 20);
  assert.equal(socketEvents.filter((event) => event === "request-bus-location").length, 20);
  assert.ok(
    requests.every(
      ({ url, method }) =>
        (method === "GET" && !url.endsWith("/api/auth/logout")) ||
        (method === "POST" && url.endsWith("/api/auth/login")) ||
        (method === undefined && url.endsWith("/ready")),
    ),
  );
  assert.equal(requests.filter(({ url }) => url.endsWith("/api/auth/logout")).length, 0);
  assert.equal(requests.filter(({ url }) => url.includes("/api/bus/")).length, 60);
});

test("socket cleanup attempts every disconnect and clears assignment timers after a failure", async () => {
  let firstDisconnectCalls = 0;
  let secondDisconnectCalls = 0;
  let timerFired = false;
  const timer = setTimeout(() => {
    timerFired = true;
  }, 20);
  const sessions = [
    {
      socket: {
        connected: true,
        disconnect() {
          firstDisconnectCalls += 1;
          throw new Error("synthetic disconnect failure");
        },
      },
      assignmentTimer: timer,
    },
    {
      socket: {
        connected: true,
        disconnect() {
          secondDisconnectCalls += 1;
        },
      },
    },
  ];

  assert.throws(() => cleanupSockets(sessions), /cleanup failed/);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(firstDisconnectCalls, 1);
  assert.equal(secondDisconnectCalls, 1);
  assert.equal(timerFired, false);
  assert.ok(sessions.every((session) => session.intentionalDisconnect));
});

test("SIGINT cancels pending socket connection startup and removes signal listeners", async () => {
  const processRef = new EventEmitter();
  const { sockets, reportPromise } = runSocketHarness({
    processRef,
    createSocket: () => fakeSocket({ autoConnect: false }),
  });

  await waitUntil(() => sockets.length === 20);
  processRef.emit("SIGINT");
  const report = await reportPromise;

  assert.equal(report.emergencyStop.requested, true);
  assert.equal(report.metrics.assignmentFailures, 0);
  assert.ok(sockets.every((socket) => socket.disconnectCalls === 1));
  assert.equal(processRef.listenerCount("SIGINT"), 0);
  assert.equal(processRef.listenerCount("SIGTERM"), 0);
  assert.equal(report.cleanupCompleted, true);
});

test("SIGTERM cancels assignment readiness without counting an assignment failure", async () => {
  const processRef = new EventEmitter();
  const { sockets, reportPromise } = runSocketHarness({
    processRef,
    createSocket: () => fakeSocket({ sendAssignment: false }),
  });

  await waitUntil(
    () => sockets.length === 20 && sockets.every((socket) => socket.connectEvents === 1),
  );
  processRef.emit("SIGTERM");
  const report = await reportPromise;

  assert.equal(report.emergencyStop.requested, true);
  assert.equal(report.metrics.assignmentFailures, 0);
  assert.ok(sockets.every((socket) => socket.disconnectCalls === 1));
  assert.equal(processRef.listenerCount("SIGINT"), 0);
  assert.equal(processRef.listenerCount("SIGTERM"), 0);
});

test("stop file cancels the endurance hold and clears polling and signal listeners", async () => {
  const stopFile = path.join(
    os.tmpdir(),
    `btms-capacity-stop-${process.pid}-${Date.now()}`,
  );
  const processRef = new EventEmitter();
  const logLines = [];
  const logger = {
    ...QUIET_LOGGER,
    log: (line) => logLines.push(line),
  };
  let createdSockets = 0;
  let pollingDelayMs = null;
  let intervalCleared = false;
  const { sockets, reportPromise } = runSocketHarness({
    processRef,
    env: socketTestEnv({
      HOLD_MS: "60000",
      BTMS_CAPACITY_STOP_FILE: stopFile,
    }),
    createSocket: () => {
      const socket = fakeSocket();
      if (createdSockets++ === 0) {
        const disconnect = socket.disconnect.bind(socket);
        socket.disconnect = () => {
          disconnect();
          throw new Error("synthetic disconnect failure");
        };
      }
      return socket;
    },
    logger,
    setIntervalFn: (callback, delay) => {
      pollingDelayMs = delay;
      return setInterval(callback, delay);
    },
    clearIntervalFn: (handle) => {
      intervalCleared = true;
      clearInterval(handle);
    },
  });

  try {
    await waitUntil(() => logLines.some((line) => line.includes("Starting 1-minute hold")));
    fs.writeFileSync(stopFile, "stop");
    const report = await reportPromise;

    assert.equal(pollingDelayMs, 1000);
    assert.equal(report.emergencyStop.fileDetectionIntervalMs, 1000);
    assert.match(report.emergencyStop.reason, /emergency-stop file detected/);
    assert.equal(report.holdStartedOnlyAfterAllClientsReady, true);
    assert.equal(intervalCleared, true);
    assert.equal(processRef.listenerCount("SIGINT"), 0);
    assert.equal(processRef.listenerCount("SIGTERM"), 0);
    assert.equal(report.cleanupCompleted, false);
    assert.match(report.fatalError, /Socket cleanup failed/);
    assert.ok(sockets.every((socket) => socket.disconnectCalls === 1));
  } finally {
    if (fs.existsSync(stopFile)) fs.unlinkSync(stopFile);
  }
});

test("a reconnect requires and records a fresh valid assignment snapshot", async () => {
  let socketUnderTest;
  const { reportPromise } = runSocketHarness({
    env: socketTestEnv({ HOLD_MS: "500" }),
    createSocket: () => {
      const socket = fakeSocket();
      if (!socketUnderTest) socketUnderTest = socket;
      return socket;
    },
  });

  await waitUntil(
    () => socketUnderTest && socketUnderTest.connectEvents === 1 &&
      socketUnderTest.assignmentEvents === 1,
  );
  socketUnderTest.reconnectWithoutSnapshot();
  await waitUntil(() => socketUnderTest.connectEvents === 2);
  assert.equal(socketUnderTest.assignmentEvents, 1);

  socketUnderTest.assignmentEvents += 1;
  socketUnderTest.emit("assigned-bus-update", VALID_ASSIGNMENT);
  const report = await reportPromise;

  assert.equal(report.metrics.unexpectedDisconnects, 1);
  assert.equal(report.metrics.successfulReconnections, 1);
  assert.equal(report.metrics.reconnectionAssignmentConfirmations, 1);
  assert.equal(report.metrics.connectionToAssignmentSnapshotLatency.count, 21);
});

test("the named profile configures exactly 150 clients and a 60-minute hold", () => {
  const config = resolveSocketRunConfig({
    BTMS_SOCKET_CAPACITY_PROFILE: "150_CLIENTS_60_MINUTES",
    BASE_URL: "http://127.0.0.1:5000",
  });

  assert.equal(config.stage, 150);
  assert.equal(config.holdMs, 60 * 60 * 1000);
  assert.equal(config.configuredProfile, "150_CLIENTS_60_MINUTES");
  assert.throws(
    () => resolveSocketRunConfig({
      BTMS_SOCKET_CAPACITY_PROFILE: "150_CLIENTS_60_MINUTES",
      BASE_URL: "https://bts-kiot.onrender.com",
      BTMS_CAPACITY_STAGING_HOSTS: "bts-kiot.onrender.com",
      BTMS_CAPACITY_CONFIRM_STAGING: "YES",
    }),
    /production host is permanently blocked/,
  );
});

test("the socket harness accepts an exact Render staging hostname only via its staging allowlist", () => {
  const host = "btms-capacity-staging.onrender.com";
  const config = resolveSocketRunConfig({
    BASE_URL: `https://${host}`,
    BTMS_CAPACITY_STAGING_HOSTS: host,
    BTMS_CAPACITY_CONFIRM_STAGING: "YES",
  });

  assert.equal(config.baseUrl, `https://${host}`);
  assert.throws(
    () => resolveSocketRunConfig({
      BASE_URL: `https://lookalike.${host}`,
      BTMS_CAPACITY_STAGING_HOSTS: host,
      BTMS_CAPACITY_CONFIRM_STAGING: "YES",
    }),
    /not in BTMS_CAPACITY_STAGING_HOSTS/,
  );
});
