import pool from './src/config/database.js';

(async () => {
  try {
    const { rows } = await pool.query(`
      SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public'
       ORDER BY table_name
    `);
    console.log(`✅ ${rows.length} tablas en public:`);
    rows.forEach(r => console.log('   -', r.table_name));
    await pool.end();
  } catch (err) {
    console.error('❌ Error:', err.message);
    process.exit(1);
  }
})();