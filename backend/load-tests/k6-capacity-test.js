"use strict";
// Grafana k6 capacity test for BTMS (local backend on port 5000 only).
// Usage: k6 run backend/load-tests/k6-capacity-test.js
import http from "k6/http";
import { check, group, sleep } from "k6";
import { SharedArray } from "k6/data";
import { Rate, Trend } from "k6/metrics";

const loginFailRate = new Rate("login_failures");
const apiFailRate = new Rate("api_failures");
const loginDuration = new Trend("login_duration_ms", true);
const apiDuration = new Trend("api_duration_ms", true);

const accounts = new SharedArray("accounts", function () {
  return JSON.parse(open("./accounts.json")).accounts;
});

const BASE_URL = __ENV.BASE_URL || "http://127.0.0.1:5000";

export const options = {
  scenarios: {
    ramping_students: {
      executor: "ramping-vus",
      startVUs: 0,
      stages: [
        { duration: "30s", target: 20 },
        { duration: "1m", target: 50 },
        { duration: "1m", target: 100 },
        { duration: "2m", target: 100 },
        { duration: "30s", target: 0 },
      ],
      gracefulRampDown: "15s",
    },
  },
  thresholds: {
    login_failures: ["rate<0.01"],
    api_failures: ["rate<0.01"],
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<2000"],
  },
};

function login(account) {
  const res = http.post(
    `${BASE_URL}/api/auth/login`,
    JSON.stringify({ email: account.email, password: account.password }),
    { headers: { "Content-Type": "application/json" } },
  );
  loginDuration.add(res.timings.duration);
  const ok = check(res, {
    "login status 200": (r) => r.status === 200,
    "token present": (r) => r.json("token") !== undefined,
  });
  loginFailRate.add(!ok);
  return ok ? res.json("token") : null;
}

export default function () {
  const account = accounts[__VU % accounts.length];

  group("login", function () {
    const token = login(account);
    if (!token) return;

    const params = {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    };

    group("authenticated apis", function () {
      const buses = http.get(`${BASE_URL}/api/bus/get-all-buses`, params);
      apiDuration.add(buses.timings.duration);
      apiFailRate.add(buses.status !== 200);

      const busList = buses.json("buses") || [];
      if (busList.length > 0) {
        const busNo =
          busList[0].busNumber || busList[0].bus_number || busList[0].busNo;
        if (busNo) {
          const loc = http.get(
            `${BASE_URL}/api/bus/location/${encodeURIComponent(busNo)}`,
            params,
          );
          apiDuration.add(loc.timings.duration);
          apiFailRate.add(loc.status >= 500);

          const routes = http.get(
            `${BASE_URL}/api/bus/routes/${encodeURIComponent(busNo)}`,
            params,
          );
          apiDuration.add(routes.timings.duration);
          apiFailRate.add(routes.status >= 500);
        }
      }
    });
  });

  sleep(1);
}
