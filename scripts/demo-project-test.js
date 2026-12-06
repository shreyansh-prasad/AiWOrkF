// Interactive Demo: Create a sample project task and consultation
import { getDatabase, initDatabase, transaction } from '../src/storage/db.js';
import { createConsultation } from '../src/core/state-machines.js';

initDatabase();
const db = getDatabase();
const now = Math.floor(Date.now() / 1000);

// 1. Create a demo project & task
transaction(() => {
  db.prepare(`
    INSERT OR REPLACE INTO projects (id, name, description, repository_path, created_at, updated_at)
    VALUES ('proj_calc', 'Node Calculator CLI', 'A simple command-line calculator app for testing AI Brain', 'C:/Projects/bk', ?, ?)
  `).run(now, now);

  db.prepare(`
    INSERT OR REPLACE INTO tasks (id, project_id, title, description, priority, status, created_at, updated_at)
    VALUES ('task_calc', 'proj_calc', 'Implement Calculator CLI', 'Create a clean Node.js CLI calculator supporting +, -, *, /', 100, 'OPEN', ?, ?)
  `).run(now, now);
});

// 2. Create consultation for Claude Web Free
const consultation = createConsultation({
  taskId: 'task_calc',
  title: 'Architecture & Implementation Plan for Calculator CLI',
  question: 'Claude, as our Delegated Consultant, please design the architecture and step-by-step implementation plan for a zero-dependency Node.js CLI calculator that supports +, -, *, / with unit tests. Provide clear file paths and function signatures.',
  contextSnapshot: JSON.stringify({
    project: 'Node Calculator CLI',
    targetRuntime: 'Node.js v24 ESM',
    testFramework: 'node:test',
    dependencies: 'zero external dependencies'
  })
});

console.log('\n======================================================');
console.log('🚀 DEMO CONSULTATION CREATED SUCCESSFULLY!');
console.log('======================================================');
console.log(`📋 Consultation ID : ${consultation.id}`);
console.log(`📌 Task            : Implement Calculator CLI (task_calc)`);
console.log(`🚦 Status          : ${consultation.status}`);
console.log(`❓ Question        : ${consultation.question}`);
console.log('======================================================\n');
console.log('👉 NEXT STEP: Go to Claude.ai and ask Claude:');
console.log('   "Check your AI Brain connector for pending consultations, claim it, and submit your response."');
console.log('======================================================\n');
