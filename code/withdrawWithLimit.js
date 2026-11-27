// POST /api/wallet/withdraw
// Header: Idempotency-Key: <uuid made by the app, reused on every retry>
// Body:   { amountPaise: 50000 }      // whole paise; userId is NOT read from the body
//
// Functional style: no classes, no `this`. Pure functions check and build data.
// A few small functions talk to the database. Every step returns a plain
// result object, ok(...) or fail(...), instead of throwing.
//
// Daily limit: each user can withdraw at most ₹2,000 per calendar day in India time (IST).
// Today's total lives on the wallet document, next to the balance:
//   wallet.dailyWithdrawal = { day: '2026-11-27', paise: 150000 }
// One atomic update checks the balance AND today's total, and changes both together.
// So two requests at the same moment can never both squeeze under the limit.
//
// MongoDB 4.2+ (update pipelines) and Node driver v6+. Transactions need a replica set (Atlas is one).
'use strict';
const { ObjectId } = require('mongodb');
const { client, Users, Wallets, Ledger, Withdrawals } = require('./db');
const gateway = require('./gateway');
const payoutQueue = require('./payoutQueue');
const flags = require('./flags');
const logger = require('./logger');

const DAILY_LIMIT_PAISE = 2000 * 100;  // ₹2,000 per user per IST calendar day
const MIN_PAISE = 100 * 100;           // ₹100
const MAX_PAISE = DAILY_LIMIT_PAISE;   // one request can never be more than the whole daily limit
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000; // UTC+05:30; India has no daylight saving
const KEY_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const OPEN_STATUSES = ['PROCESSING', 'SENT', 'UNKNOWN'];

// ---------------------------------------------------------------------------
// 1. Result values: plain objects instead of exception classes
// ---------------------------------------------------------------------------
const ok = (value, status = 200) => ({ ok: true, status, value });
const fail = (status, code, message, details = {}) => ({ ok: false, status, code, message, details });

// Turns a result into an HTTP response.
const send = (res, result) =>
  res.status(result.status).json(
    result.ok ? result.value : { error: result.code, message: result.message, ...result.details }
  );

// ---------------------------------------------------------------------------
// 2. Pure functions: no database, no clock, no randomness. Easy to unit test.
// ---------------------------------------------------------------------------

// Only a positive whole number of paise gets through. No strings, floats or objects.
const checkAmount = (value) => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    return fail(400, 'INVALID_AMOUNT', 'amountPaise must be a whole number');
  }
  if (value < MIN_PAISE || value > MAX_PAISE) {
    return fail(400, 'AMOUNT_OUT_OF_RANGE', `amountPaise must be ${MIN_PAISE}-${MAX_PAISE}`);
  }
  return ok(value);
};

// The India calendar day of a moment, as 'YYYY-MM-DD'.
// Example: 2026-11-26T19:00:00Z is 00:30 on 27 Nov in India, so it returns '2026-11-27'.
const istDay = (date) => new Date(date.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);

// How much this wallet has already withdrawn today. A total from an older day counts as zero.
const usedToday = (wallet, today) =>
  wallet && wallet.dailyWithdrawal && wallet.dailyWithdrawal.day === today
    ? wallet.dailyWithdrawal.paise
    : 0;

const rupees = (paise) => '₹' + (paise / 100).toFixed(2);

// Only used to pick the right error message after the atomic debit said "no".
// The decision itself was already made inside the database.
const whyDebitFailed = (wallet, amountPaise, today) => {
  if (!wallet || wallet.status !== 'active') {
    return fail(403, 'WALLET_NOT_ACTIVE', 'this wallet cannot be used right now');
  }
  if (wallet.balancePaise < amountPaise) {
    return fail(400, 'INSUFFICIENT_BALANCE', 'insufficient balance');
  }
  const leftTodayPaise = Math.max(0, DAILY_LIMIT_PAISE - usedToday(wallet, today));
  return fail(
    400,
    'DAILY_LIMIT_EXCEEDED',
    `daily limit is ${rupees(DAILY_LIMIT_PAISE)}; you can withdraw ${rupees(leftTodayPaise)} more today`,
    { leftTodayPaise }
  );
};

