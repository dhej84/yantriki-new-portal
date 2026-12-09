const express  = require('express');
const bcrypt   = require('bcryptjs');
const db       = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');

const router = express.Router();
const USER_ROLES = ['traveller', 'reviewer', 'approver', 'accounts', 'director', 'admin'];
const USERNAME_PATTERN = /^[a-z0-9._-]{3,30}$/;
const USERNAME_ERROR = 'Username must be 3 to 30 characters and contain only lowercase letters, digits, dots, underscores or hyphens.';

// POST /api/auth/login
router.post('/login', async (req, res) => {
  const { username, password } = req.body;
  if (typeof username !== 'string' || !username.trim() ||
      typeof password !== 'string' || !password)
    return res.status(400).json({ error: 'Username and password required' });

  try {
    const { rows } = await db.query(
      'SELECT * FROM users WHERE username = $1',
      [username.trim().toLowerCase()]
    );
    const user = rows[0];
    if (!user || user.active === false) return res.status(401).json({ error: 'Invalid credentials' });

    const match = await bcrypt.compare(password, user.password_hash);
    if (!match) return res.status(401).json({ error: 'Invalid credentials' });

    req.session.user = {
      id:        user.id,
      username:  user.username,
      full_name: user.full_name,
      email:     user.email,
      role:      user.role
    };

    res.json({ user: req.session.user });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Login failed' });
  }
});

// POST /api/auth/logout
router.post('/logout', (req, res) => {
  req.session.destroy(() => {
    res.clearCookie('connect.sid');
    res.json({ ok: true });
  });
});

// GET /api/auth/me
router.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.session.user });
});

// GET /api/auth/users (admin only)
router.get('/users', requireAuth, requireRole('admin'), async (_req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT id, username, full_name, email, role, active
       FROM users
       ORDER BY full_name`
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load users' });
  }
});

// GET /api/auth/assignees (active users for workflow assignment dropdowns)
router.get('/assignees', requireAuth, async (_req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT id, full_name, role
       FROM users
       WHERE active = TRUE AND role IN ('reviewer', 'approver', 'admin')
       ORDER BY full_name`
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load workflow assignees' });
  }
});

// POST /api/auth/users (admin only — create user)
router.post('/users', requireAuth, requireRole('admin'), async (req, res) => {
  const { username, password, full_name, email, role } = req.body;
  if (typeof username !== 'string' || !USERNAME_PATTERN.test(username))
    return res.status(400).json({ error: USERNAME_ERROR });
  if (!password || !full_name || !role)
    return res.status(400).json({ error: 'username, password, full_name and role are required' });
  if (typeof password !== 'string' || password.length < 8)
    return res.status(400).json({ error: 'Password must be at least 8 characters' });
  if (!USER_ROLES.includes(role))
    return res.status(400).json({ error: 'Invalid role' });
  if (typeof full_name !== 'string' ||
      (email !== undefined && email !== null && typeof email !== 'string'))
    return res.status(400).json({ error: 'Invalid user details' });
  if (!full_name.trim())
    return res.status(400).json({ error: 'full_name cannot be blank' });

  try {
    const hash = await bcrypt.hash(password, 10);
    const { rows } = await db.query(
      `INSERT INTO users (username, password_hash, full_name, email, role)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, username, full_name, email, role, active`,
      [username, hash, full_name.trim(), email || null, role]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Username already exists' });
    console.error(err);
    res.status(500).json({ error: 'Could not create user' });
  }
});

// PUT /api/auth/users/:id (admin only — update user details and status)
router.put('/users/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const id = Number(req.params.id);
  const { username, full_name, email, role, active } = req.body;
  if (!Number.isInteger(id) || id < 1)
    return res.status(400).json({ error: 'Invalid user ID' });
  if (typeof username !== 'string' || !USERNAME_PATTERN.test(username))
    return res.status(400).json({ error: USERNAME_ERROR });
  if (typeof full_name !== 'string' || !full_name.trim() ||
      (email !== undefined && email !== null && typeof email !== 'string') ||
      !USER_ROLES.includes(role) || typeof active !== 'boolean')
    return res.status(400).json({ error: 'Valid full_name, email, role and active are required' });
  if (id === req.session.user.id && (!active || role !== 'admin'))
    return res.status(400).json({ error: 'You cannot deactivate or demote your own account' });

  try {
    const { rows } = await db.query(
      `UPDATE users
       SET username = $1, full_name = $2, email = $3, role = $4, active = $5
       WHERE id = $6
       RETURNING id, username, full_name, email, role, active`,
      [username, full_name.trim(), email || null, role, active, id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'User not found' });
    res.json(rows[0]);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Username already exists' });
    console.error(err);
    res.status(500).json({ error: 'Could not update user' });
  }
});

// POST /api/auth/users/:id/reset-password (admin only)
router.post('/users/:id/reset-password', requireAuth, requireRole('admin'), async (req, res) => {
  const id = Number(req.params.id);
  const { new_password } = req.body;
  if (!Number.isInteger(id) || id < 1)
    return res.status(400).json({ error: 'Invalid user ID' });
  if (typeof new_password !== 'string' || new_password.length < 8)
    return res.status(400).json({ error: 'Password must be at least 8 characters' });

  try {
    const hash = await bcrypt.hash(new_password, 10);
    const { rowCount } = await db.query(
      'UPDATE users SET password_hash = $1 WHERE id = $2',
      [hash, id]
    );
    if (!rowCount) return res.status(404).json({ error: 'User not found' });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not reset password' });
  }
});

module.exports = router;
