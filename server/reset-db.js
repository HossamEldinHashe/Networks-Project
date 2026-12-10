/** Delete the database (all users, groups and messages):  npm run reset-db */
import fs from 'node:fs';
import { config } from './config.js';

for (const suffix of ['', '-wal', '-shm']) {
  const f = config.DB_PATH + suffix;
  if (fs.existsSync(f)) {
    fs.rmSync(f);
    console.log('deleted', f);
  }
}
console.log('Database reset. Start the server again with: npm start');
