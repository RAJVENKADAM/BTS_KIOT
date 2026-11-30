# BTMS capacity test preparation

These are manual, bounded test runners. They are never imported or launched by
the application, `npm test`, or another runner. **Production is permanently
blocked in code.** There is no production confirmation variable or interactive
bypass. No production load test is authorized by this documentation.

## Runners and fixtures

- `student-login-capacity-test.js` sends one concurrent login request for each
  of exactly 50 unique accounts in the Git-ignored
  `student-login-capacity-accounts.json`.
- `student-capacity-test.js` runs exactly one selected `login`, `active`,
  `endurance`, or `recovery` scenario per invocation at one stage (20, 50,
  100, 250, or 500 virtual clients). Its Git-ignored `accounts.json` fixture
  may contain fewer accounts than virtual clients. The runner reports unique
  accounts and reuse separately: 500 clients backed by 20 accounts means 20
  distinct students and 480 reused virtual-client assignments, not 500
  students. Active clients log in once per unique account and reuse JWTs for
  separate sockets; the login scenario sends one login per virtual client and
  cycles through fixture accounts.
- `combined-student-capacity-test.cjs` runs a fixed combined profile.
  With `BTMS_CAPACITY_PROFILE` unset, it uses the default: 150 unique accounts,
  a 60-second ramp, and a 60-minute hold after all students have authenticated,
  connected, and received their assigned-bus confirmation. Set
  `BTMS_CAPACITY_PROFILE=SMOKE_20_2_MINUTES` to select the smoke profile: 20
  unique accounts, a 10-second ramp, and a 2-minute hold.
  `STEP_20_2_MINUTES`, `STEP_40_2_MINUTES`, `STEP_60_2_MINUTES`,
  `STEP_100_2_MINUTES`, and `STEP_150_2_MINUTES` are the comparable
  2-minute capacity-screen profiles; they use a 60-second ramp and reconnect
  5% of their clients.
  Login POSTs use a bounded 120-second timeout; periodic authenticated GETs
  retain their 15-second timeout. Exact HTTP 503 responses with code
  `AUTH_BUSY` are retried up to three times within a 120-second per-student
  login-sequence deadline, honoring `Retry-After` plus 0-250ms jitter.
  Rate limits, generic server errors, malformed responses, and transport
  failures are not retried. Reports separate logical students from physical
  login POSTs, retain the AUTH_BUSY/backpressure counts, and include each
  successful student's initial-attempt-to-login duration and percentile
  summary. Read-only HTTP latency is reported separately for each endpoint,
  including p50, p90, p95, p99, maximum, and successful sample count. Each
  endpoint needs at least five successful samples and must have p95 at or
  below 2,000 ms; otherwise its latency result is INCONCLUSIVE or FAIL, and the
  overall run cannot pass. Any independent HTTP failure fails HTTP reliability
  regardless of latency. The target can be configured with
  `BTMS_CAPACITY_HTTP_P95_TARGET_MS`; keep it at 2000 for every profile in one
  capacity campaign and do not adjust it to make a run pass. A transient
  AUTH_BUSY followed by success remains visible in the report and is not
  counted as a final login failure.
  During the hold each client makes one authenticated GET per minute, rotating
  through `/api/bus/my-assignment`, `/api/bus/routes/:busNo`, and
  `/api/bus/location/:busNo`. It intentionally does not use the admin-only
  bus-list endpoint. Five percent of clients each perform one controlled
  reconnect and must receive a fresh assignment confirmation (8 in the default
  profile, 1 in smoke). The smoke reconnect begins 30 seconds into the hold.
  Location
  delivery is counted only when a client actually receives `locationUpdate`
  with the GPS publisher's event ID, bus ID, target room, location version,
  provider timestamp, online state, and valid coordinates. For each event, the
  runner compares actual recipients with connected clients whose server-
  confirmed assigned-bus room matches the event bus at publication time.
  Students on other buses, or with no eligible event, are not marked as
  delivery failures. If valid live GPS data exists, every eligible recipient
  must receive its assigned-bus event for GPS delivery to pass. GPS reporting
  is separate from the core HTTP/Socket.IO capacity result.
  Student sockets are authorized and
  joined to their server-resolved `assigned_bus_<id>` room by the backend;
  the runner does not emit a room-join or location-request event, manufacture
  GPS events, or count HTTP data as socket delivery. Each profile uses the
  number of unique entries it requires from the existing local `accounts.json`
  fixture and aborts if fewer are available. It does not write
  student/business data or log out/revoke the accounts after the run.
  If no valid live GPS source data is available, GPS is reported as
  `NOT_TESTED` with that reason; this alone does not fail core capacity.
  Delivery failures for valid eligible events are reported as GPS `FAIL`
  without being folded into the core HTTP/Socket.IO result.

