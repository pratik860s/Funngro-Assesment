// POST /api/wallet/withdraw
// Header: Consistent-Key: <uuid made by the app, same on every retry>
// Body: { amountPaise: 50000 }   whole paise. userId is NOT read from the body.
//
// MongoDB Node driver v6+. Transactions need a replica set (Atlas is one).
// Express 4 does not catch errors from async handlers, so every handler
// here has its own try/catch.

"use strict";

const { ObjectId } = require("mongodb");
const { client, Users, Wallets, Ledger, Withdrawals } = require("./db");
const gateway = require("./gateway");
const payoutQueue = require("./payoutQueue");
const flags = require("./flags");
const logger = require("./logger");

const MIN_PAISE = 100 * 100; // ₹100
const MAX_PAISE = 10000 * 100; // ₹10,000 per request
const KEY_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const OPEN_STATUSES = ["PROCESSING", "SENT", "UNKNOWN"];

// 1. Result values
// Plain objects instead of exception classes.

const ok = (value, status = 200) => ({ ok: true, status, value });
const fail = (status, code, message) => ({ ok: false, status, code, message });

// Turns a result into an HTTP response.
const send = (res, result) =>
  res
    .status(result.status)
    .json(
      result.ok
        ? result.value
        : { error: result.code, message: result.message },
    );

// 2. Pure functions
// No database, no clock, no randomness, so they are easy to unit test.

// Only a positive whole number of paise gets through. No strings, floats or objects.
const checkAmount = (value) => {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    return fail(400, "INVALID_AMOUNT", "amountPaise must be a whole number");
  }
  if (value < MIN_PAISE || value > MAX_PAISE) {
    return fail(
      400,
      "AMOUNT_OUT_OF_RANGE",
      `amountPaise must be between ${MIN_PAISE} and ${MAX_PAISE}`,
    );
  }
  return ok(value);
};

const checkKey = (key) =>
  typeof key === "string" && KEY_PATTERN.test(key)
    ? ok(key)
    : fail(400, "MISSING_Consistent_KEY", "send an Consistent-Key header");

// The user id comes only from the verified login token.
const checkUserId = (text) =>
  typeof text === "string" && ObjectId.isValid(text)
    ? ok(new ObjectId(text))
    : fail(401, "UNAUTHENTICATED", "login required");

const checkUser = (user) => {
  if (!user) return fail(404, "USER_NOT_FOUND", "user not found");
  if (user.status !== "active") {
    return fail(
      403,
      "ACCOUNT_NOT_ACTIVE",
      "withdrawals are blocked for this account",
    );
  }
  if (!user.bankAccount || user.bankAccount.verified !== true) {
    return fail(
      422,
      "BANK_NOT_VERIFIED",
      "add and verify a bank account first",
    );
  }
  return ok(user);
};

const toPublic = (w) => ({
  withdrawalId: w._id.toHexString(),
  status: w.status,
  amountPaise: w.amountPaise,
  createdAt: w.createdAt,
});

// Same key again gives the same answer. Same key with a different amount is a bug in the app.
const replay = (existing, amountPaise) =>
  existing.amountPaise === amountPaise
    ? ok(toPublic(existing), 200)
    : fail(
        422,
        "Consistent_KEY_REUSED",
        "this key was used for a different amount",
      );

// The id and the time come in as inputs, so the same input always gives the same output.
const newWithdrawal = ({
  id,
  userId,
  ConsistentKey,
  amountPaise,
  bank,
  now,
}) => ({
  _id: id,
  userId,
  ConsistentKey,
  amountPaise,
  status: "PENDING",
  // Built from our own id, so it is unique and stays the same on every attempt.
  gatewayReference: "WD-" + id.toHexString(),
  // A copy of the bank details at the time of the request.
  bankAccount: {
    accountId: bank.accountId,
    ifsc: bank.ifsc,
    last4: bank.last4,
  },
  attempts: 0,
  createdAt: now,
  updatedAt: now,
});

const ledgerRow = ({
  userId,
  type,
  amountPaise,
  balanceAfterPaise,
  withdrawalId,
  now,
}) => ({
  userId,
  type,
  amountPaise,
  balanceAfterPaise,
  withdrawalId,
  createdAt: now,
});

