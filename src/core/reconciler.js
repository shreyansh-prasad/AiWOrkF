// Reconciler: Sync Execution Reports & Completed Consultations to Obsidian Staging
import { getDatabase, generateId } from '../storage/db.js';
import { stageMemoryUpdate, generateVaultIndex } from '../storage/vault.js';
import { parseModelResult } from './edit-validator.js';

/**
 * Reconciler worker that syncs execution reports & completed consultations to Obsidian staging
 */
export class Reconciler {
  constructor(config = {}) {
    this.intervalMs = config.intervalMs || 30000; // 30 seconds
    this.vaultIndexer = config.vaultIndexer || null;
    this.intervalId = null;
    this.isRunning = false;
  }

  /**
   * Start reconciler background worker
   */
  start() {
    if (this.isRunning) {
      console.log('⚠️  Reconciler already running');
      return;
    }

    this.isRunning = true;
    console.log('🔄 Reconciler started (checking every 30s)');

    // Run immediately, then on interval
    this.reconcile().catch(error => {
      console.error('Reconciler error:', error);
    });

    this.intervalId = setInterval(() => {
      this.reconcile().catch(error => {
        console.error('Reconciler error:', error);
      });
    }, this.intervalMs);
  }

  /**
   * Stop reconciler
   */
  stop() {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    this.isRunning = false;
    console.log('🔄 Reconciler stopped');
  }

  /**
   * Run reconciliation: sync unsynced execution reports & completed consultations to Obsidian
   */
  async reconcile() {
    const db = getDatabase();
    let didSync = false;

    const reports = db.prepare(`
      SELECT * FROM execution_reports 
      WHERE synced_to_obsidian = 0
      ORDER BY created_at ASC
      LIMIT 10
    `).all();

    if (reports.length > 0) {
      console.log(`🔄 Reconciling ${reports.length} execution report(s)...`);
      for (const report of reports) {
        try {
          await this.syncReportToObsidian(report);
          db.prepare(`
            UPDATE execution_reports 
            SET synced_to_obsidian = 1 
            WHERE id = ?
          `).run(report.id);
          didSync = true;
          console.log(`   ✅ Synced: ${report.id}`);
        } catch (error) {
          console.error(`   ❌ Failed to sync ${report.id}:`, error.message);
        }
      }
    }

    const distilledCount = await this.distillConsultations();
    if (distilledCount > 0) didSync = true;

    if (didSync) {
      try {
        generateVaultIndex();
      } catch {}
      if (this.vaultIndexer) {
        try { await this.vaultIndexer.syncOnce(); } catch {}
      }
    }
  }

  /**
   * Distills completed non-trivial consultations into INBOX/PENDING_MEMORY_UPDATES & memory_updates table
   */
  async distillConsultations() {
    const db = getDatabase();
    const candidates = db.prepare(`
      SELECT c.* FROM consultations c
      WHERE c.status IN ('READY_FOR_ANTIGRAVITY', 'APPLIED')
        AND c.response_text IS NOT NULL
        AND c.id NOT IN (
          SELECT COALESCE(source_id, '') FROM memory_updates WHERE source_type = 'CONSULTATION'
        )
      ORDER BY COALESCE(c.answered_at, c.created_at) ASC
      LIMIT 10
    `).all();

    let count = 0;
    for (const consult of candidates) {
      let meta = {};
      try { meta = JSON.parse(consult.response_metadata || '{}'); } catch {}
      if (meta.needsClarification) continue;

      const parsed = parseModelResult(consult.response_text || '');
      if (parsed.status === 'NEED' || parsed.status === 'CANNOT') continue;

      const summaryBody = parsed.summary || String(consult.response_text || '').trim();
      if (summaryBody.length < 12) continue;

      const provider = meta.provider || 'claude';
      const title = `Consultation: ${(consult.title || consult.id).slice(0, 40)}`;
      const sections = [
        `# ${title}`,
        '',
        `- **Consultation ID:** ${consult.id}`,
        `- **Provider:** ${provider}`,
        meta.chatUrl ? `- **Thread URL:** ${meta.chatUrl}` : null,
        '',
        '## Distilled Insight',
        summaryBody
      ].filter(x => x !== null).join('\n');

      const frontmatter = {
        type: 'consultation_distill',
        provider,
        thread_id: meta.threadId || null,
        chat_url: meta.chatUrl || null
      };

      try {
        const proposedPath = stageMemoryUpdate({
          title,
          content: sections,
          frontmatter,
          sourceType: 'CONSULTATION',
          sourceId: consult.id
        });
        db.prepare(`
          INSERT INTO memory_updates (id, source_type, source_id, proposed_path, content, frontmatter, status)
          VALUES (?, 'CONSULTATION', ?, ?, ?, ?, 'PENDING')
        `).run(generateId('mem'), consult.id, proposedPath, sections, JSON.stringify(frontmatter));
        count++;
      } catch (err) {
        console.error(`   ❌ Failed to distill consultation ${consult.id}:`, err.message);
      }
    }
    return count;
  }

