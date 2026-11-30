"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { io } = require("socket.io-client");

const {
  STAGES,
  MAX_RECONNECTION_ATTEMPTS,
  MAX_REQUEST_TIMEOUT_MS,
  validateTarget,
  validateAccounts,
  assignVirtualClients,
  cleanupSockets,
  summarizeLatencies,
  validateCapacityLimits,
} = require("../capacity-test-core.cjs");

const ACCOUNT_FILE = path.resolve(__dirname, "../accounts.json");
const CAPACITY_PROFILE = "150_CLIENTS_60_MINUTES";
const CAPACITY_PROFILE_CLIENTS = 150;
const CAPACITY_PROFILE_HOLD_MS = 60 * 60 * 1000;

function readAccounts(env = process.env) {
  if (env.ACCOUNT_FILE) {
    throw new Error("ACCOUNT_FILE overrides are not allowed; use the dedicated load-tests/accounts.json fixture.");
  }
  const parsed = JSON.parse(fs.readFileSync(ACCOUNT_FILE, "utf8"));
  return validateAccounts(parsed.accounts);
}

function sleep(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(new Error(signal.reason?.message || "Emergency stop requested."));
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(new Error(signal.reason?.message || "Emergency stop requested."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function remainingMs(deadline) {
  return Math.max(0, deadline - Date.now());
}

async function fetchWithTimeout(url, options, timeoutMs, parentSignal, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const abortFromParent = () => controller.abort();
  if (parentSignal?.aborted) abortFromParent();
  parentSignal?.addEventListener("abort", abortFromParent, { once: true });

  try {
    return await fetchImpl(url, {
      ...options,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", abortFromParent);
  }
}

function resolveRunConfig(env = process.env) {
  const configuredProfile = env.BTMS_SOCKET_CAPACITY_PROFILE || "";
  if (configuredProfile && configuredProfile !== CAPACITY_PROFILE) {
    throw new Error(`Unsupported socket capacity profile: ${configuredProfile}.`);
  }
  if (
    configuredProfile === CAPACITY_PROFILE &&
    ((env.CLIENTS && Number(env.CLIENTS) !== CAPACITY_PROFILE_CLIENTS) ||
      (env.HOLD_MS && Number(env.HOLD_MS) !== CAPACITY_PROFILE_HOLD_MS))
  ) {
    throw new Error("The 150-client, 60-minute profile cannot be combined with conflicting CLIENTS or HOLD_MS values.");
  }

  const stage = configuredProfile
    ? CAPACITY_PROFILE_CLIENTS
    : Number(env.CLIENTS || "20");
  const holdMs = configuredProfile
    ? CAPACITY_PROFILE_HOLD_MS
    : Number(env.HOLD_MS || "600000");
  const rampMs = Number(env.RAMP_MS || "60000");
  const requestTimeoutMs = Number(
    env.REQUEST_TIMEOUT_MS || "120000",
  );
  const reconnectionAttempts = Number(
    env.RECONNECTION_ATTEMPTS ||
    MAX_RECONNECTION_ATTEMPTS,
  );
  const baseUrl = validateTarget(
    env.BASE_URL || "http://127.0.0.1:5000",
    env,
  );

  validateCapacityLimits({
    clients: stage,
    rampMs,
    holdMs,
    requestTimeoutMs,
    reconnectionAttempts,
    totalDurationMs: rampMs + holdMs + requestTimeoutMs,
  });

  if (!STAGES.includes(stage)) {
    throw new Error(`Unsupported client stage: ${stage}`);
  }

  return {
    configuredProfile,
    stage,
    holdMs,
    rampMs,
    requestTimeoutMs,
    reconnectionAttempts,
    baseUrl,
  };
}

function isValidAssignment(snapshot) {
  return (
    snapshot?.success === true &&
    snapshot?.assignmentStatus === "assigned" &&
    typeof snapshot?.busNo === "string" &&
    snapshot.busNo.trim().length > 0
  );
}

function recordAssignmentFailure(session, counters, requestStop, reason) {
  session.assignmentFailures += 1;
  session.awaitingAssignment = false;
  if (session.assignmentTimer) {
    clearTimeout(session.assignmentTimer);
    session.assignmentTimer = null;
  }
  counters.assignmentFailures += 1;
  requestStop(`Assignment validation failed for ${session.label}: ${reason}`);
}

function createSession(client, socket) {
  let resolveReady;

  const readyPromise = new Promise((resolve) => {
    resolveReady = resolve;
  });

  return {
    label: client.label,
    socket,
    intentionalDisconnect: false,
    readyPromise,
    resolveReady,
    connectedOnce: false,
    validAssignmentReceived: false,
    assignmentSnapshotsReceived: 0,
    invalidAssignmentEvents: 0,
    connectErrorEvents: 0,
    unexpectedDisconnects: 0,
    socketConnectEvents: 0,
    connectionCount: 0,
    assignmentFailures: 0,
    awaitingAssignment: false,
    assignmentStartedAt: null,
    assignmentTimer: null,
    latestAssignmentStatus: null,
    latestBusNo: null,
    startupError: null,
  };
}

async function waitForReady(session, deadline, signal) {
  const timeoutMs = remainingMs(deadline);

  if (timeoutMs <= 0) {
    throw new Error("Startup readiness deadline exceeded.");
  }

  let timer;
  let onAbort;

  try {
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("Connection or assignment confirmation timed out.")),
        timeoutMs,
      );
    });

    const snapshot = await Promise.race([
      session.readyPromise,
      timeoutPromise,
      new Promise((_, reject) => {
        onAbort = () => reject(new Error(signal.reason?.message || "Emergency stop requested."));
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);

    if (!session.socket.connected) {
      throw new Error("Socket disconnected before readiness completed.");
    }

    if (!isValidAssignment(snapshot)) {
      throw new Error("Student assignment confirmation was invalid.");
    }

    return snapshot;
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

async function startClient(client, index, context) {
  const {
    baseUrl,
    rampMs,
    clientsCount,
    requestTimeoutMs,
    sessions,
    counters,
    startupDeadline,
    stopSignal,
    requestStop,
    assignmentLatencies,
    ioFactory,
    fetchImpl,
  } = context;

  const staggerMs = clientsCount > 0
    ? Math.floor((index * rampMs) / clientsCount)
    : 0;

  try {
    await sleep(staggerMs, stopSignal);

    const sessionDeadline = Math.min(
      startupDeadline,
      Date.now() + requestTimeoutMs,
    );

    const login = await fetchWithTimeout(
      `${baseUrl}/api/auth/login`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          email: client.account.email,
          password: client.account.password,
        }),
      },
      remainingMs(sessionDeadline),
      stopSignal,
      fetchImpl,
    );

    if (!login.ok) {
      counters.loginFailures += 1;
      throw new Error(`Login failed with HTTP ${login.status}.`);
    }

    const body = await login.json();

    if (
      body?.user?.role !== "student" ||
      body?.user?.is_active !== true ||
      typeof body?.token !== "string" ||
      !body.token
    ) {
      counters.invalidLoginResponses += 1;
      throw new Error("Login response did not contain a valid active student session.");
    }

    const socket = ioFactory(baseUrl, {
      path: "/socket.io",
      transports: ["websocket"],
      auth: { token: body.token },
      autoConnect: false,
      reconnection: true,
      reconnectionAttempts: context.reconnectionAttempts,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
      timeout: requestTimeoutMs,
    });

    const session = createSession(client, socket);
    sessions.push(session);

    socket.on("connect", () => {
      session.socketConnectEvents += 1;
      const isReconnect = session.connectionCount > 0;
      session.connectionCount += 1;
      session.awaitingAssignment = true;
      session.assignmentStartedAt = performance.now();
      if (session.assignmentTimer) clearTimeout(session.assignmentTimer);
      session.assignmentTimer = setTimeout(() => {
        if (session.awaitingAssignment) {
          recordAssignmentFailure(
            session,
            counters,
            requestStop,
            "assigned-bus snapshot timed out after connection",
          );
          session.resolveReady(null);
        }
      }, requestTimeoutMs);

      if (!session.connectedOnce) {
        session.connectedOnce = true;
        counters.uniqueSuccessfulConnections += 1;
      } else if (isReconnect) {
        counters.successfulReconnections += 1;
      }
    });

    socket.on("assigned-bus-update", (snapshot) => {
      session.assignmentSnapshotsReceived += 1;
      session.latestAssignmentStatus =
        snapshot?.assignmentStatus || "unknown";

      if (!isValidAssignment(snapshot)) {
        session.invalidAssignmentEvents += 1;
        recordAssignmentFailure(
          session,
          counters,
          requestStop,
          "assigned-bus snapshot was invalid",
        );
        session.resolveReady(snapshot);
        return;
      }

      if (!session.awaitingAssignment) return;

      session.awaitingAssignment = false;
      if (session.assignmentTimer) {
        clearTimeout(session.assignmentTimer);
        session.assignmentTimer = null;
      }
      const latencyMs = performance.now() - session.assignmentStartedAt;
      assignmentLatencies.push(latencyMs);
      session.latestBusNo = snapshot.busNo;

      if (!session.validAssignmentReceived) {
        session.validAssignmentReceived = true;
        counters.uniqueValidAssignmentConfirmations += 1;
      } else {
        counters.reconnectionAssignmentConfirmations += 1;
      }

      session.resolveReady(snapshot);
    });

    socket.on("connect_error", () => {
      session.connectErrorEvents += 1;
      counters.connectErrorEvents += 1;

      if (!session.firstConnectErrorRecorded) {
        session.firstConnectErrorRecorded = true;
        counters.clientsWithConnectErrors += 1;
      }
    });

    socket.on("disconnect", (reason) => {
      session.awaitingAssignment = false;
      if (session.assignmentTimer) {
        clearTimeout(session.assignmentTimer);
        session.assignmentTimer = null;
      }
      if (
        !session.intentionalDisconnect &&
        session.connectedOnce &&
        reason !== "io client disconnect"
      ) {
        session.unexpectedDisconnects += 1;
        counters.unexpectedDisconnects += 1;
      }
    });

    socket.io.on("reconnect_attempt", () => {
      counters.reconnectionAttempts += 1;
    });

    socket.io.on("reconnect_error", () => {
      counters.reconnectionErrors += 1;
    });

    socket.io.on("reconnect_failed", () => {
      counters.reconnectionFailures += 1;
      requestStop(`Socket.IO reconnection attempts exhausted for ${session.label}.`);
    });

    socket.connect();

    await waitForReady(session, sessionDeadline, stopSignal);

    return { success: true, session };
  } catch (error) {
    counters.startupFailures += 1;
    const session = sessions.find((item) => item.label === client.label);
    if (
      !stopSignal.aborted &&
      session?.socket.connected &&
      session.awaitingAssignment &&
      session.assignmentFailures === 0
    ) {
      recordAssignmentFailure(
        session,
        counters,
        requestStop,
        "readiness deadline exceeded",
      );
    }

    return {
      success: false,
      label: client.label,
      error: error?.message || "Unknown startup failure.",
    };
  }
}

function getActiveCount(sessions) {
  return sessions.filter(
    (session) => session.socket.connected,
  ).length;
}

function createCounters() {
  return {
    loginFailures: 0,
    invalidLoginResponses: 0,
    startupFailures: 0,
    uniqueSuccessfulConnections: 0,
    uniqueValidAssignmentConfirmations: 0,
    connectErrorEvents: 0,
    clientsWithConnectErrors: 0,
    unexpectedDisconnects: 0,
    reconnectionAttempts: 0,
    successfulReconnections: 0,
    reconnectionFailures: 0,
    reconnectionErrors: 0,
    assignmentFailures: 0,
    reconnectionAssignmentConfirmations: 0,
  };
}

async function main({
  env = process.env,
  accounts: suppliedAccounts,
  fetchImpl = globalThis.fetch,
  ioFactory = io,
  processRef = process,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  stopFilePollMs = 1000,
  logger = console,
} = {}) {
  const {
    configuredProfile,
    stage,
    holdMs,
    rampMs,
    requestTimeoutMs,
    reconnectionAttempts,
    baseUrl,
  } = resolveRunConfig(env);
  const accounts = suppliedAccounts
    ? validateAccounts(suppliedAccounts)
    : readAccounts(env);

  if (accounts.length < stage) {
    throw new Error(
      `This test requires ${stage} unique accounts; only ${accounts.length} are available.`,
    );
  }

  const clients = assignVirtualClients(accounts, stage);
  const uniqueClientEmails = new Set(
    clients.map((client) => client.account.email.trim().toLowerCase()),
  );

  if (uniqueClientEmails.size !== stage) {
    throw new Error("Account reuse detected. Test aborted.");
  }

  const sessions = [];
  const counters = createCounters();
  const clientResults = [];
  const activeSamples = [];
  const assignmentLatencies = [];

  const testStartedAt = Date.now();
  const startupDeadline = testStartedAt + rampMs + requestTimeoutMs;

  let holdStartedAt = null;
  let holdEndedAt = null;
  let holdCompleted = false;
  let cleanupCompleted = false;
  let activeAtEnd = null;
  let fatalError = null;
  const stopController = new AbortController();
  let stopReason = null;
  const requestStop = (reason) => {
    if (stopController.signal.aborted) return;
    stopReason = reason;
    stopController.abort(new Error(reason));
    logger.error(`Emergency stop requested: ${reason}`);
  };
  const onSigint = () => requestStop("received SIGINT (Ctrl+C)");
  const onSigterm = () => requestStop("received SIGTERM");
  const stopFile = env.BTMS_CAPACITY_STOP_FILE
    ? path.resolve(env.BTMS_CAPACITY_STOP_FILE)
    : null;
  let stopFileWatcher = null;

  try {
    processRef.once("SIGINT", onSigint);
    processRef.once("SIGTERM", onSigterm);
    if (stopFile) {
      stopFileWatcher = setIntervalFn(() => {
        if (fs.existsSync(stopFile)) {
          requestStop("emergency-stop file detected");
        }
      }, stopFilePollMs);
    }

    if (stopFile && fs.existsSync(stopFile)) {
      requestStop("emergency-stop file already exists");
    }

    logger.warn(
      "Capacity testing can degrade the target service. Confirm the target and monitor it throughout the run.",
    );
    logger.log(
      `Starting ${stage}-client Socket.IO test against approved target.`,
    );

    const context = {
      baseUrl,
      rampMs,
      clientsCount: stage,
      requestTimeoutMs,
      reconnectionAttempts,
      sessions,
      counters,
      startupDeadline,
      stopSignal: stopController.signal,
      requestStop,
      assignmentLatencies,
      ioFactory,
      fetchImpl,
    };

    const startupResults = await Promise.all(
      clients.map((client, index) =>
        startClient(client, index, context),
      ),
    );

    clientResults.push(...startupResults);

    if (stopController.signal.aborted) {
      throw new Error(stopReason || "Emergency stop requested.");
    }

    const readyClients = startupResults.filter(
      (result) => result.success,
    ).length;

    const startupFailures = startupResults
      .filter((result) => !result.success)
      .map((result) => ({
        client: result.label,
        reason: result.error,
      }));

    logger.log(
      `Readiness: ${readyClients}/${stage} students connected and assigned.`,
    );

    if (readyClients !== stage) {
      throw new Error("Endurance phase aborted because not all planned students became ready.");
    }

    if (
      counters.uniqueSuccessfulConnections !== stage ||
      counters.uniqueValidAssignmentConfirmations !== stage
    ) {
      throw new Error("Unique connection or assignment confirmation count did not match the planned clients.");
    }

    // The one-hour endurance clock starts only after every client is ready.
    holdStartedAt = Date.now();
    const holdDeadline = holdStartedAt + holdMs;

    activeSamples.push({
      elapsedSeconds: 0,
      activeConnections: getActiveCount(sessions),
      unexpectedDisconnections: counters.unexpectedDisconnects,
      reconnectionAttempts: counters.reconnectionAttempts,
      successfulReconnections: counters.successfulReconnections,
      reconnectionFailures: counters.reconnectionFailures,
      reconnectionErrors: counters.reconnectionErrors,
      reconnectionAssignmentConfirmations:
        counters.reconnectionAssignmentConfirmations,
      assignmentFailures: counters.assignmentFailures,
      connectionToAssignmentSnapshotLatency:
        summarizeLatencies(assignmentLatencies),
    });

    logger.log(
      `All ${stage} clients are ready. Starting ${Math.round(holdMs / 60000)}-minute hold.`,
    );

    while (Date.now() < holdDeadline) {
      const waitMs = Math.min(
        30000,
        remainingMs(holdDeadline),
      );

      if (waitMs <= 0) break;

      await sleep(waitMs, stopController.signal);

      activeSamples.push({
        elapsedSeconds: Number(
          ((Date.now() - holdStartedAt) / 1000).toFixed(1),
        ),
        activeConnections: getActiveCount(sessions),
        unexpectedDisconnections: counters.unexpectedDisconnects,
        reconnectionAttempts: counters.reconnectionAttempts,
        successfulReconnections: counters.successfulReconnections,
        reconnectionFailures: counters.reconnectionFailures,
        reconnectionErrors: counters.reconnectionErrors,
        reconnectionAssignmentConfirmations:
          counters.reconnectionAssignmentConfirmations,
        assignmentFailures: counters.assignmentFailures,
        connectionToAssignmentSnapshotLatency:
          summarizeLatencies(assignmentLatencies),
      });

      const latest = activeSamples[activeSamples.length - 1];

      logger.log(
        `Elapsed ${latest.elapsedSeconds}s | Active ${latest.activeConnections}/${stage} | Unexpected disconnects ${counters.unexpectedDisconnects} | Reconnects ${latest.successfulReconnections}/${latest.reconnectionAttempts} attempts (${latest.reconnectionFailures} failed) | Assignment failures ${latest.assignmentFailures} | Connection-to-assignment snapshot p95 ${latest.connectionToAssignmentSnapshotLatency.p95Ms ?? "n/a"}ms`,
      );
    }

    holdEndedAt = Date.now();
    holdCompleted = holdEndedAt >= holdDeadline;
  } catch (error) {
    fatalError = error?.message || "Unexpected test failure.";
  } finally {
    try {
      activeAtEnd = getActiveCount(sessions);
      cleanupSockets(sessions);
      cleanupCompleted = true;
    } catch (error) {
      fatalError = [fatalError, error?.message || "Socket cleanup failed."]
        .filter(Boolean)
        .join("; ");
    } finally {
      try {
        if (stopFileWatcher) clearIntervalFn(stopFileWatcher);
      } finally {
        processRef.removeListener("SIGINT", onSigint);
        processRef.removeListener("SIGTERM", onSigterm);
      }
    }
  }

  const actualHoldDurationMs =
    holdStartedAt && holdEndedAt
      ? holdEndedAt - holdStartedAt
      : 0;

  const minimumActiveAtEnd = Math.ceil(stage * 0.99);
  const maximumUnexpectedDisconnects = Math.floor(stage * 0.01);

  const readinessPassed =
    counters.uniqueSuccessfulConnections === stage &&
    counters.uniqueValidAssignmentConfirmations === stage;

  const endurancePassed =
    holdCompleted &&
    readinessPassed &&
    activeAtEnd >= minimumActiveAtEnd &&
    counters.unexpectedDisconnects <= maximumUnexpectedDisconnects;

  const report = {
    test: "node_socket_io_capacity",
    targetHostname: new URL(baseUrl).hostname,
    environment: "approved staging or local target",
    plannedClients: stage,
    uniqueAccountsUsed: uniqueClientEmails.size,
    accountReuseCount: 0,
    rampDurationMs: rampMs,
    requestedHoldDurationMs: holdMs,
    profile: configuredProfile || null,
    actualHoldDurationMs,
    holdStartedOnlyAfterAllClientsReady: holdStartedAt !== null,
    holdCompleted,
    readinessPassed,
    endurancePassed: !fatalError && endurancePassed,
    fatalError,
    metrics: {
      loginFailures: counters.loginFailures,
      invalidLoginResponses: counters.invalidLoginResponses,
      startupFailures: counters.startupFailures,
      uniqueSuccessfulConnections:
        counters.uniqueSuccessfulConnections,
      uniqueValidAssignmentConfirmations:
        counters.uniqueValidAssignmentConfirmations,
      connectErrorEvents: counters.connectErrorEvents,
      clientsWithConnectErrors: counters.clientsWithConnectErrors,
      unexpectedDisconnects: counters.unexpectedDisconnects,
      reconnectionAttempts: counters.reconnectionAttempts,
      successfulReconnections: counters.successfulReconnections,
      reconnectionFailures: counters.reconnectionFailures,
      reconnectionErrors: counters.reconnectionErrors,
      assignmentFailures: counters.assignmentFailures,
      reconnectionAssignmentConfirmations:
        counters.reconnectionAssignmentConfirmations,
      connectionToAssignmentSnapshotLatency:
        summarizeLatencies(assignmentLatencies),
      activeAtEnd,
      minimumRequiredActiveAtEnd: minimumActiveAtEnd,
      maximumAllowedUnexpectedDisconnects:
        maximumUnexpectedDisconnects,
    },
    activeConnectionSamples: activeSamples,
    backendResourceMetrics: {
      cpu: null,
      memory: null,
      collectionNote: "Backend CPU and memory are not exposed by this harness; collect them externally from the Render service metrics.",
    },
    emergencyStop: {
      signalHandlers: ["SIGINT", "SIGTERM"],
      fileConfigured: stopFile !== null,
      fileDetectionIntervalMs: stopFile ? stopFilePollMs : null,
      requested: stopController.signal.aborted,
      reason: stopReason,
    },
    startupFailures: clientResults
      .filter((result) => !result.success)
      .map((result) => ({
        client: result.label,
        reason: result.error,
      })),
    cleanupCompleted,
    totalElapsedMs: Date.now() - testStartedAt,
    completedAt: new Date().toISOString(),
  };

  const reportJson = JSON.stringify(report, null, 2);

  logger.log("\nCAPACITY TEST REPORT");
  logger.log(reportJson);

  if (env.REPORT_FILE) {
    const reportPath = path.resolve(env.REPORT_FILE);
    fs.writeFileSync(reportPath, `${reportJson}\n`, "utf8");
    logger.log(`Report saved to: ${reportPath}`);
  }

  return report;
}

if (require.main === module) {
  main()
    .then((report) => {
      if (!report.endurancePassed) process.exitCode = 1;
    })
    .catch((error) => {
      console.error(
        `Socket capacity test not started: ${error?.message || error}`,
      );
      process.exitCode = 1;
    });
}

module.exports = { main, resolveRunConfig };
