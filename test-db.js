// test-db.js
import pool from './src/config/database.js';

(async () => {
  try {
    const { rows } = await pool.query('SELECT NOW() as now, version() as version');
    console.log('✅ Conexión OK');
    console.log('   Hora:', rows[0].now);
    console.log('   Versión:', rows[0].version.split(' ').slice(0, 2).join(' '));
    await pool.end();
  } catch (err) {
    console.error('❌ Error:', err.message);
    process.exit(1);
  }
})();