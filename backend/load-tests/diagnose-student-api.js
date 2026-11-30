import http from "k6/http";
import { SharedArray } from "k6/data";

const accounts = new SharedArray(
  "accounts",
  () => JSON.parse(open("./accounts.json")).accounts,
);

const BASE_URL = __ENV.BASE_URL || "http://127.0.0.1:5000";

export const options = {
  vus: 1,
  iterations: 1,
};

export default function () {
  const account = accounts[0];

  const login = http.post(
    `${BASE_URL}/api/auth/login`,
    JSON.stringify({
      email: account.email,
      password: account.password,
    }),
    {
      headers: { "Content-Type": "application/json" },
    },
  );

  console.log("LOGIN STATUS:", login.status);

  if (login.status !== 200) {
    console.log("LOGIN BODY:", login.body);
    return;
  }

  const token = login.json("token");

  const response = http.get(`${BASE_URL}/api/bus/get-all-buses`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
  });

  console.log("BUS API STATUS:", response.status);
  console.log("BUS API BODY:", response.body);
}
