# Part 1 - Code review of the withdraw handler

## 1.1 Problems, most dangerous first

The top two let anyone create money or get paid twice. Number 3 makes users lose money. The rest cause crashes, gaps in the data and slow requests, and the slow requests set off the app's retries.

### 1. A negative amount adds money to the wallet. Severity: critical.

What goes wrong: amount comes straight from the body and nobody checks it. Send amount = -50000 and the check balance >= -50000 passes. Then balance - (-50000) makes the balance go up by ₹50,000. The gateway will most likely reject a negative payout, but by then the balance has already gone up and nothing undoes it.

When it bites: A curious user opens a proxy tool like Charles or Burp and changes the amount. It takes one request, works every time, and they can repeat it as much as they like. Then they withdraw the fake money for real. Tricks like this spread very fast in teen groups.

Fix: Accept only a positive whole number of paise, with a minimum and a maximum. Anything else gets a 400. Check the type of every field, so a string like "100" or an object like {"$gt": 0} is refused.

### 2. Check-then-set race: two requests can both pass the balance check. Severity: critical.

What goes wrong: The code reads the balance, checks it in Node, and then writes a fixed number with $set. If two requests come at the same moment, both read ₹1,000, both pass and both write ₹0. The wallet is debited only once, but two payouts of ₹1,000 go out. The $set also wipes out any credit that came in between, for example a project reward.

When it bites: The user double-taps the button, or the app retries while the first request is still running. On payout day the database is slow, so the gap between the read and the write gets bigger. Someone can also fire 10 requests together on purpose.

Fix: One atomic, conditional update:

```js
Wallets.findOneAndUpdate(
  { userId, balance: { $gte: amount } },
  { $inc: { balance: -amount } }
)
```

If it returns nothing, the balance was too low. Never read, calculate and then $set.

### 3. The payout call is not awaited, and its errors are swallowed. Severity: critical.

What goes wrong: gateway.createPayout() has no await, so the try/catch around it catches nothing. If the call fails, it becomes an unhandled promise rejection, and from Node 15 onwards that crashes the whole process by default. Even with await, the catch block only logs. The code still writes a "withdrawal" ledger row and returns ok: true.

When it bites: Payout day. The gateway is slow, rate-limits us, or our payout account with the gateway runs low. Every failed payout is a user who got debited but not paid, and we keep no record of it. Each crash also kills other requests in the middle. This matches the Part 3 complaints exactly.

Fix: Save a withdrawal record with a status (PENDING, PROCESSING, SENT, then PAID or FAILED). Await the gateway with a timeout. Refund only when the gateway clearly says the payout failed. If we don't know the result, like on a timeout, don't refund. Check with the gateway later.

### 4. No Consistent, and the app retries every timeout. Severity: high.

What goes wrong: The server cannot tell a retry from a new withdrawal. The reference 'WD-' + Date.now() changes on every call, so the gateway cannot catch the duplicate either.

When it bites: The slow history query (number 7) pushes the request past the app's timeout after the money has already moved. The app sends the same request again, and the user is debited and paid a second time. If the balance is now too low, the retry says "insufficient balance", the user thinks the first one failed and calls support.

Fix: The app sends an Consistent-Key header, one UUID per withdrawal, reused on every retry. We store it with a unique index on { userId, ConsistentKey }. A repeat gets the first result back. The gateway reference is built from our own withdrawal id, so it never changes.

### 5. No authentication check: userId comes from the body. Severity: high.

What goes wrong: Nothing checks that the caller is that user. A body like {"userId": {"$ne": null}} even matches some random user (NoSQL injection).

When it bites: Someone loops over user ids and withdraws everyone's balance, or reads everyone's full history. ObjectIds are partly guessable because they start with a timestamp. These are financial records of minors, so it is also a serious legal problem under India's data protection law. I have ranked this below 1 to 4 only because the money still goes to the owner's own bank account. If any other endpoint lets someone change the bank account, this becomes number 1.

Fix: Take the user id only from the verified session or JWT (req.user.id), never from the body. Add rate limits per user and per IP.

### 6. No transaction, and the steps run in a risky order. Severity: high.

What goes wrong: The wallet update, the payout and the ledger insert are separate steps. If anything fails in between, the data is left half done. Money is also sent before the ledger row exists.