Use only authorized, dedicated test identities. Never put real student
passwords, production credentials, or tokens in source control. The scripts
do not print credentials, email addresses, tokens, complete response bodies,
or location coordinates. The combined runner records only sanitized, capped
failure excerpts. The scripts do not create or mutate accounts, request GPS
provider updates, or execute database migrations. Local cleanup disconnects
their sockets and does not revoke JWTs.

## Target safety

The default target is `http://127.0.0.1:5000`. HTTP is permitted only on
`localhost`, IPv4 loopback, or IPv6 loopback, and only on backend port 5000.
Remote targets require HTTPS on the default port, an exact hostname in
`BTMS_CAPACITY_STAGING_HOSTS`, and `BTMS_CAPACITY_CONFIRM_STAGING=YES`.
Hostnames are normalized for case, trailing dots, and URL/IDNA parsing before
comparison. `bts-kiot.onrender.com` is rejected regardless of case, trailing
dot, scheme, port, or confirmation variables. Arbitrary remote HTTP targets,
credentials in URLs, paths, query strings, and fragments are rejected.

The allowlist is an operator assertion, not a way to prove environment
identity. Add only an approved staging hostname whose DNS, backend
configuration, and data-sharing impact have been independently confirmed.
The currently designated staging service shares its MongoDB database with the
original deployment; load tests can therefore affect shared authentication
limiter data and database resources even though the runner performs only
read-only student HTTP requests. Do not allowlist production aliases. Remote
requests are not made by automated tests.

Required variables for an explicitly authorized staging run:

| Variable | Purpose |
|---|---|
| `BTMS_CAPACITY_BASE_URL` | Active-runner origin |
| `BTMS_LOGIN_CAPACITY_BASE_URL` | 50-account login-runner origin |
| `BTMS_CAPACITY_STAGING_HOSTS` | Comma-separated exact staging hostnames |
| `BTMS_CAPACITY_CONFIRM_STAGING` | Must equal `YES` for a remote staging run |
| `BTMS_CAPACITY_PROFILE` | Optional combined-runner profile; unset selects the default |
| `BTMS_CAPACITY_HTTP_P95_TARGET_MS` | Optional positive p95 ceiling in milliseconds; default 2000 |

No secrets are needed in these target variables. The runners read their
credentials from local Git-ignored fixture JSON files.

## Safe local commands (PowerShell)

Run synthetic runner tests without network access:

```powershell
Set-Location 'E:\My Works\College Products\BTS\backend'
node --test .\test\student-login-capacity-test.test.js
node --test .\test\student-capacity-test.test.js
node --test .\test\combined-student-capacity-test.test.js
```

For intentional local testing, first start a local backend with an isolated
test database and populate the appropriate local fixture. Review the
requested workload before running a command:

```powershell
Set-Location 'E:\My Works\College Products\BTS\backend'
node .\load-tests\student-login-capacity-test.js
node .\load-tests\student-capacity-test.js --scenario login --clients 20
node .\load-tests\student-capacity-test.js --scenario active --clients 20 --ramp-ms 60000 --hold-ms 300000
```

The 50-account runner sends 50 simultaneous login requests. The staged runner
caps virtual clients at 500, ramp input at 10 minutes, hold input at 2 hours,
HTTP/socket/event timeouts at 2 minutes, reconnection attempts at 5, and
calculated total duration (including timeout/reconnect allowance) at 2 hours.
The total-duration limit means the maximum usable hold is less than 2 hours.
Defaults use 15-second HTTP, 30-second socket, and 2-minute location-event
timeouts. Login burst, sustained authenticated sessions, recovery, and
endurance remain separate scenarios. The endurance scenario requires at least
60 minutes of hold time.

For an explicitly approved staging run, set the exact hostname and allowlist
only for the current PowerShell session, then clear the variables:

```powershell
$env:BTMS_CAPACITY_BASE_URL = 'https://<approved-staging-host>'
$env:BTMS_LOGIN_CAPACITY_BASE_URL = 'https://<approved-staging-host>'
$env:BTMS_CAPACITY_STAGING_HOSTS = '<approved-staging-host>'
$env:BTMS_CAPACITY_CONFIRM_STAGING = 'YES'
try {
    node .\load-tests\student-capacity-test.js --scenario active --clients 20 --ramp-ms 60000 --hold-ms 300000
}
finally {
    Remove-Item Env:\BTMS_CAPACITY_BASE_URL -ErrorAction SilentlyContinue
    Remove-Item Env:\BTMS_LOGIN_CAPACITY_BASE_URL -ErrorAction SilentlyContinue
    Remove-Item Env:\BTMS_CAPACITY_STAGING_HOSTS -ErrorAction SilentlyContinue
    Remove-Item Env:\BTMS_CAPACITY_CONFIRM_STAGING -ErrorAction SilentlyContinue
}
```

