// Monthly finance report for reward points. Run in mongosh.
// One row per user: points earned, converted and expired in the month, plus the user's cohort.

// The finance month is in India time. Example: November 2026.
const from = new Date('2026-11-01T00:00:00+05:30');
const to = new Date('2026-12-01T00:00:00+05:30');

db.point_transactions.aggregate([
  // 1. Only this month's rows of the three types. Uses the { occurredAt: 1 } index.
  { $match: {
      occurredAt: { $gte: from, $lt: to },
      type: { $in: ['earn', 'convert', 'expire'] }
  } },

  // 2. One row per user.
  { $group: {
      _id: '$userId',
      earned: { $sum: { $cond: [{ $eq: ['$type', 'earn'] }, '$points', 0] } },
      converted: { $sum: { $cond: [{ $eq: ['$type', 'convert'] }, { $abs: '$points' }, 0] } },
      expired: { $sum: { $cond: [{ $eq: ['$type', 'expire'] }, { $abs: '$points' }, 0] } },
      cashPaise: { $sum: { $ifNull: ['$cashPaise', 0] } }
  } },

  // 3. Add the user's cohort. One lookup per user, on the users _id index.
  { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'user' } },
  { $project: {
      _id: 0,
      userId: '$_id',
      cohort: { $ifNull: [{ $arrayElemAt: ['$user.cohort', 0] }, 'unknown'] },
      earned: 1,
      converted: 1,
      expired: 1,
      cashPaise: 1
  } },

  { $sort: { cohort: 1, userId: 1 } }
], { allowDiskUse: true });

// For totals per cohort, replace the $sort above with these two stages:
//
// { $group: {
//     _id: '$cohort',
//     users: { $sum: 1 },
//     earned: { $sum: '$earned' },
//     converted: { $sum: '$converted' },
//     expired: { $sum: '$expired' },
//     cashPaise: { $sum: '$cashPaise' }
// } },
// { $sort: { _id: 1 } }
