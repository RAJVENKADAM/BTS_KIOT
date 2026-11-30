"use strict";

import http from "k6/http";
import { check, sleep } from "k6";
import { Counter, Gauge, Rate, Trend } from "k6/metrics";
import { SharedArray } from "k6/data";

const accounts = new SharedArray("student accounts", function () {
  return JSON.parse(open(__ENV.ACCOUNT_FILE || "../accounts.json")).accounts;
});

const baseUrl = (__ENV.BASE_URL || "").replace(/\/+$/, "");
const vus = Number(__ENV.CLIENTS || "20");
const rampDuration = __ENV.RAMP_DURATION || "60s";
const holdDuration = __ENV.HOLD_DURATION || "5m";

const loginSuccess = new Counter("login_success_count");
const loginFailure = new Counter("login_failure_count");
const loginLatency = new Trend("login_latency_ms", true);
const initLatency = new Trend("initialization_latency_ms", true);
const http4xx = new Counter("http_4xx_count");
const http5xx = new Counter("http_5xx_count");
const apiTimeout = new Counter("api_timeout_count");
const activeVus = new Gauge("active_student_http_vus");
const loginRate = new Rate("login_success_rate");

if (!/^https:\/\/[^/]+$/.test(baseUrl) && baseUrl !== "http://127.0.0.1:5000") {
  throw new Error("BASE_URL must be an approved staging HTTPS origin or local loopback HTTP origin.");
}
if (!Number.isInteger(vus) || vus < 1) {
  throw new Error("CLIENTS must be a positive integer.");
}
if (accounts.length === 0) {
  throw new Error("ACCOUNT_FILE must contain at least one account.");
}

export const options = {
  scenarios: {
    student_http: {
      executor: "ramping-vus",
      startVUs: 0,
      stages: [
        { duration: rampDuration, target: vus },
        { duration: holdDuration, target: vus },
        { duration: "30s", target: 0 },
      ],
      gracefulRampDown: "15s",
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<1000", "p(99)<2000"],
    login_success_rate: ["rate>0.99"],
  },
};

function classifyResponse(response) {
  if (response.status >= 400 && response.status < 500) http4xx.add(1);
  if (response.status >= 500) http5xx.add(1);
  if (response.status === 0 || response.timings.waiting === 0) apiTimeout.add(1);
}

export default function () {
  activeVus.add(1);
  const account = accounts[(__VU - 1) % accounts.length];
  const loginStarted = Date.now();
  const loginResponse = http.post(
    `${baseUrl}/api/auth/login`,
    JSON.stringify({ email: account.email, password: account.password }),
    {
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      tags: { endpoint: "login" },
      timeout: "30s",
    },
  );
  loginLatency.add(Date.now() - loginStarted);
  classifyResponse(loginResponse);

  let token = null;
  let user = null;
  try {
    const body = loginResponse.json();
    token = typeof body.token === "string" ? body.token : null;
    user = body.user;
  } catch (_) {
    token = null;
  }

  const loginOk = check(loginResponse, {
    "login status is 200": (r) => r.status === 200,
    "login returns JWT": () => Boolean(token),
    "login returns active student": () =>
      user?.role === "student" && user?.is_active === true,
  });
  loginSuccess.add(loginOk ? 1 : 0);
  loginFailure.add(loginOk ? 0 : 1);
  loginRate.add(loginOk);

  if (!loginOk || !token) {
    sleep(Number(__ENV.THINK_TIME || "5"));
    activeVus.add(-1);
    return;
  }

  const params = {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    tags: { endpoint: "student_my_assignment" },
    timeout: "30s",
  };
  const started = Date.now();
  const assignment = http.get(`${baseUrl}/api/bus/my-assignment`, params);
  initLatency.add(Date.now() - started);
  classifyResponse(assignment);

  check(assignment, {
    "assignment status is 200": (r) => r.status === 200,
    "assignment has initialized snapshot": (r) => {
      try {
        return typeof r.json()?.assignmentStatus === "string";
      } catch (_) {
        return false;
      }
    },
  });

  sleep(Number(__ENV.THINK_TIME || "5"));
  activeVus.add(-1);
}