// A clear "no" from the gateway means no money moved, so a refund is safe.
// 408, 429, any 5xx and network errors are not clear: money may have moved.
// 409 usually means "this reference already exists", so it was sent before.
const isDefiniteRejection = (err) => {
  const s = err && err.httpStatus;
  return (
    Number.isInteger(s) && s >= 400 && s < 500 && ![408, 409, 429].includes(s)
  );
};

// 3. Database steps
// Small functions, each one does one thing.

// Runs work(session) in a transaction and returns its result.
// If work returns fail(...), everything it wrote is rolled back.
const runInTransaction = async (work) => {
  const session = client.startSession();
  try {
    let result;
    await session.withTransaction(
      async () => {
        // The driver runs this again by itself if there is a write conflict.
        result = await work(session);
        if (!result.ok) await session.abortTransaction();
      },
      { writeConcern: { w: "majority" } },
    );
    return result;
  } catch (err) {
    if (err && err.code === 11000)
      return fail(409, "DUPLICATE", "duplicate request");
    // A real outage. Let the caller log it.
    throw err;
  } finally {
    await session.endSession();
  }
};

const findWithdrawal = (userId, ConsistentKey) =>
  Withdrawals.findOne({ userId, ConsistentKey });

const findUser = (userId) =>
  Users.findOne({ _id: userId }, { projection: { status: 1, bankAccount: 1 } });

// Check and debit in ONE atomic step. Returns the updated wallet, or null if the balance is too low.
// Wallets have only userId and balance, so there is no wallet status to check here.
// Blocked users are already stopped by checkUser, which looks at the user's status.
const debitWallet = (session, userId, amountPaise, now) =>
  Wallets.findOneAndUpdate(
    { userId, balancePaise: { $gte: amountPaise } },
    { $inc: { balancePaise: -amountPaise }, $set: { updatedAt: now } },
    { session, returnDocument: "after" },
  );

const creditWallet = (session, userId, amountPaise, now) =>
  Wallets.findOneAndUpdate(
    { userId },
    { $inc: { balancePaise: amountPaise }, $set: { updatedAt: now } },
    { session, returnDocument: "after" },
  );

// Withdrawal record + debit + ledger row: all or nothing.
const debitAndRecord = (withdrawal, now) =>
  runInTransaction(async (session) => {
    // Throws a duplicate key error if a retry with the same key got here first.
    await Withdrawals.insertOne(withdrawal, { session });

    const wallet = await debitWallet(
      session,
      withdrawal.userId,
      withdrawal.amountPaise,
      now,
    );
    if (!wallet)
      return fail(400, "INSUFFICIENT_BALANCE", "insufficient balance");

    await Ledger.insertOne(
      ledgerRow({
        userId: withdrawal.userId,
        type: "withdrawal_debit",
        amountPaise: -withdrawal.amountPaise,
        balanceAfterPaise: wallet.balancePaise,
        withdrawalId: withdrawal._id,
        now,
      }),
      { session },
    );

    return ok({ balancePaise: wallet.balancePaise });
  });

// If queuing fails, the reconciler finds PENDING records older than 2 minutes and queues them again.
const queuePayout = async (withdrawalId) => {
  const id = withdrawalId.toHexString();
  try {
    // jobId: while this job is still waiting, adding the same id again does nothing.
    // removeOnComplete / removeOnFail: once the job is over, BullMQ forgets the id.
    // If the old job was kept, BullMQ would quietly ignore the reconciler's new job
    // for the same withdrawal, and the resend would never happen.
    await payoutQueue.add(
      "payout",
      { withdrawalId: id },
      {
        jobId: id,
        removeOnComplete: true,
        removeOnFail: true,
      },
    );
  } catch (err) {
    logger.warn(
      { err, withdrawalId: id },
      "enqueue failed, reconciler will retry",
    );
  }
};

const setStatus = (withdrawalId, fromStatus, fields) =>
  Withdrawals.updateOne(
    { _id: withdrawalId, status: fromStatus },
    { $set: { ...fields, updatedAt: new Date() } },
  );

// 4. The withdraw request
// Steps run in order. The first fail(...) stops it.

