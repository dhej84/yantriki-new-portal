const express = require('express');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');

const router = express.Router();

router.use(requireAuth, requireRole('admin', 'accounts', 'director', 'approver'));

const ALLOWED_TYPES = ['domestic', 'international'];
const ALLOWED_STATUSES = ['draft', 'submitted', 'returned', 'reviewed', 'approved', 'paid'];

function readQueryValue(query, name) {
  const value = query[name];
  if (value === undefined) return { value: null };
  if (typeof value !== 'string') return { error: `${name} must be a single value.` };
  return { value: value.trim() || null };
}

function isValidDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

router.get('/expenses', async (req, res) => {
  const filters = {};
  for (const name of ['from', 'to', 'type', 'status', 'customer', 'traveller']) {
    const result = readQueryValue(req.query, name);
    if (result.error) return res.status(400).json({ error: result.error });
    filters[name] = result.value;
  }

  if ((filters.from && !isValidDate(filters.from)) || (filters.to && !isValidDate(filters.to))) {
    return res.status(400).json({ error: 'Date filters must use YYYY-MM-DD.' });
  }
  if (filters.from && filters.to && filters.from > filters.to) {
    return res.status(400).json({ error: 'The start date must be on or before the end date.' });
  }
  if (filters.type && !ALLOWED_TYPES.includes(filters.type)) {
    return res.status(400).json({ error: 'Invalid trip type.' });
  }
  if (filters.status && !ALLOWED_STATUSES.includes(filters.status)) {
    return res.status(400).json({ error: 'Invalid trip status.' });
  }
  for (const name of ['customer', 'traveller']) {
    if (filters[name] && filters[name].length > 200) {
      return res.status(400).json({ error: `${name} filter must be 200 characters or fewer.` });
    }
  }

  const conditions = ['t.deleted_at IS NULL'];
  const params = [];
  const addFilter = (condition, value) => {
    params.push(value);
    conditions.push(condition.replace('?', `$${params.length}`));
  };

  if (filters.from) addFilter('t.travel_start_date >= ?', filters.from);
  if (filters.to) addFilter('t.travel_start_date <= ?', filters.to);
  if (filters.type) addFilter('t.trip_type = ?', filters.type);
  if (filters.status) addFilter('t.status = ?', filters.status);
  if (filters.customer) addFilter('t.customer_name ILIKE ?', `%${filters.customer}%`);
  if (filters.traveller) addFilter('t.traveller_name ILIKE ?', `%${filters.traveller}%`);

  try {
    const { rows } = await db.query(
      `SELECT t.tracking_no, t.traveller_name, t.customer_name, t.trip_type, t.status,
              t.travel_start_date, t.travel_end_date, t.grand_total_inr
       FROM trips t
       WHERE ${conditions.join(' AND ')}
       ORDER BY t.travel_start_date DESC NULLS LAST, t.created_at DESC`,
      params
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load expense reports.' });
  }
});

router.get('/summary', async (_req, res) => {
  try {
    const [months, statuses, international] = await Promise.all([
      db.query(
        `SELECT TO_CHAR(DATE_TRUNC('month', travel_start_date), 'YYYY-MM') AS month,
                COUNT(*) AS trip_count, COALESCE(SUM(grand_total_inr), 0) AS total_inr
         FROM trips
         WHERE deleted_at IS NULL AND travel_start_date IS NOT NULL
         GROUP BY DATE_TRUNC('month', travel_start_date)
         ORDER BY DATE_TRUNC('month', travel_start_date) DESC`
      ),
      db.query(
        `SELECT status, COUNT(*) AS trip_count, COALESCE(SUM(grand_total_inr), 0) AS total_inr
         FROM trips
         WHERE deleted_at IS NULL
         GROUP BY status
         ORDER BY status`
      ),
      db.query(
        `SELECT COALESCE(SUM(grand_total_inr), 0) AS international_total_inr
         FROM trips
         WHERE deleted_at IS NULL AND trip_type = $1`,
        ['international']
      )
    ]);

    res.json({
      by_month: months.rows,
      by_status: statuses.rows,
      international_total_inr: international.rows[0].international_total_inr
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load report summary.' });
  }
});

module.exports = router;