const checkKey = (key) =>
  typeof key === 'string' && KEY_PATTERN.test(key)
    ? ok(key)
    : fail(400, 'MISSING_IDEMPOTENCY_KEY', 'send an Idempotency-Key header');

// The user id comes only from the verified login token.
const checkUserId = (text) =>
  typeof text === 'string' && ObjectId.isValid(text)
    ? ok(new ObjectId(text))
    : fail(401, 'UNAUTHENTICATED', 'login required');

const checkUser = (user) => {
  if (!user) return fail(404, 'USER_NOT_FOUND', 'user not found');
  if (user.status !== 'active') {
    return fail(403, 'ACCOUNT_NOT_ACTIVE', 'withdrawals are blocked for this account');
  }
  if (!user.bankAccount || user.bankAccount.verified !== true) {
    return fail(422, 'BANK_NOT_VERIFIED', 'add and verify a bank account first');
  }
  return ok(user);
};

const toPublic = (w) => ({
  withdrawalId: w._id.toHexString(),
  status: w.status,
  amountPaise: w.amountPaise,
  createdAt: w.createdAt,
});

// Same key again = same answer. Same key with a different amount = client bug.
const replay = (existing, amountPaise) =>
  existing.amountPaise === amountPaise
    ? ok(toPublic(existing), 200)
    : fail(422, 'IDEMPOTENCY_KEY_REUSED', 'this key was used for a different amount');

// The id and the time come in as inputs, so the same input always gives the same output.
const newWithdrawal = ({ id, userId, idempotencyKey, amountPaise, bank, now }) => ({
  _id: id,
  userId,
  idempotencyKey,
  amountPaise,
  istDay: istDay(now),                         // the day this withdrawal counts against
  status: 'PENDING',
  gatewayReference: 'WD-' + id.toHexString(),  // unique and never changes
  bankAccount: { accountId: bank.accountId, ifsc: bank.ifsc, last4: bank.last4 }, // snapshot
  attempts: 0,
  createdAt: now,
  updatedAt: now,
});

const ledgerRow = ({ userId, type, amountPaise, balanceAfterPaise, withdrawalId, now }) => ({
  userId,
  type,
  amountPaise,
  balanceAfterPaise,
  withdrawalId,
  createdAt: now,
});

// A clear "no" from the gateway means no money moved, so a refund is safe.
// 408, 429, any 5xx and network errors are NOT clear: money may have moved.
// 409 usually means "this reference already exists", so it was sent before.
const isDefiniteRejection = (err) => {
  const s = err && err.httpStatus;
  return Number.isInteger(s) && s >= 400 && s < 500 && ![408, 409, 429].includes(s);
};

// ---------------------------------------------------------------------------
// 3. Database steps: small functions, each does one thing
// ---------------------------------------------------------------------------

// Runs `work(session)` in a transaction and returns its result.
// If work returns fail(...), everything it wrote is rolled back.
const runInTransaction = async (work) => {
  const session = client.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await work(session);            // re-run by the driver on write conflicts
      if (!result.ok) await session.abortTransaction();
    }, { writeConcern: { w: 'majority' } });
    return result;
  } catch (err) {
    if (err && err.code === 11000) return fail(409, 'DUPLICATE', 'duplicate request');
    throw err;                                 // a real outage: let the caller log it
  } finally {
    await session.endSession();
  }
};

const findWithdrawal = (userId, idempotencyKey) =>
  Withdrawals.findOne({ userId, idempotencyKey });

const findUser = (userId) =>
  Users.findOne({ _id: userId }, { projection: { status: 1, bankAccount: 1 } });