When it bites: The process crashes (number 3) or a deploy restarts it just after the debit. The balance is lower but there is no ledger row, so finance cannot explain the gap. Or the ledger insert fails after the payout went out: the app gets a 500, retries, and the user is paid twice.

Fix: Do the wallet debit, the ledger row and the withdrawal record in one MongoDB transaction. Call the gateway only after the commit, from a worker that reads the saved record.

### 7. A full scan of 40M ledger rows on every withdrawal. Severity: high, because it causes outages and feeds number 4.

What goes wrong: Ledger.find({ userId }).sort({ createdAt: -1 }) has no index to use, so MongoDB reads all 40M documents and sorts them in memory. It also sends the user's whole history back in the response. With the native driver, find() returns a cursor, not an array, so history is not even the data. It needs .toArray().

When it bites: Payout day brings many withdrawals together, so many full scans run together. Database CPU hits 100% and every endpoint slows down. Requests time out, the app retries, and number 4 kicks in. I think this is the most likely reason for the jump from 300 ms to 11 s in Part 3.

Fix: Remove history from this response. Serve it from its own endpoint with paging (.limit(20)) and an index on { userId: 1, createdAt: -1 }. Also add a unique index on Wallets.userId, so each lookup is fast and each user has only one wallet.

### 8. Money is stored as floating point numbers. Severity: medium.

What goes wrong: amount * 1.0 does nothing. Floats cannot hold paise exactly: 0.7 + 0.1 gives 0.7999999999999999.

When it bites: A user earns ₹0.70 and then ₹0.10, then asks to withdraw ₹0.80, and gets "insufficient balance". Across millions of rows, our totals never match the bank statement.

Fix: Store and calculate in whole paise (integers). Convert to rupees only for display.

### 9. Missing null checks and business checks. Severity: medium.

What goes wrong: If the wallet is missing, wallet.balance throws and the app gets a 500 (and retries). If user.bankAccount is empty, we send a payout to undefined. Nothing checks if the user is blocked, if KYC or guardian consent is done, or if the amount is within the daily limit.

When it bites: Someone takes over an account, adds a new bank account and empties the wallet in minutes. A blocked fraud account can still withdraw.

Fix: Check the user's status and a verified bank account. Add per-request and daily limits, and a waiting period after a bank account change.

### 10. The gateway reference is not unique and is never saved. Severity: medium.

What goes wrong: Two servers can create the same 'WD-' + Date.now() in the same millisecond. We also never store the reference.

When it bites: The gateway rejects the second payout as a duplicate, nobody handles that error, and the user is debited but not paid. Later, support cannot match a complaint to a payout on the gateway.

Fix: Use our withdrawal _id as the reference and save it on the record.

### 11. Weak response and logging. Severity: low, but it makes every incident worse.

What goes wrong: The API says ok: true before the money has moved. console.log(e) may print bank details into the logs. Logs have no user id or withdrawal id, and no alert fires when payouts fail.

When it bites: During an incident, nobody can tell which users were hit.

Fix: Return 202 with the withdrawal id and status. Use structured logs with ids and masked account numbers. Alert when the payout failure rate goes up.

## 1.2 The rewrite

The code is in code/withdraw.js.

The handler now does only two things, in one transaction: it saves a withdrawal record and debits the wallet. A worker sends the money after that. Every step is safe to retry.

What changes for the app and the API:

- The user id comes only from the login token. The body is { amountPaise }, in whole paise.
- The app sends an Consistent-Key header: one UUID per withdrawal, reused on every retry.
- The reply is 202 Accepted with a withdrawal id and a status. The app checks progress with GET /api/wallet/withdrawals/:id.
- A new withdrawals collection keeps the status of each payout.
- Money goes back to the wallet only when the gateway clearly says the payout failed. If the result is unknown, the reconciler asks the gateway first.

How a withdrawal moves between statuses:

```
PENDING -> PROCESSING : the worker claims it
PROCESSING -> SENT : the gateway accepted it
PROCESSING -> FAILED : the gateway clearly rejected it, money goes back to the wallet
PROCESSING -> UNKNOWN : timeout or 5xx, no refund yet
UNKNOWN -> PAID or FAILED : the reconciler asks the gateway and applies what it says
UNKNOWN -> PENDING : the payout never reached the gateway, so the reconciler sends it again
SENT -> PAID : webhook says processed
SENT -> FAILED : webhook says failed, money goes back to the wallet
PAID -> REVERSED : the bank sent the money back, money goes back to the wallet
```

