# Part 3 - Payout day incident: my first 30 minutes

My first job is to stop money going out wrongly. Finding the root cause comes second. If by minute 12 I cannot show that every debit has a matching payout, I pause withdrawals.

## Minutes 0-3: take charge and protect users

- Open an incident channel and say I am leading. Ask one person to own support and status updates, so I can stay on the system.
- Give support a holding reply right away: "Your money is safe. Please don't try again. We will update you by 9:45 pm." The "don't try again" part matters, because every retry can turn into a second withdrawal.
- Ask support to log every complaint (user id, amount, time) in one shared sheet. I will need it later to match records.
- Check what changed today: deploys, config changes, notices from the gateway. If a deploy lines up with the start and has no data migration, rolling it back is my first fix.

## Minutes 3-12: look at all three sources

Gateway dashboard: is money really leaving?

- Payouts in the last 2 hours by status: processed, pending, failed, reversed. I compare the total with the number of withdrawals in our ledger.
- Top failure reasons. On payout day the usual ones are our payout account running low, rate limits (HTTP 429) and a bank being down.
- Our payout account balance, the gateway's API latency, and its status page.

MongoDB Atlas: why are requests slow?

- Metrics: Normalized System CPU, Disk IOPS, Operation Execution Time, Opcounters, Connections, and Query Targeting (documents scanned per document returned).
- Query Profiler and Performance Advisor for the slowest query shapes. I expect ledger.find({ userId }).sort({ createdAt: -1 }) doing a full collection scan.
- In mongosh:

```js
// What is running long right now, and on which collection?
db.currentOp({ active: true, secs_running: { $gte: 2 } })

// Confirm the history query scans the whole collection.
db.ledger.find({ userId: ObjectId('<id from a complaint>') })
  .sort({ createdAt: -1 })
  .explain('executionStats')
// Look for stage COLLSCAN and totalDocsExamined around 40,000,000

db.ledger.getIndexes()
db.wallets.getIndexes()
```

Application logs: what is the code doing?

```sh
# Gateway errors per minute for the last hour (log lines start with an ISO timestamp)
grep 'gateway error' app.log | cut -c1-16 | uniq -c | tail -60

# Which kinds of errors (the error object prints on the next few lines)
grep -A3 'gateway error' app.log | grep -oE 'ETIMEDOUT|ECONNRESET|429|50[0-9]|insufficient' | sort | uniq -c

# Is Node crashing? The un-awaited payout call causes unhandled rejections.
grep -c 'unhandledRejection\|UnhandledPromiseRejection' app.log
kubectl get pods -l app=api # look at the RESTARTS column
kubectl logs <pod> --previous | tail -50 # why the last one died
# On PM2 instead: pm2 list, then pm2 logs --err --lines 200
```

## Minutes 12-18: stop the bleeding, before I know the root cause

- If the gateway shows fewer payouts than our debits, or more than about 5% of payouts are failing, or I see repeat withdrawals, I pause withdrawals. The code has no feature flag, so I block that one route at nginx or the load balancer:

```
location = /api/wallet/withdraw { return 503; }
```

  then nginx -t && nginx -s reload. It needs no deploy, works at once and is easy to undo. After that, an in-app banner: "Withdrawals are paused for a short time. Your money is safe."
  Why: a late withdrawal is annoying, but a debit with no payout loses real money and trust. If none of the triggers is clear by minute 12 and complaints keep coming, I still pause. On payout day, stopping is the safe default.
- If our payout account with the gateway is low, I call finance on-call to top it up. Withdrawals stay paused till it is funded.
- If the gateway itself is slow or down, I keep the pause and raise a ticket with them. Nothing on our side fixes their outage.
- If Atlas shows full scans on the ledger and CPU above about 80%, then once the pause is on, I build the missing index:

```js
db.ledger.createIndex({ userId: 1, createdAt: -1 })
```

  From MongoDB 4.2 onwards an index build does not lock the collection for long, but it still uses CPU and disk. After the pause, the database has room for it. If CPU is still high, I use Atlas's rolling index build, one node at a time.
- After the pause, and only then, I kill the leftover long scans with db.killOp(<opid>), using the ops from currentOp. Before the pause, a killed query fails its request, the app retries, and that retry is a brand new withdrawal.
- If the logs show Node restarting because of unhandled rejections, that is the un-awaited payout call. A small hotfix (await it, catch the error, stop writing a "success" ledger row) goes out after the pause, not while money is still moving.

## Minutes 18-26: measure the damage (read only)

- Connect to a secondary or an analytics node, not the busy primary:

```sh
mongosh "<atlas-uri>&readPreference=secondary"
```

- The ledger has no createdAt index, but every _id carries its creation time. So I can read the last 3 hours through the _id index, without a full scan:

```js
const since = ObjectId(
  Math.floor((Date.now() - 3 * 3600 * 1000) / 1000).toString(16) + '0000000000000000'
);

// Same user + same amount more than once = most likely retries or race doubles
db.ledger.aggregate([
  { $match: { _id: { $gte: since }, type: 'withdrawal' } },
  { $group: {
      _id: { userId: '$userId', amount: '$amount' },
      count: { $sum: 1 },
      times: { $push: '$createdAt' }
  } },
  { $match: { count: { $gt: 1 } } },
  { $sort: { count: -1 } }
])
```

- Export the gateway's payout report for the same 3 hours as a CSV and match it with our rows. We never saved the gateway reference, so I match on bank account, amount, and time within about 2 minutes.
- The result is three lists: paid once (fine), debited but not paid (refund later, once the gateway confirms), and paid more than once (a business call on recovery).

## Minutes 26-30: update everyone and plan the next hour

- Post in the incident channel: what is paused, what we know, the numbers so far (users debited but not paid, duplicates), and the time of the next update.
- Give support a clear reply for affected users, with a time by which we will fix their balance.
- Next hour: ship the small fixes, refund only the failures the gateway has confirmed, through a reviewed script that writes ledger rows, then switch withdrawals back on while watching the gateway success rate.

## What I would not do, and why

- Refund everyone who complained. On payout day many payouts are only slow at the bank. If we refund and the payout lands later, the user is paid twice. I refund only what the gateway confirms as failed.
- Retry failed payouts by hand or by a script. This code has no Consistent, so a retry can pay twice.
- Restart or scale up the app servers as a first move. A restart kills requests in the middle, after the debit but before the ledger row. More servers mean more full scans at the same time, so the database gets even slower.
- Kill slow queries before the pause. Each killed query fails its request, and the app's retry becomes a second withdrawal.
- Run heavy investigation queries on the primary. It is already overloaded. I use a secondary and the _id time trick.
- Edit balances directly in the database. That leaves no ledger row and no audit trail. Every fix goes through a reviewed script that writes ledger entries.
- Ship the big rewrite tonight. Only small, safe changes go out during the incident. The real fix gets tested first.
- Go quiet. Without a clear message, users keep retrying and support cannot help them.
