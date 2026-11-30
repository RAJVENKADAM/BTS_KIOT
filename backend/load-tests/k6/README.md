# BTMS k6 and Socket.IO load tests

The k6 script tests HTTP authentication and `/api/bus/my-assignment`. k6 is not used as a Socket.IO client.

Socket.IO capacity is measured by `student-socket-capacity.cjs` using the existing `socket.io-client` dependency.
It uses WebSocket transport, authenticates with `auth.token`, waits for the server-assigned `assigned_bus_<busId>` room,
and never emits `join-bus` for students.

`synthetic-event-distribution.cjs` is staging-only and requires the exact
`bts_staging_db` MongoDB guard. It labels persisted test state as
`synthetic-load-test` and marks one staging bus location record as publication
pending; it does not inject coordinates into production. It reports `publishedEvents`
only after a real publisher/Socket.IO delivery is observed, not when a database
write is merely queued.

Credentials come only from a local account JSON file. The runner never prints credentials or JWTs.
The stage sequence is 20, 50, 100, 150, 200, 250, 300, 400, and 500 clients. A stage is stopped on k6 thresholds
or on the Node Socket.IO failure thresholds.

Required staging variables:

- `BTMS_CAPACITY_BASE_URL`
- `BTMS_CAPACITY_STAGING_HOSTS`
- `BTMS_CAPACITY_CONFIRM_STAGING=YES`
- `BTMS_DATABASE_ENVIRONMENT=staging`
- `BTMS_STAGING_DB_NAME=bts_staging_db`
- `BTMS_STAGING_MONGODB_HOST=rajvenkadam.hm6bni0.mongodb.net`
- `MONGODB_URI` (only in the local process of a staging database verification step)

Run:

```powershell
Set-Location .\backend
powershell -ExecutionPolicy Bypass -File .\load-tests\k6\run-staging-tests.ps1
```

The production hostname `bts-kiot.onrender.com` is permanently rejected. No test may run until the target hostname,
database environment, staging database name, and MongoDB host are positively verified. The 500-client value represents
concurrent socket sessions only; account reuse is reported separately.
