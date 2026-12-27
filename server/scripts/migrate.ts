import { loadConfig } from '../src/config.js';
import { migrate } from '../src/db/migrate.js';
import { createPool } from '../src/db/pool.js';

const db = createPool(loadConfig().DATABASE_URL, 1);
const applied = await migrate(db);
console.log(applied.length ? `applied: ${applied.join(', ')}` : 'schema up to date');
await db.end();
