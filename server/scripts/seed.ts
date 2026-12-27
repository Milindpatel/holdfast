import { loadConfig } from '../src/config.js';
import { migrate } from '../src/db/migrate.js';
import { createPool } from '../src/db/pool.js';
import { createEvent } from '../src/services/events.js';
import { demoEvents } from '../src/demoEvents.js';

const db = createPool(loadConfig().DATABASE_URL, 2);
await migrate(db);
for (const input of demoEvents) {
  const e = await createEvent(db, input);
  console.log(`created ${e.name}: ${e.seatCount} seats -> ${e.id}`);
}
await db.end();