// Check AND debit in ONE atomic step on ONE document:
//   - the balance is high enough, and
//   - today's total plus this amount stays within the daily limit.
// If both are true, the balance goes down and today's total goes up, together.
// Returns the new wallet, or null if any check failed (nothing is changed then).
//
// Why this is safe under concurrency: both numbers live on the same wallet document,
// and MongoDB never lets two writes change one document at the same time. Inside a
// transaction, the second request gets a write conflict, and withTransaction runs it
// again from the start. On that second run it sees the first request's new total.
const debitWallet = (session, userId, amountPaise, today, now) =>
  Wallets.findOneAndUpdate(
    {
      userId,
      status: 'active',
      balancePaise: { $gte: amountPaise },
      $or: [
        // No withdrawal yet today (or the stored total is from an older day).
        // amountPaise <= DAILY_LIMIT_PAISE is already guaranteed by checkAmount.
        { 'dailyWithdrawal.day': { $ne: today } },
        // Already withdrew today: there must still be room for this amount.
        { 'dailyWithdrawal.day': today, 'dailyWithdrawal.paise': { $lte: DAILY_LIMIT_PAISE - amountPaise } },
      ],
    },
    [
      // An update pipeline, so the new total can depend on the stored day.
      {
        $set: {
          balancePaise: { $subtract: ['$balancePaise', amountPaise] },
          dailyWithdrawal: {
            day: today,
            paise: {
              $cond: [
                { $eq: ['$dailyWithdrawal.day', today] },
                { $add: ['$dailyWithdrawal.paise', amountPaise] }, // same day: add to the total
                amountPaise,                                       // new day: start again
              ],
            },
          },
          updatedAt: now,
        },
      },
    ],
    { session, returnDocument: 'after' }
  );

// Puts money back. If the refund happens on the same IST day as the withdrawal,
// it also takes the amount off today's total, because that money never really left.
// A refund on a later day leaves the new day's total alone.
const creditWallet = (session, userId, amountPaise, withdrawalDay, now) =>
  Wallets.findOneAndUpdate(
    { userId },
    [
      {
        $set: {
          balancePaise: { $add: ['$balancePaise', amountPaise] },
          dailyWithdrawal: {
            $cond: [
              { $eq: ['$dailyWithdrawal.day', withdrawalDay] },
              {
                day: withdrawalDay,
                paise: { $max: [0, { $subtract: ['$dailyWithdrawal.paise', amountPaise] }] },
              },
              '$dailyWithdrawal',                                  // different day: unchanged
            ],
          },
          updatedAt: now,
        },
      },
    ],
    { session, returnDocument: 'after' }
  );

// Withdrawal record + debit + daily total + ledger row: all or nothing.
const debitAndRecord = (withdrawal, now) =>
  runInTransaction(async (session) => {
    await Withdrawals.insertOne(withdrawal, { session }); // duplicate key if a retry got here first
    const wallet = await debitWallet(
      session, withdrawal.userId, withdrawal.amountPaise, withdrawal.istDay, now
    );
    if (!wallet) {
      // The debit said no. Read the wallet only to explain why; returning fail() rolls everything back.
      const current = await Wallets.findOne({ userId: withdrawal.userId }, { session });
      return whyDebitFailed(current, withdrawal.amountPaise, withdrawal.istDay);
    }
    await Ledger.insertOne(ledgerRow({
      userId: withdrawal.userId,
      type: 'withdrawal_debit',
      amountPaise: -withdrawal.amountPaise,
      balanceAfterPaise: wallet.balancePaise,
      withdrawalId: withdrawal._id,
      now,
    }), { session });
    return ok({
      balancePaise: wallet.balancePaise,
      leftTodayPaise: DAILY_LIMIT_PAISE - wallet.dailyWithdrawal.paise,
    });
  });

// If queuing fails, the sweeper finds PENDING records older than 2 minutes.
const queuePayout = async (withdrawalId) => {
  const id = withdrawalId.toHexString();
  try {
    await payoutQueue.add('payout', { withdrawalId: id }, { jobId: id }); // no double queuing
  } catch (err) {
    logger.warn({ err, withdrawalId: id }, 'enqueue failed, sweeper will retry');
  }
};

const setStatus = (withdrawalId, fromStatus, fields) =>
  Withdrawals.updateOne(
    { _id: withdrawalId, status: fromStatus },
    { $set: { ...fields, updatedAt: new Date() } }
  );

