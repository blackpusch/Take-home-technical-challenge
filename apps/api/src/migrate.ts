import { loadConfig } from './config.js';
import { createPool, migrate } from './db/pool.js';

const config = loadConfig();
const db = createPool(config.DATABASE_URL, 2);
try {
  const applied = await migrate(db);
  console.log(applied.length ? `Migraciones aplicadas: ${applied.join(', ')}` : 'La base de datos ya está al día.');
} finally {
  await db.end();
}
