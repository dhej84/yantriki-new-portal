const express = require('express');
const db      = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const mailer  = require('../mailer');

const router = express.Router();

// ── Helper ────────────────────────────────────────────────────────────────────

async function transition(tripId, actorId, actorName, toStatus, allowedFrom, comment, res, updateMetadata) {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT * FROM trips WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
      [tripId]
    );
    if (!rows[0]) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Trip not found' });
      return null;
    }

    const trip = rows[0];
    if (!allowedFrom.includes(trip.status)) {
      await client.query('ROLLBACK');
      const action = {
        submitted: 'submit',
        returned: 'return',
        reviewed: 'review',
        approved: 'approve',
        paid: 'mark paid'
      }[toStatus];
      res.status(400).json({
        error: `Cannot ${action} a trip with status '${trip.status}'. Allowed from: ${allowedFrom.join(', ')}.`
      });
      return null;
    }

    if (updateMetadata) await updateMetadata(client);

    const { rows: updatedRows } = await client.query(
      `UPDATE trips
       SET status = $1, updated_at = NOW(), updated_by = $2
       WHERE id = $3 AND deleted_at IS NULL
       RETURNING *`,
      [toStatus, actorId, tripId]
    );
    await client.query(
      `INSERT INTO workflow_events (trip_id, actor_id, actor_name, from_status, to_status, comment)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [tripId, actorId, actorName, trip.status, toStatus, comment || null]
    );
    await client.query('COMMIT');
    return updatedRows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function getRelatedEmails(tripId) {
  const { rows } = await db.query(
    `SELECT
       tu.email  AS traveller_email,
       ru.email  AS reviewer_email,
       au.email  AS approver_email
     FROM trips t
     LEFT JOIN users tu ON tu.id = t.traveller_id
     LEFT JOIN users ru ON ru.id = t.reviewer_id
     LEFT JOIN users au ON au.id = t.approver_id
     WHERE t.id = $1`,
    [tripId]
  );
  return rows[0] || {};
}

async function getAccountsAndDirectors() {
  const { rows } = await db.query(
    `SELECT email FROM users WHERE role IN ('accounts','director') AND email IS NOT NULL`
  );
  return rows.map(r => r.email).join(',');
}

// ── POST /api/workflow/:id/submit ─────────────────────────────────────────────
router.post('/:id/submit', requireAuth, async (req, res) => {
  const user = req.session.user;
  try {
    const trip = await transition(req.params.id, user.id, user.full_name, 'submitted', ['draft', 'returned'], null, res);
    if (!trip) return;

    const emails = await getRelatedEmails(req.params.id);
    await mailer.onTripSubmitted(trip, emails.reviewer_email).catch(err => console.error('MAIL ERROR:', err));

    res.json(trip);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/workflow/:id/return  (reviewer sends back) ─────────────────────
router.post('/:id/return', requireRole('reviewer','approver','admin'), async (req, res) => {
  const user    = req.session.user;
  const comment = req.body.comment;
  if (!comment) return res.status(400).json({ error: 'A comment is required when returning a trip' });

  try {
    const trip = await transition(
      req.params.id, user.id, user.full_name, 'returned', ['submitted'], comment, res,
      client => client.query('UPDATE trips SET reviewer_comment = $1 WHERE id = $2', [comment, req.params.id])
    );
    if (!trip) return;

    const emails = await getRelatedEmails(req.params.id);
    await mailer.onTripReturned(trip, emails.traveller_email, comment).catch(err => console.error('MAIL ERROR:', err));

    res.json(trip);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/workflow/:id/review  (reviewer accepts) ────────────────────────
router.post('/:id/review', requireRole('reviewer','admin'), async (req, res) => {
  const user = req.session.user;
  try {
    const trip = await transition(
      req.params.id, user.id, user.full_name, 'reviewed', ['submitted'], req.body.comment || null, res
    );
    if (!trip) return;

    const emails = await getRelatedEmails(req.params.id);
    await mailer.onTripReviewed(trip, emails.approver_email).catch(err => console.error('MAIL ERROR:', err));

    res.json(trip);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/workflow/:id/approve ────────────────────────────────────────────
router.post('/:id/approve', requireRole('approver','admin'), async (req, res) => {
  const user = req.session.user;
  try {
    console.log('APPROVE HIT — trip:', req.params.id, 'user:', user.username);
    const trip = await transition(
      req.params.id, user.id, user.full_name, 'approved', ['reviewed'], req.body.comment || null, res,
      client => client.query(
        'UPDATE trips SET approved_by = $1, approved_date = NOW() WHERE id = $2',
        [user.full_name, req.params.id]
      )
    );
    console.log('APPROVE TRANSITION DONE', trip?.status);
    if (!trip) return;

    const recipients = await getAccountsAndDirectors();
    console.log('APPROVE RECIPIENTS:', recipients);
    await mailer.onTripApproved(trip, recipients).catch(err => console.error('MAIL ERROR:', err));

    res.json(trip);
  } catch (err) {
    console.error('APPROVE ERROR:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/workflow/:id/paid  (accounts / director marks paid) ─────────────
router.post('/:id/paid', requireRole('accounts','director','admin'), async (req, res) => {
  const user = req.session.user;
  try {
    const trip = await transition(
      req.params.id, user.id, user.full_name, 'paid', ['approved'], req.body.comment || null, res
    );
    if (!trip) return;

    const emails = await getRelatedEmails(req.params.id);
    await mailer.onTripPaid(trip, emails.traveller_email).catch(err => console.error('MAIL ERROR:', err));

    res.json(trip);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/workflow/:id/history ─────────────────────────────────────────────
router.get('/:id/history', requireAuth, async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT we.*, u.full_name AS actor_name
       FROM workflow_events we
       LEFT JOIN users u ON u.id = we.actor_id
       WHERE we.trip_id = $1
       ORDER BY we.created_at ASC`,
      [req.params.id]
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