A timeout never leads straight to a refund. If we refund and the payout lands later, the user is paid twice.

The code has no classes. It has three kinds of functions:

- Pure functions like checkAmount, checkUser and newWithdrawal. They only check or build data, so they are easy to test.
- Small database functions like debitWallet and debitAndRecord. Each one does one job.
- Step functions like handleWithdraw. They run the steps in order. Each step returns ok(...) or fail(...), and the first fail stops the request.

### The reconciler

It fixes anything that gets stuck. It needs a scheduler, so this part is pseudocode:

```
every 5 minutes:

  // 1. Saved but never sent (the queue was down, or a worker crashed before claiming it).
  for w in Withdrawals.find({ status: 'PENDING', updatedAt < now - 2 min }):
      queuePayout(w._id)
      // While the job is still waiting, the same jobId is ignored, so no double queuing.

  // 2. Result unknown, or a worker died in the middle of the gateway call.
  for w in Withdrawals.find({ status in ['UNKNOWN', 'PROCESSING'], updatedAt < now - 10 min }):
      p = gateway.getPayoutByReference(w.gatewayReference)
      if p exists:
          applyGatewayStatus(w, p.status, p.id)    // the same function the webhook uses
      else if w.attempts < 3:
          // It never reached the gateway. Sending again is safe ONLY because
          // the gateway refuses a second payout with the same reference.
          moved = Withdrawals.updateOne(
              { _id: w._id, status: w.status },
              { $set: { status: 'PENDING', updatedAt: now } })
          if moved: queuePayout(w._id)
          // The old job was removed when it finished, so this new job is not ignored.
      else:
          alert on-call and leave it for a person

  // 3. Sent, but no final result after 24 hours.
  for w in Withdrawals.find({ status: 'SENT', updatedAt < now - 24 h }):
      ask the gateway, apply the status, alert if it is still open
```

Even if a job runs twice, only one worker can move a withdrawal from PENDING to PROCESSING, so the money is still sent once.

### Why each index exists

- Wallets { userId: 1 } unique: fast wallet lookup, and a user cannot have two wallets. If some users already have two wallets, the index build will fail, so those have to be found and merged first.
- Withdrawals { userId: 1, ConsistentKey: 1 } unique: finds a retry fast, and blocks two records for one request even when two retries run at the same moment.
- Withdrawals { gatewayReference: 1 } unique: the webhook finds the withdrawal from the gateway's reference.
- Withdrawals { status: 1, updatedAt: 1 }: the reconciler finds stuck records without a full scan.
- Ledger { userId: 1, createdAt: -1 }: serves the new paged history endpoint, and removes the 40M row scan.
- Ledger { withdrawalId: 1, type: 1 } unique, partial on withdrawalId existing: a second debit or refund row for the same withdrawal fails at the database level.

### Moving wallets to paise

The new code reads and writes Wallets.balancePaise, a whole number. Today wallets have only balance, in rupees. I would move them in a short window late at night, not on payout day:

1. Turn on the withdrawals_paused flag and stop the jobs that credit wallets (project rewards and so on) for a few minutes.
2. Fill balancePaise from balance:

```js
db.wallets.updateMany(
  { balancePaise: { $exists: false } },
  [ { $set: { balancePaise: { $toLong: { $round: [ { $multiply: ['$balance', 100] }, 0 ] } } } } ]
)
```

3. Check that no wallet is left without balancePaise, and that the total of balancePaise matches the total of balance * 100, give or take rounding.
4. Deploy the new withdraw code and every other wallet writer, all using balancePaise, together. Then switch things back on.
5. Old ledger rows stay as they are, with amount in rupees. New rows have amountPaise. The history endpoint shows both.

## 1.3 Changes to the overall design

I would make the ledger the single source of truth: append-only, double-entry and never edited. The wallet balance would just be a cached total that changes only in the same transaction as a ledger row. Payouts would move into a small separate service with its own database user, so no other code can touch a balance. Every night a job would match three numbers (the ledger, the wallet balances and the gateway's settlement report) and page someone if they don't match. Before going live I would add money controls (daily limits, fraud checks, a waiting period after a bank account change, guardian or KYC rules for minors, manual approval for big amounts), and load-test a payout day with failures on purpose: gateway timeouts, worker crashes and repeated webhooks.