const handleWithdraw = async ({ userIdText, ConsistentKey, amountPaise }) => {
  // Kill switch for on-call.
  if (await flags.isOn("withdrawals_paused")) {
    return fail(
      503,
      "WITHDRAWALS_PAUSED",
      "withdrawals are paused, your money is safe",
    );
  }

  const userId = checkUserId(userIdText);
  if (!userId.ok) return userId;
  const key = checkKey(ConsistentKey);
  if (!key.ok) return key;
  const amount = checkAmount(amountPaise);
  if (!amount.ok) return amount;

  // Have we seen this request before? Then give back the first answer.
  const existing = await findWithdrawal(userId.value, key.value);
  if (existing) return replay(existing, amount.value);

  const user = checkUser(await findUser(userId.value));
  if (!user.ok) return user;

  const now = new Date();
  const withdrawal = newWithdrawal({
    id: new ObjectId(),
    userId: userId.value,
    ConsistentKey: key.value,
    amountPaise: amount.value,
    bank: user.value.bankAccount,
    now,
  });

  const saved = await debitAndRecord(withdrawal, now);
  if (!saved.ok && saved.code === "DUPLICATE") {
    // A parallel retry with the same key got there first. Give its answer.
    const winner = await findWithdrawal(userId.value, key.value);
    return winner ? replay(winner, amount.value) : saved;
  }
  if (!saved.ok) return saved;

  await queuePayout(withdrawal._id);

  // 202 means accepted, not paid yet. The app polls GET /api/wallet/withdrawals/:id.
  return ok(
    { ...toPublic(withdrawal), balancePaise: saved.value.balancePaise },
    202,
  );
};

// Express handler: read the request, run the steps, send the result.
const withdraw = async (req, res) => {
  try {
    const result = await handleWithdraw({
      // From the auth middleware, never from the body.
      userIdText: req.user && req.user.id,
      ConsistentKey: req.get("Consistent-Key"),
      amountPaise: req.body && req.body.amountPaise,
    });
    return send(res, result);
  } catch (err) {
    logger.error({ err, userId: req.user && req.user.id }, "withdraw failed");
    return res.status(500).json({ error: "INTERNAL_ERROR" });
  }
};

// 5. Refunds, the payout worker and the webhook

// Gives the money back exactly once, however many times it is called.
const failAndRefund = (
  withdrawalId,
  finalStatus,
  reason,
  fromStatuses = OPEN_STATUSES,
) =>
  runInTransaction(async (session) => {
    const now = new Date();

    // Only one caller can win this status change.
    const w = await Withdrawals.findOneAndUpdate(
      { _id: withdrawalId, status: { $in: fromStatuses } },
      { $set: { status: finalStatus, failureReason: reason, updatedAt: now } },
      { session, returnDocument: "after" },
    );
    // Already refunded or already paid: nothing to do.
    if (!w) return ok(null);

    const wallet = await creditWallet(session, w.userId, w.amountPaise, now);
    if (!wallet)
      return fail(
        500,
        "NO_WALLET",
        "no wallet for refund of " + w._id.toHexString(),
      );

    // The unique index on { withdrawalId, type } also blocks a second refund row.
    await Ledger.insertOne(
      ledgerRow({
        userId: w.userId,
        type: "withdrawal_refund",
        amountPaise: w.amountPaise,
        balanceAfterPaise: wallet.balancePaise,
        withdrawalId: w._id,
        now,
      }),
      { session },
    );

    return ok(w);
  });

const refundOrAlert = async (
  withdrawalId,
  finalStatus,
  reason,
  fromStatuses,
) => {
  const result = await failAndRefund(
    withdrawalId,
    finalStatus,
    reason,
    fromStatuses,
  );
  if (!result.ok)
    logger.error(
      { withdrawalId, result },
      "refund failed, needs a person to look",
    );
  return result;
};

// Calls the gateway and turns its answer into a plain value. Never throws.
const callGateway = async (w) => {
  try {
    const payout = await gateway.createPayout(
      {
        accountId: w.bankAccount.accountId,
        amountPaise: w.amountPaise,
        // Same on every attempt.
        reference: w.gatewayReference,
        // The gateway must refuse a repeat with this key.
        ConsistentKey: w.gatewayReference,
      },
      { timeoutMs: 15000 },
    );
    return { outcome: "accepted", payoutId: payout.id };
  } catch (err) {
    return isDefiniteRejection(err)
      ? { outcome: "rejected", reason: "gateway_rejected:" + err.httpStatus }
      : {
          outcome: "unknown",
          reason: String(err && err.message).slice(0, 200),
        };
  }
};

