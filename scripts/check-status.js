// Check consultation status and view Claude's response
import { getDatabase, initDatabase } from '../src/storage/db.js';

initDatabase();
const db = getDatabase();

const rows = db.prepare(`
  SELECT id, task_id, status, claimed_by, response_text, created_at, updated_at 
  FROM consultations 
  WHERE task_id = 'task_calc' OR id LIKE 'consult_%'
  ORDER BY created_at DESC 
  LIMIT 3
`).all();

console.log('\n======================================================');
console.log('📊 RECENT CONSULTATION STATUS IN AI BRAIN:');
console.log('======================================================');

for (const r of rows) {
  console.log(`\n🆔 ID: ${r.id}`);
  console.log(`📌 Task: ${r.task_id}`);
  console.log(`🚦 Status: ${r.status}`);
  console.log(`👤 Claimed By: ${r.claimed_by || '(unclaimed)'}`);
  if (r.response_text) {
    console.log(`💬 Response Preview: ${r.response_text.slice(0, 300)}...`);
  } else {
    console.log(`⏳ Response: Waiting for Claude to claim & submit...`);
  }
}
console.log('======================================================\n');
