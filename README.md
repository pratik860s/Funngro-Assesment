# Funngro backend assessment - my answers

What is where:

- part1-code-review.md - the problems in the withdraw handler (most dangerous first), notes on my rewrite, and what I would change in the overall design
- code/withdraw.js - the rewritten handler, the payout worker, refunds and the gateway webhook
- part2-reward-points.md - collections, indexes, and how a double conversion is stopped
- code/monthly-report.js - the monthly finance report pipeline
- part3-incident.md - my first 30 minutes on payout day
- assumptions-and-questions.md - what I assumed, and what I would have asked you

The Part 4 recording link is in my reply on LinkedIn and also attaching the link here:
https://www.loom.com/share/cd6ee51aaf3f42448650194c342316bb

The code uses Express and the MongoDB Node driver v6. Things that need infra I don't have here (the queue, the scheduler for the reconciler) are pseudocode. Everything on the money path is real code.
