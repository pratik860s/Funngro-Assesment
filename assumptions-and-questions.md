# Assumptions and questions

The brief said to state assumptions and note the questions I would have asked. These are the ones that change the code or the answers.

## What I assumed

1. The app runs on Express 4. Express 4 does not catch errors thrown inside an async handler, so every handler in my code has its own try/catch.
2. We use the MongoDB native Node driver, v6 or newer. In v6, findOneAndUpdate returns the document itself and find() returns a cursor. If it is Mongoose, the logic stays the same, only a few calls look different.
3. The database is an Atlas replica set, so multi-document transactions work.
4. An auth middleware already checks the login token and puts the user id on req.user.id.
5. Today Wallets.balance and Ledger.amount are in rupees, stored as floating point numbers. The new code works in whole paise, so wallets need a one-time move to balancePaise. The steps are in part1-code-review.md.
6. Wallets have only userId and balance, no status field. The user document has a status ('active', 'blocked' etc.) and a bankAccount with accountId, ifsc, last4 and verified.
7. The payment gateway takes the amount in paise, refuses a second payout with the same reference, lets us look up a payout by reference, and sends signed webhooks with the final status. Its client throws errors with an httpStatus field.
8. We can run a job queue (I had BullMQ on Redis in mind), a small scheduled job and a feature flag store.
9. ₹100 minimum and ₹10,000 maximum per withdrawal are numbers I picked. Product and finance should set the real ones.
10. For Part 2, cohort means the user's signup month, like "2026-03". The finance month is in IST.
11. Points are whole numbers. When points are converted, the cash is rounded down to the nearest paisa.
12. For Part 3, app servers run on Kubernetes (or PM2), nginx sits in front, and log lines start with an ISO timestamp.

## Questions I would have asked

1. Can we pass a uuid key from the withdraw API request which will be unique for a request and will be the same in case of the same request, so we can refuse the request. My complete plan is dependent on it.
2. I am keeping the status as “Processing” instead of the “Done”, is it okay?
3. Do we already have a queue? If yes, which one are we using, BullMQ or SQS?
4. Do we have a webhook for a payouts system?
5. What does "cohort" mean for finance- signup month, school year, city, or something else?
6. How long do points last before they expire, and is it the same for project points and promo points?
7. If a project reward is taken back after the points were already converted what should happen to the cash?
8. Are we on Express 4 or 5, and the native driver or Mongoose?
