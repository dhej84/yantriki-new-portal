require('dotenv').config();
const { Pool } = require('pg');

const databaseUrl = process.env.DATABASE_URL.split('?')[0] + '?sslmode=verify-full';

const pool = new Pool({
  connectionString: databaseUrl
});

pool.on('error', (err) => {
  console.error('Unexpected DB error:', err);
});

module.exports = {
  query: (text, params) => pool.query(text, params),
  pool
};