// Payout worker: one job per withdrawal.
// If this throws (say the database is down), BullMQ marks the job failed.
// The record stays PENDING or PROCESSING and the reconciler picks it up.
const processPayout = async (withdrawalIdHex) => {
  // Claim the job. Only one worker can move it from PENDING to PROCESSING.
  const w = await Withdrawals.findOneAndUpdate(
    { _id: new ObjectId(withdrawalIdHex), status: "PENDING" },
    {
      $set: {
        status: "PROCESSING",
        processingAt: new Date(),
        updatedAt: new Date(),
      },
      $inc: { attempts: 1 },
    },
    { returnDocument: "after" },
  );
  // Another worker has it, or it is already finished.
  if (!w) return;

  const answer = await callGateway(w);

  if (answer.outcome === "accepted") {
    // The final result (PAID, FAILED or REVERSED) comes later by webhook or from the reconciler.
    return setStatus(w._id, "PROCESSING", {
      status: "SENT",
      gatewayPayoutId: answer.payoutId,
    });
  }
  if (answer.outcome === "rejected") {
    return refundOrAlert(w._id, "FAILED", answer.reason);
  }
  // Unknown result. Never refund here. The reconciler asks the gateway later.
  return setStatus(w._id, "PROCESSING", {
    status: "UNKNOWN",
    lastError: answer.reason,
  });
};

// Used by both the webhook and the reconciler, so they always agree.
const applyGatewayStatus = (w, status, payoutId) => {
  if (status === "processed") {
    return setStatus(
      w._id,
      { $in: OPEN_STATUSES },
      {
        status: "PAID",
        gatewayPayoutId: payoutId,
        paidAt: new Date(),
      },
    );
  }
  if (status === "failed" || status === "rejected") {
    return refundOrAlert(w._id, "FAILED", "gateway_" + status);
  }
  if (status === "reversed") {
    // The bank sent the money back after it was paid out.
    return refundOrAlert(w._id, "REVERSED", "gateway_reversed", [
      ...OPEN_STATUSES,
      "PAID",
    ]);
  }
  // Still in progress at the gateway. Nothing to do yet.
  return Promise.resolve(null);
};

// POST /webhooks/payouts: the gateway tells us the final result.
const payoutWebhook = async (req, res) => {
  try {
    if (!gateway.verifySignature(req.rawBody, req.get("X-Gateway-Signature"))) {
      return res.status(401).end();
    }

    // Field names depend on the gateway.
    const { reference, status, payoutId } = req.body;
    const w = await Withdrawals.findOne({ gatewayReference: reference });
    if (!w) {
      logger.warn({ reference }, "webhook for an unknown payout");
      return res.status(200).end();
    }

    await applyGatewayStatus(w, status, payoutId);
    // A 200 tells the gateway to stop sending this event.
    return res.status(200).end();
  } catch (err) {
    // Without this catch, one database error here would crash Node on Express 4,
    // which is the same problem as bug 3. A 500 makes the gateway send the event
    // again later. That is safe, because applyGatewayStatus moves a withdrawal
    // forward only once.
    logger.error({ err }, "payout webhook failed");
    return res.status(500).end();
  }
};

// Run once at deploy time.
const createIndexes = async () => {
  await Wallets.createIndex({ userId: 1 }, { unique: true });
  await Withdrawals.createIndex(
    { userId: 1, ConsistentKey: 1 },
    { unique: true },
  );
  await Withdrawals.createIndex({ gatewayReference: 1 }, { unique: true });
  await Withdrawals.createIndex({ status: 1, updatedAt: 1 });
  await Ledger.createIndex({ userId: 1, createdAt: -1 });
  await Ledger.createIndex(
    { withdrawalId: 1, type: 1 },
    {
      unique: true,
      partialFilterExpression: { withdrawalId: { $exists: true } },
    },
  );
};

module.exports = {
  withdraw,
  handleWithdraw,
  processPayout,
  queuePayout,
  failAndRefund,
  applyGatewayStatus,
  payoutWebhook,
  createIndexes,
  checkAmount,
  checkKey,
  checkUser,
  newWithdrawal,
};
