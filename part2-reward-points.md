# Part 2 - Reward points

## 2.1 Collections and indexes

Points are kept in lots, so we always know which points expire when. Each user has one balance document, and that document is what stops double spending. Every change is also written to an append-only transaction log. Cash from a conversion goes into the Part 1 Wallets and Ledger.

```js
// users (existing): one new field
{ _id: ObjectId, cohort: String /* e.g. "2026-03" = signup month */, ... }

// point_lots: one per earning. Tracks what is left and when it expires.
{
  _id: ObjectId,
  userId: ObjectId,
  source: { type: String /* "project" | "promo" */, refId: ObjectId },
  points: Int64, // points earned
  remaining: Int64, // not yet converted or expired
  earnedAt: Date,
  expiresAt: Date,
  status: String // "active" | "used" | "expired"
}

// point_balances: one per user. Fast balance read, and the double spend guard.
{
  _id: ObjectId, // = userId
  available: Int64, // = sum of remaining over active lots
  updatedAt: Date
}

// point_transactions: append-only log. Never updated or deleted.
{
  _id: ObjectId,
  userId: ObjectId,
  type: String, // "earn" | "convert" | "expire" | "adjust"
  points: Int64, // + for earn, - for convert and expire
  lots: [ { lotId: ObjectId, points: Int64 } ], // lots used (convert, expire)
  source: { type: String, refId: ObjectId }, // earn only
  conversionId: ObjectId, // convert only
  cashPaise: Int64, // convert only
  occurredAt: Date, // the time it counts for (for expire, the lot's expiresAt)
  createdAt: Date,
  createdBy: String // "system" or the admin's id (adjust)
}

// conversion_rates: one row per rate. Never edited. A new rate is a new row.
{
  _id: ObjectId,
  points: Int32, // e.g. 100
  paise: Int32, // e.g. 500, so 100 points = ₹5 (no floats)
  effectiveFrom: Date,
  reason: String,
  createdBy: ObjectId, // admin who set it
  createdAt: Date
}

// point_conversions: the audit record of each conversion.
{
  _id: ObjectId,
  userId: ObjectId,
  ConsistentKey: String,
  points: Int64,
  rate: { rateId: ObjectId, points: Int32, paise: Int32 }, // copy of the rate used
  cashPaise: Int64, // floor(points * rate.paise / rate.points)
  pointsTxnId: ObjectId, // the "convert" row in point_transactions
  walletLedgerId: ObjectId, // the credit row in Ledger
  status: String, // "completed" | "reversed"
  requestedAt: Date,
  client: { ip: String, appVersion: String, deviceId: String }
}
```

Indexes, and the query each one serves:

- point_lots { userId: 1, status: 1, expiresAt: 1 }: a conversion takes the user's active lots, the ones expiring soonest first.
- point_lots { expiresAt: 1 }, partial on status: "active": the daily expiry job finds lots past their date. Partial keeps the index small. The job's query must also have status: "active", or MongoDB will not use a partial index.
- point_lots { userId: 1, "source.type": 1, "source.refId": 1 } unique: one project or promo cannot give the same user points twice.
- point_balances _id (default): balance reads and the atomic debit.
- point_transactions { occurredAt: 1 }: the monthly finance report reads one month by date range.
- point_transactions { userId: 1, occurredAt: -1 }: the user's points history screen and support lookups.
- conversion_rates { effectiveFrom: -1 }: the current rate, which is the first row with effectiveFrom <= now.
- point_conversions { userId: 1, ConsistentKey: 1 } unique: a retry gets the first conversion back and cannot create a second one.
- point_conversions { userId: 1, requestedAt: -1 }: audit and support, all conversions for one user.
- point_conversions { "rate.rateId": 1 }: audit, every conversion made at a given rate.

## 2.2 Monthly finance report

The pipeline is in code/monthly-report.js. It reads one month of point_transactions through the occurredAt index, then makes one row per user with points earned, converted and expired, and the user's cohort.

A few points about it:

- Expiry rows use the lot's expiresAt as occurredAt. So if the expiry job runs late, the points still count in the right month.
- Months are in India time (IST), not UTC. With UTC, the first 5.5 hours of every month in India would be counted in the month before.
- Run it after the month's last expiry job has finished, on a secondary or an Atlas analytics node, so it never slows down the live app.

## 2.3 Stopping a double conversion

Each conversion runs in one MongoDB transaction, and its first write is an atomic, conditional debit on the user's single balance document: updateOne({ _id: userId, available: { $gte: n } }, { $inc: { available: -n } }). When two requests come together, both try to change that same document, so MongoDB lets only one of them commit. The other one gets a write conflict and runs again from the start, and by then available is too low, the condition fails and that request is rejected. The lots are reduced in the same transaction, each with its own condition (remaining: { $gte: x }), and the expiry job also goes through the same balance document, so a conversion and an expiry cannot take the same points either. App retries carry an Consistent key, and the unique index on { userId, ConsistentKey } makes a retry return the first conversion instead of creating a new one. The points debit, the wallet credit and both ledger rows commit together, so points can never disappear without cash arriving, or the other way round.