// ---------------------------------------------------------------------------
// 4. The withdraw request: steps in order. The first fail(...) stops it.
// ---------------------------------------------------------------------------
const handleWithdraw = async ({ userIdText, idempotencyKey, amountPaise }) => {
  if (await flags.isOn('withdrawals_paused')) {          // kill switch for on-call
    return fail(503, 'WITHDRAWALS_PAUSED', 'withdrawals are paused, your money is safe');
  }

  const userId = checkUserId(userIdText);
  if (!userId.ok) return userId;
  const key = checkKey(idempotencyKey);
  if (!key.ok) return key;
  const amount = checkAmount(amountPaise);
  if (!amount.ok) return amount;

  // Seen this request before? Return the first answer.
  const existing = await findWithdrawal(userId.value, key.value);
  if (existing) return replay(existing, amount.value);

  const user = checkUser(await findUser(userId.value));
  if (!user.ok) return user;

  const now = new Date();
  const withdrawal = newWithdrawal({
    id: new ObjectId(),
    userId: userId.value,
    idempotencyKey: key.value,
    amountPaise: amount.value,
    bank: user.value.bankAccount,
    now,
  });

  const saved = await debitAndRecord(withdrawal, now);
  if (!saved.ok && saved.code === 'DUPLICATE') {
    // A parallel retry with the same key got there first. Give its answer.
    const winner = await findWithdrawal(userId.value, key.value);
    return winner ? replay(winner, amount.value) : saved;
  }
  if (!saved.ok) return saved;

  await queuePayout(withdrawal._id);
  // 202 = accepted, not paid yet. The app polls GET /api/wallet/withdrawals/:id.
  return ok({
    ...toPublic(withdrawal),
    balancePaise: saved.value.balancePaise,
    leftTodayPaise: saved.value.leftTodayPaise,     // so the app can show "₹X left today"
  }, 202);
};

// Express handler: read the request, run the steps, send the result.
const withdraw = async (req, res) => {
  try {
    const result = await handleWithdraw({
      userIdText: req.user && req.user.id,          // from the auth middleware, never the body
      idempotencyKey: req.get('Idempotency-Key'),
      amountPaise: req.body && req.body.amountPaise,
    });
    return send(res, result);
  } catch (err) {
    logger.error({ err, userId: req.user && req.user.id }, 'withdraw failed');
    return res.status(500).json({ error: 'INTERNAL_ERROR' });
  }
};

// ---------------------------------------------------------------------------
// 5. Refunds, the payout worker and the webhook
// ---------------------------------------------------------------------------

// Gives the money back exactly once, however many times it is called.
const failAndRefund = (withdrawalId, finalStatus, reason, fromStatuses = OPEN_STATUSES) =>
  runInTransaction(async (session) => {
    const now = new Date();
    // Only one caller can win this status change.
    const w = await Withdrawals.findOneAndUpdate(
      { _id: withdrawalId, status: { $in: fromStatuses } },
      { $set: { status: finalStatus, failureReason: reason, updatedAt: now } },
      { session, returnDocument: 'after' }
    );
    if (!w) return ok(null); // already refunded or already paid: nothing to do

    // `|| ''` covers withdrawals made before this change: '' never matches a real day.
    const wallet = await creditWallet(session, w.userId, w.amountPaise, w.istDay || '', now);
    if (!wallet) return fail(500, 'NO_WALLET', 'no wallet for refund of ' + w._id.toHexString());

    // A unique index on { withdrawalId, type } blocks a second refund row as well.
    await Ledger.insertOne(ledgerRow({
      userId: w.userId,
      type: 'withdrawal_refund',
      amountPaise: w.amountPaise,
      balanceAfterPaise: wallet.balancePaise,
      withdrawalId: w._id,
      now,
    }), { session });
    return ok(w);
  });

const refundOrAlert = async (withdrawalId, finalStatus, reason, fromStatuses) => {
  const result = await failAndRefund(withdrawalId, finalStatus, reason, fromStatuses);
  if (!result.ok) logger.error({ withdrawalId, result }, 'refund failed, needs a human');
  return result;
};

