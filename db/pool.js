const { Pool } = require('pg');
const { sslNastaveni } = require('../lib/dbSsl');

if (!process.env.DATABASE_URL) {
  console.error('CHYBA: DATABASE_URL není nastavena v proměnných prostředí!');
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: sslNastaveni()
});

module.exports = pool;