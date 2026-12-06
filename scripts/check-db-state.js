// Check DB state
import { getDatabase, initDatabase } from '../src/storage/db.js';

initDatabase();
const db = getDatabase();

const consultations = db.prepare('SELECT id, title, status, created_at FROM consultations ORDER BY created_at DESC LIMIT 10').all();
console.log('=== CONSULTATIONS ===');
consultations.forEach(c => console.log(c.id, '|', c.status, '|', c.title));

const pending = db.prepare("SELECT COUNT(*) as cnt FROM tasks WHERE status='pending'").get();
console.log('\nPending tasks:', pending.cnt);

const task = db.prepare('SELECT id FROM tasks ORDER BY created_at DESC LIMIT 1').get();
console.log('Latest task id:', task ? task.id : 'none');

const proj = db.prepare('SELECT id FROM projects LIMIT 1').get();
console.log('Project id:', proj ? proj.id : 'none');