Load tests create real backend load and can affect other users. Automated
coverage uses synthetic accounts and injected HTTP/socket implementations;
it proves validation and runner behavior, not backend capacity or staging
isolation. Review reports and monitor the authorized test environment before
choosing another stage.

The combined runner is deliberately separate and has no workload overrides.
It requires the same exact staging-host allowlist and explicit confirmation
as the other capacity runners. Before running it, independently confirm the
target hostname, Render service authorization, and impact of the shared
MongoDB database; the allowlist is an operator assertion, not environment verification. For the
requested hostname, the manual PowerShell invocation is:

```powershell
Set-Location 'E:\My Works\College Products\BTS\backend'
$env:BTMS_CAPACITY_BASE_URL = 'https://bts-kiot-1.onrender.com'
$env:BTMS_CAPACITY_STAGING_HOSTS = 'bts-kiot-1.onrender.com'
$env:BTMS_CAPACITY_CONFIRM_STAGING = 'YES'
Remove-Item Env:\BTMS_CAPACITY_PROFILE -ErrorAction SilentlyContinue
try {
    node .\load-tests\combined-student-capacity-test.cjs
}
finally {
    Remove-Item Env:\BTMS_CAPACITY_BASE_URL -ErrorAction SilentlyContinue
    Remove-Item Env:\BTMS_CAPACITY_STAGING_HOSTS -ErrorAction SilentlyContinue
    Remove-Item Env:\BTMS_CAPACITY_CONFIRM_STAGING -ErrorAction SilentlyContinue
    Remove-Item Env:\BTMS_CAPACITY_PROFILE -ErrorAction SilentlyContinue
}
```

For the explicitly named smoke profile, use the same approved staging target
and confirmation, and set the profile before invoking the runner:

```powershell
Set-Location 'E:\My Works\College Products\BTS\backend'
$env:BTMS_CAPACITY_BASE_URL = 'https://bts-kiot-1.onrender.com'
$env:BTMS_CAPACITY_STAGING_HOSTS = 'bts-kiot-1.onrender.com'
$env:BTMS_CAPACITY_CONFIRM_STAGING = 'YES'
$env:BTMS_CAPACITY_PROFILE = 'SMOKE_20_2_MINUTES'
try {
    node .\load-tests\combined-student-capacity-test.cjs
}
finally {
    Remove-Item Env:\BTMS_CAPACITY_BASE_URL -ErrorAction SilentlyContinue
    Remove-Item Env:\BTMS_CAPACITY_STAGING_HOSTS -ErrorAction SilentlyContinue
    Remove-Item Env:\BTMS_CAPACITY_CONFIRM_STAGING -ErrorAction SilentlyContinue
    Remove-Item Env:\BTMS_CAPACITY_PROFILE -ErrorAction SilentlyContinue
}
```

The stepped profiles use the same staging safeguards and have these profile
names: `STEP_20_2_MINUTES`, `STEP_40_2_MINUTES`, `STEP_60_2_MINUTES`,
`STEP_100_2_MINUTES`, and `STEP_150_2_MINUTES`. Select one by setting
`$env:BTMS_CAPACITY_PROFILE` to its exact name before running the same command.
Complete each stage and review its report before starting the next one; never
overlap runs.

This command is manual and is not run by tests or application startup. The
runner permanently rejects the production hostname through the shared target
validator, requires the exact target hostname in the allowlist, and requires
`BTMS_CAPACITY_CONFIRM_STAGING=YES`. It stops on authentication/HTTP/socket
failures or unexpected disconnections. GPS delivery is evaluated separately
against event-specific eligible assigned-bus recipients. Absence of valid
live GPS data is reported as `NOT_TESTED` and does not by itself fail core
capacity. It writes a credential-free JSON
report under `load-tests/reports/` with the selected profile and timestamp in
the filename. Failed logins include sanitized HTTP status,
allowlisted response code/message, and a timeout/network category when no
response arrived; credentials and arbitrary response fields are excluded.
Failed read-only HTTP requests include per-request status or sanitized
transport-error details and a response-body excerpt capped at 500 characters.
Sibling requests cancelled after the first fatal error are reported separately
from independent HTTP failures; credential fields, email addresses, and
location fields are redacted from excerpts.
