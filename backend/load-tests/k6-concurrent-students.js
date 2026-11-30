"use strict";

import http from "k6/http";
import { check, sleep } from "k6";
import { SharedArray } from "k6/data";
import { Rate, Trend } from "k6/metrics";

const accounts = new SharedArray("accounts", function () {
  return JSON.parse(open("./accounts.json")).accounts;
});

const BASE_URL = (__ENV.BASE_URL || "http://127.0.0.1:5000").replace(
  /\/+$/,
  "",
);
const TARGET_VUS = Number(__ENV.VUS || 50);
const HOLD_DURATION = __ENV.DURATION || "5m";
const THINK_TIME = Number(__ENV.THINK_TIME || 5);

const loginFailures = new Rate("login_failures");
const assignmentFailures = new Rate("assignment_failures");
const assignedRate = new Rate("assigned_assignment_rate");
const loginDuration = new Trend("login_duration_ms", true);
const assignmentDuration = new Trend("assignment_duration_ms", true);

if (!Number.isInteger(TARGET_VUS) || TARGET_VUS < 1) {
  throw new Error("VUS must be a positive integer");
}

if (accounts.length < TARGET_VUS) {
  throw new Error(
    `Need at least ${TARGET_VUS} accounts, but accounts.json contains ${accounts.length}`,
  );
}

// Each VU keeps its own token and login state.
let authToken = null;
let loginAttempted = false;

export const options = {
  scenarios: {
    concurrent_students: {
      executor: "ramping-vus",
      startVUs: 0,
      stages: [
        { duration: "30s", target: Math.max(1, Math.ceil(TARGET_VUS * 0.25)) },
        { duration: "1m", target: Math.max(1, Math.ceil(TARGET_VUS * 0.5)) },
        { duration: "1m", target: TARGET_VUS },
        { duration: HOLD_DURATION, target: TARGET_VUS },
        { duration: "1m", target: 0 },
      ],
      gracefulRampDown: "15s",
    },
  },

  thresholds: {
    login_failures: ["rate<0.01"],
    assignment_failures: ["rate<0.01"],
    assigned_assignment_rate: ["rate>0.99"],
    assignment_duration_ms: ["p(95)<2000"],
    http_req_failed: ["rate<0.01"],
  },
};

function login(account) {
  const response = http.post(
    `${BASE_URL}/api/auth/login`,
    JSON.stringify({
      email: account.email,
      password: account.password,
    }),
    {
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      tags: { endpoint: "login" },
    },
  );

  loginDuration.add(response.timings.duration);

  let token = null;

  try {
    token = response.json("token");
  } catch (_) {
    token = null;
  }

  const success = check(response, {
    "login returns HTTP 200": (r) => r.status === 200,
    "login returns JWT": () => Boolean(token),
  });

  loginFailures.add(!success);

  // Diagnostic: print only failed login responses.
  if (!success) {
    console.error(
      `LOGIN FAILURE | VU=${__VU} | STATUS=${response.status} | BODY=${response.body}`,
    );
  }

  return success ? token : null;
}

export default function () {
  const account = accounts[__VU - 1];

  // Authenticate only once per VU.
  if (!loginAttempted) {
    loginAttempted = true;
    authToken = login(account);
  }

  if (!authToken) {
    sleep(THINK_TIME);
    return;
  }

  // Actual student-facing endpoint used by the mobile app.
  const response = http.get(`${BASE_URL}/api/bus/my-assignment`, {
    headers: {
      Authorization: `Bearer ${authToken}`,
      Accept: "application/json",
    },
    tags: { endpoint: "student_my_assignment" },
  });

  assignmentDuration.add(response.timings.duration);

  let body = null;

  try {
    body = response.json();
  } catch (_) {
    body = null;
  }

  const validResponse = check(response, {
    "assignment API returns HTTP 200": (r) => r.status === 200,
    "assignment snapshot is valid": () =>
      body !== null &&
      typeof body === "object" &&
      typeof body.assignmentStatus === "string",
  });

  assignmentFailures.add(!validResponse);

  if (validResponse) {
    assignedRate.add(body.assignmentStatus !== "unassigned");
  } else {
    assignedRate.add(false);
  }

  sleep(THINK_TIME);
}
