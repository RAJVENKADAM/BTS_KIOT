"use strict";
const { MongoClient, Long } = require("mongodb");
require("dotenv").config();
(async () => {
  const c = new MongoClient(process.env.MONGODB_URI);
  await c.connect();
  const col = c.db().collection("gpsworkerownerships");
  const doc = {
    _id: "gps-worker",
    token: Long.fromInt(0),
    writeVersion: Long.fromInt(0),
    configVersion: Long.fromInt(0),
    state: "inactive",
    ownerId: null,
    leaseExpiresAt: new Date(0),
    updatedAt: new Date(0),
  };
  const r = await col.updateOne(
    { _id: "gps-worker" },
    { $setOnInsert: doc },
    { upsert: true },
  );
  console.log("upserted:", r.upsertedCount, "modified:", r.modifiedCount);
  console.log(JSON.stringify(await col.findOne({ _id: "gps-worker" })));
  await c.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