  /**
   * Stage execution report to Obsidian
   */
  async syncReportToObsidian(report) {
    const db = getDatabase();

    // Get related task and consultation if available
    let task = null;
    let consultation = null;

    if (report.task_id) {
      task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(report.task_id);
    }

    if (report.consultation_id) {
      consultation = db.prepare('SELECT * FROM consultations WHERE id = ?').get(report.consultation_id);
    }

    // Build note content
    const sections = [];

    sections.push(`# Execution Report`);
    sections.push('');

    if (task) {
      sections.push(`## Task Context`);
      sections.push(`- **Task ID:** ${task.id}`);
      sections.push(`- **Title:** ${task.title}`);
      sections.push(`- **Status:** ${task.status}`);
      sections.push('');
    }

    if (consultation) {
      sections.push(`## Consultation Context`);
      sections.push(`- **Consultation ID:** ${consultation.id}`);
      sections.push(`- **Title:** ${consultation.title}`);
      sections.push(`- **Status:** ${consultation.status}`);
      sections.push('');
    }

    sections.push(`## Execution Details`);
    sections.push(`- **Agent:** ${report.agent_name}`);
    sections.push(`- **Command/Action:** \`${report.command_or_action}\``);
    sections.push(`- **Exit Code:** ${report.exit_code ?? 'N/A'}`);
    sections.push(`- **Executed At:** ${new Date(report.created_at * 1000).toISOString()}`);
    sections.push('');

    if (report.stdout_output) {
      sections.push(`## Standard Output`);
      sections.push('```');
      sections.push(report.stdout_output);
      sections.push('```');
      sections.push('');
    }

    if (report.stderr_output) {
      sections.push(`## Standard Error`);
      sections.push('```');
      sections.push(report.stderr_output);
      sections.push('```');
      sections.push('');
    }

    if (report.files_changed) {
      sections.push(`## Files Changed`);
      sections.push('```json');
      sections.push(report.files_changed);
      sections.push('```');
      sections.push('');
    }

    const content = sections.join('\n');

    // Generate title for the note
    const title = task 
      ? `Execution: ${task.title.substring(0, 40)}`
      : `Execution: ${report.command_or_action.substring(0, 40)}`;

    // Stage to Obsidian
    const stagedPath = stageMemoryUpdate({
      title,
      content,
      frontmatter: {
        type: 'execution_report',
        agent: report.agent_name,
        exit_code: report.exit_code
      },
      sourceType: 'EXECUTION',
      sourceId: report.id
    });

    return stagedPath;
  }

  /**
   * Get reconciler statistics
   */
  getStats() {
    const db = getDatabase();
    
    const synced = db.prepare('SELECT COUNT(*) as count FROM execution_reports WHERE synced_to_obsidian = 1').get();
    const unsynced = db.prepare('SELECT COUNT(*) as count FROM execution_reports WHERE synced_to_obsidian = 0').get();

    return {
      synced: synced.count,
      unsynced: unsynced.count,
      total: synced.count + unsynced.count,
      isRunning: this.isRunning
    };
  }

  /**
   * Force reconciliation immediately (manual trigger)
   */
  async forceReconcile() {
    console.log('🔄 Force reconciliation triggered');
    return await this.reconcile();
  }
}

export default Reconciler;