// Calls the gateway and turns its answer into a plain value. Never throws.
const callGateway = async (w) => {
  try {
    const payout = await gateway.createPayout({
      accountId: w.bankAccount.accountId,
      amountPaise: w.amountPaise,
      reference: w.gatewayReference,       // same on every attempt
      idempotencyKey: w.gatewayReference,  // the gateway must refuse a repeat
    }, { timeoutMs: 15000 });
    return { outcome: 'accepted', payoutId: payout.id };
  } catch (err) {
    return isDefiniteRejection(err)
      ? { outcome: 'rejected', reason: 'gateway_rejected:' + err.httpStatus }
      : { outcome: 'unknown', reason: String(err && err.message).slice(0, 200) };
  }
};

// Payout worker: one job per withdrawal.
const processPayout = async (withdrawalIdHex) => {
  // Claim the job. Only one worker can move PENDING -> PROCESSING.
  const w = await Withdrawals.findOneAndUpdate(
    { _id: new ObjectId(withdrawalIdHex), status: 'PENDING' },
    {
      $set: { status: 'PROCESSING', processingAt: new Date(), updatedAt: new Date() },
      $inc: { attempts: 1 },
    },
    { returnDocument: 'after' }
  );
  if (!w) return; // another worker has it, or it is already finished

  const answer = await callGateway(w);
  if (answer.outcome === 'accepted') {
    // The final result (PAID, FAILED or REVERSED) comes by webhook or the reconciler.
    return setStatus(w._id, 'PROCESSING', { status: 'SENT', gatewayPayoutId: answer.payoutId });
  }
  if (answer.outcome === 'rejected') {
    return refundOrAlert(w._id, 'FAILED', answer.reason);
  }
  // Unknown result. Never refund here. The reconciler asks the gateway later.
  return setStatus(w._id, 'PROCESSING', { status: 'UNKNOWN', lastError: answer.reason });
};

// Used by both the webhook and the reconciler, so they always agree.
const applyGatewayStatus = (w, status, payoutId) => {
  if (status === 'processed') {
    return setStatus(w._id, { $in: OPEN_STATUSES }, {
      status: 'PAID', gatewayPayoutId: payoutId, paidAt: new Date(),
    });
  }
  if (status === 'failed' || status === 'rejected') {
    return refundOrAlert(w._id, 'FAILED', 'gateway_' + status);
  }
  if (status === 'reversed') {
    // The bank returned the money after it was paid out.
    return refundOrAlert(w._id, 'REVERSED', 'gateway_reversed', [...OPEN_STATUSES, 'PAID']);
  }
  return Promise.resolve(null); // still in progress at the gateway: nothing to do yet
};

// POST /webhooks/payouts: the gateway tells us the final result.
const payoutWebhook = async (req, res) => {
  if (!gateway.verifySignature(req.rawBody, req.get('X-Gateway-Signature'))) {
    return res.status(401).end();
  }
  const { reference, status, payoutId } = req.body; // field names depend on the gateway
  const w = await Withdrawals.findOne({ gatewayReference: reference });
  if (!w) {
    logger.warn({ reference }, 'webhook for an unknown payout');
    return res.status(200).end();
  }
  await applyGatewayStatus(w, status, payoutId);
  return res.status(200).end(); // a 200 stops the gateway from re-sending
};

// Run once at deploy time.
// The daily limit needs no new index: it lives on the wallet, found by the unique userId index.
const createIndexes = async () => {
  await Wallets.createIndex({ userId: 1 }, { unique: true });
  await Withdrawals.createIndex({ userId: 1, idempotencyKey: 1 }, { unique: true });
  await Withdrawals.createIndex({ gatewayReference: 1 }, { unique: true });
  await Withdrawals.createIndex({ status: 1, updatedAt: 1 });
  await Ledger.createIndex({ userId: 1, createdAt: -1 });
  await Ledger.createIndex(
    { withdrawalId: 1, type: 1 },
    { unique: true, partialFilterExpression: { withdrawalId: { $exists: true } } }
  );
};

module.exports = {
  withdraw, handleWithdraw, processPayout, failAndRefund, applyGatewayStatus,
  payoutWebhook, createIndexes, checkAmount, checkKey, checkUser, newWithdrawal,
  istDay, usedToday, whyDebitFailed, DAILY_LIMIT_PAISE,
};