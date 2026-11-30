"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { MongoClient } = require("mongodb");
const { io } = require("socket.io-client");
const { validateTarget, validateAccounts } = require("../capacity-test-core.cjs");
const { assertStagingTarget } = require("../../test/helpers/stagingGpsIntegrationSafety");

const ACCOUNT_FILE = path.resolve(__dirname, "../accounts.json");

async function loginAndConnect(baseUrl, account) {
  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ email: account.email, password: account.password }),
  });
  if (!login.ok) throw new Error("A staging synthetic-event account failed to authenticate.");
  const body = await login.json();
  if (body?.user?.role !== "student" || typeof body.token !== "string") {
    throw new Error("The staging synthetic-event account is not an active student.");
  }
  const socket = io(baseUrl, {
    path: "/socket.io",
    transports: ["websocket"],
    auth: { token: body.token },
    reconnection: false,
  });
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("connect_error", (error) => reject(error));
  });
  const assignmentResponse = await fetch(`${baseUrl}/api/bus/my-assignment`, {
    headers: {
      Authorization: `Bearer ${body.token}`,
      Accept: "application/json",
    },
  });
  if (!assignmentResponse.ok) {
    socket.disconnect();
    throw new Error("A staging synthetic-event account failed assignment initialization.");
  }
  const assignment = await assignmentResponse.json();
  return { socket, assignment };
}

async function main() {
  const staging = assertStagingTarget(process.env);
  const baseUrl = validateTarget(process.env.BASE_URL, process.env);
  const targetBusId = String(process.env.SYNTHETIC_TARGET_BUS_ID || "").trim();
  const wrongBusId = String(process.env.SYNTHETIC_WRONG_BUS_ID || "").trim();
  if (!targetBusId || !wrongBusId || targetBusId === wrongBusId) {
    throw new Error("SYNTHETIC_TARGET_BUS_ID and SYNTHETIC_WRONG_BUS_ID are required and must differ.");
  }
  const accounts = validateAccounts(
    JSON.parse(fs.readFileSync(process.env.ACCOUNT_FILE || ACCOUNT_FILE, "utf8")).accounts,
  );
  if (accounts.length < 2) throw new Error("Synthetic event test requires at least two staging accounts.");

  const targetSession = await loginAndConnect(baseUrl, accounts[0]);
  const wrongSession = await loginAndConnect(baseUrl, accounts[1]);
  const targetSocket = targetSession.socket;
  const wrongSocket = wrongSession.socket;
  let targetReceived = 0;
  let wrongReceived = 0;
  let wrongRoom = 0;
  let duplicate = 0;
  let firstDeliveryLatencyMs = null;
  const seenEventIds = new Set();
  const listener = (payload) => {
    if (payload?.source !== "synthetic-load-test") return;
    const eventId = String(payload.eventId || "");
    if (seenEventIds.has(eventId)) duplicate += 1;
    seenEventIds.add(eventId);
  };
  targetSocket.on("locationUpdate", (payload) => {
    listener(payload);
    if (payload?.source === "synthetic-load-test") {
      targetReceived += 1;
      if (firstDeliveryLatencyMs === null) firstDeliveryLatencyMs = Date.now();
    }
  });
  wrongSocket.on("locationUpdate", (payload) => {
    listener(payload);
    if (payload?.source === "synthetic-load-test") {
      wrongReceived += 1;
      wrongRoom += 1;
    }
  });

  await new Promise((resolve) => setTimeout(resolve, 3000));
  const start = Date.now();
  const client = new MongoClient(process.env.MONGODB_URI, {
    promoteLongs: false,
  });
  await client.connect();
  try {
    const db = client.db(staging.databaseName);
    const result = await db.collection("busLiveLocations").updateOne(
      { bus_id: new (require("mongodb").ObjectId)(targetBusId) },
      [
        {
          $set: {
            latitude: null,
            longitude: null,
            speed: 0,
            is_online: false,
            source: "synthetic-load-test",
            publicationPending: true,
            publicationRooms: [
              `assigned_bus_${targetBusId}`,
              `preview_${String(process.env.SYNTHETIC_TARGET_PREVIEW || "LOAD_TEST")}`,
            ],
            publicationPreviewNumber:
              String(process.env.SYNTHETIC_TARGET_PREVIEW || "LOAD_TEST"),
            publicationNextAttemptAt: null,
            publicationRetryExhausted: false,
            publicationAttempts: 0,
            publicationClaimId: null,
            publicationClaimUntil: null,
            publicationCreatedAt: "$$NOW",
          },
        },
        {
          $set: {
            locationVersion: {
              $add: [{ $ifNull: ["$locationVersion", 0] }, 1],
            },
          },
        },
      ],
    );
    if (result.matchedCount !== 1) throw new Error("Synthetic staging bus location record was not found.");
  } finally {
    await client.close();
  }

  await new Promise((resolve) => setTimeout(resolve, 10000));
  if (firstDeliveryLatencyMs !== null) firstDeliveryLatencyMs -= start;
  targetSocket.disconnect();
  wrongSocket.disconnect();
  console.log(JSON.stringify({
    test: "synthetic_location_event_distribution",
    database: staging.databaseName,
    publicationQueued: true,
    publishedEvents: targetReceived > 0 ? 1 : 0,
    targetBusEventsReceived: targetReceived,
    wrongBusEventsReceived: wrongRoom,
    duplicateEvents: duplicate,
    clientsReceivingZeroEvents: targetReceived === 0 ? 1 : 0,
    deliveryLatencyMs: firstDeliveryLatencyMs,
  }));
  if (targetReceived < 1 || wrongRoom !== 0 || duplicate !== 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`Synthetic event test not started: ${error.message}`);
  process.exitCode = 1;
});
