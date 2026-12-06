// Obsidian Vault Reader and Staging Writer with YAML Frontmatter
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, existsSync, unlinkSync } from 'node:fs';
import { join, relative, sep, dirname, basename } from 'node:path';
import { atomicWriteFile } from '../core/file-sync.js';

// Canonical Vault Taxonomy
export const VAULT_TAXONOMY = {
  SKILLS: '00-SKILLS',
  ARCHITECTURE: '01-ARCHITECTURE',
  PROJECTS: '02-PROJECTS',
  RESOURCES: '03-RESOURCES',
  ARCHIVE: '04-ARCHIVE',
  INBOX: 'INBOX/PENDING_MEMORY_UPDATES'
};

// Obsidian Vault Path (defaults to user's obsidian.json, overridable via OBSIDIAN_VAULT_PATH or setVaultRoot)
export let VAULT_ROOT = process.env.OBSIDIAN_VAULT_PATH || 'C:\\Users\\Lenovo\\OneDrive\\문서\\Obsidian Vault';
export let INBOX_PATH = join(VAULT_ROOT, 'INBOX', 'PENDING_MEMORY_UPDATES');

/**
 * Configure vault root path dynamically (e.g. for testing or custom environments)
 * @param {string} newPath - Absolute or relative path to vault
 */
export function setVaultRoot(newPath) {
  VAULT_ROOT = newPath;
  INBOX_PATH = join(newPath, 'INBOX', 'PENDING_MEMORY_UPDATES');
}

/**
 * Ensures all canonical taxonomy directories exist in the vault
 * @param {string} [vaultPath=VAULT_ROOT] - Vault root path
 */
export function ensureVaultTaxonomy(vaultPath = VAULT_ROOT) {
  for (const dirName of Object.values(VAULT_TAXONOMY)) {
    const fullDir = join(vaultPath, ...dirName.split('/'));
    if (!existsSync(fullDir)) {
      mkdirSync(fullDir, { recursive: true });
    }
  }
}

/**
 * Ensure INBOX directory exists
 */
function ensureInboxExists() {
  if (!existsSync(INBOX_PATH)) {
    mkdirSync(INBOX_PATH, { recursive: true });
  }
}

/**
 * Parse YAML frontmatter from Markdown content
 * @param {string} content - Full markdown content
 * @returns {Object} { frontmatter: Object, body: string }
 */
export function parseFrontmatter(content) {
  const frontmatterRegex = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/;
  const match = content.match(frontmatterRegex);

  if (!match) {
    return { frontmatter: {}, body: content };
  }

  const frontmatterText = match[1];
  const body = match[2];

  // Simple YAML parser for key: value pairs
  const frontmatter = {};
  frontmatterText.split('\n').forEach(line => {
    const colonIndex = line.indexOf(':');
    if (colonIndex > 0) {
      const key = line.substring(0, colonIndex).trim();
      const value = line.substring(colonIndex + 1).trim();
      // Remove quotes if present
      frontmatter[key] = value.replace(/^["']|["']$/g, '');
    }
  });

  return { frontmatter, body };
}

/**
 * Serialize frontmatter and body back to Markdown
 * @param {Object} frontmatter - YAML frontmatter object
 * @param {string} body - Markdown body content
 * @returns {string} Full markdown with frontmatter
 */
export function serializeFrontmatter(frontmatter, body) {
  if (!frontmatter || Object.keys(frontmatter).length === 0) {
    return body;
  }

  const frontmatterLines = Object.entries(frontmatter).map(([key, value]) => {
    // Quote values with special characters
    const needsQuotes = /[:#@\[\]{}]/.test(value);
    const quotedValue = needsQuotes ? `"${value}"` : value;
    return `${key}: ${quotedValue}`;
  });

  return `---\n${frontmatterLines.join('\n')}\n---\n${body}`;
}

/**
 * Read a note from the Obsidian vault
 * @param {string} relativePath - Path relative to vault root
 * @returns {Object} { frontmatter, body, fullContent }
 */
export function readNote(relativePath) {
  const fullPath = join(VAULT_ROOT, relativePath);
  const content = readFileSync(fullPath, 'utf-8');
  const { frontmatter, body } = parseFrontmatter(content);
  
  return { frontmatter, body, fullContent: content };
}

/**
 * Stage a memory update to INBOX for human review
 * @param {Object} update - Memory update object
 * @param {string} update.title - Note title
 * @param {string} update.content - Note body content
 * @param {Object} update.frontmatter - YAML frontmatter metadata
 * @param {string} update.sourceType - Source type (TASK, CONSULTATION, EXECUTION)
 * @param {string} update.sourceId - Source record ID
 * @returns {string} Path to staged file
 */
export function stageMemoryUpdate(update) {
  ensureInboxExists();

  // Generate filename from title
  const timestamp = new Date().toISOString().split('T')[0]; // YYYY-MM-DD
  const safeTitle = update.title
    .toLowerCase()
    .replace(/[^a-z0-9가-힣]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .substring(0, 50);
  
  const filename = `${timestamp}-${safeTitle}.md`;
  const fullPath = join(INBOX_PATH, filename);

  // Merge user frontmatter with tracking metadata
  const frontmatter = {
    ...update.frontmatter,
    source_type: update.sourceType,
    source_id: update.sourceId,
    staged_at: new Date().toISOString(),
    status: 'pending_review'
  };

  const markdown = serializeFrontmatter(frontmatter, update.content);
  writeFileSync(fullPath, markdown, 'utf-8');

  return relative(VAULT_ROOT, fullPath);
}

/**
 * Recursively walk vault directory and collect all .md files
 * @param {string} dir - Directory to scan (default: vault root)
 * @param {Array} fileList - Accumulator for recursive calls
 * @returns {Array<string>} List of relative paths to .md files
 */
export function walkVault(dir = VAULT_ROOT, fileList = []) {
  const files = readdirSync(dir);

  files.forEach(file => {
    const fullPath = join(dir, file);
    const stat = statSync(fullPath);

    if (stat.isDirectory()) {
      // Skip .obsidian and .git directories
      if (file !== '.obsidian' && file !== '.git') {
        walkVault(fullPath, fileList);
      }
    } else if (file.endsWith('.md')) {
      const relativePath = relative(VAULT_ROOT, fullPath).split(sep).join('/');
      fileList.push(relativePath);
    }
  });

  return fileList;
}

/**
 * Extract headings from Markdown content
 * @param {string} content - Markdown content
 * @returns {Array<Object>} Array of { level, text, content }
 */
export function extractHeadings(content) {
  const lines = content.split('\n');
  const headings = [];
  let currentHeading = null;
  let currentContent = [];

  lines.forEach(line => {
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    
    if (headingMatch) {
      // Save previous heading's content
      if (currentHeading) {
        currentHeading.content = currentContent.join('\n').trim();
        headings.push(currentHeading);
      }

      // Start new heading
      currentHeading = {
        level: headingMatch[1].length,
        text: headingMatch[2],
        content: ''
      };
      currentContent = [];
    } else if (currentHeading) {
      currentContent.push(line);
    }
  });

  // Save last heading
  if (currentHeading) {
    currentHeading.content = currentContent.join('\n').trim();
    headings.push(currentHeading);
  }

  return headings;
}

/**
 * Generates automated root Map of Content (INDEX.md) with [[Wikilinks]]
 * @param {string} [vaultPath=VAULT_ROOT] - Vault root path
 * @returns {string} Generated MOC content
 */
export function generateVaultIndex(vaultPath = VAULT_ROOT) {
  const sections = [
    { dir: '00-SKILLS', title: '00-SKILLS (Execution Standards & Guides)' },
    { dir: '01-ARCHITECTURE', title: '01-ARCHITECTURE (System Specs & ADRs)' },
    { dir: '02-PROJECTS', title: '02-PROJECTS (Active Project Workspaces)' },
    { dir: '03-RESOURCES', title: '03-RESOURCES (References & Schemas)' },
    { dir: '04-ARCHIVE', title: '04-ARCHIVE (Consolidated & Retired Notes)' }
  ];

  let moc = `# Vault Map of Content (MOC)\n\n> Auto-generated memory index for hybrid human + agent intelligence.\n> Last Reconciled: ${new Date().toISOString()}\n\n`;

  for (const section of sections) {
    const fullDir = join(vaultPath, section.dir);
    moc += `## ${section.title}\n\n`;

    if (!existsSync(fullDir)) {
      moc += `*No notes in this category yet.*\n\n`;
      continue;
    }

    let files = [];
    try {
      files = readdirSync(fullDir).filter(f => f.endsWith('.md') && !f.startsWith('.'));
    } catch {
      moc += `*Category directory inaccessible.*\n\n`;
      continue;
    }

    if (files.length === 0) {
      moc += `*No notes in this category yet.*\n\n`;
      continue;
    }

    for (const file of files.sort()) {
      const filePath = join(fullDir, file);
      const fileBase = file.replace(/\.md$/, '');
      let title = fileBase.replace(/_/g, ' ');

      try {
        const content = readFileSync(filePath, 'utf-8');
        const titleMatch = content.match(/^#\s+(.+)$/m);
        if (titleMatch) title = titleMatch[1].trim();
      } catch {}

      moc += `- [[${section.dir}/${fileBase}|${title}]]\n`;
    }

    moc += '\n';
  }

  const indexPath = join(vaultPath, 'INDEX.md');
  atomicWriteFile(indexPath, moc);
  return moc;
}

/**
 * Moves a processed note to 04-ARCHIVE with updated frontmatter status
 * @param {string} relativeNotePath - Relative path from vault root
 * @param {string} [vaultPath=VAULT_ROOT] - Vault root path
 * @returns {string} Absolute path of archived note
 */
export function archiveNote(relativeNotePath, vaultPath = VAULT_ROOT) {
  const fullPath = join(vaultPath, ...relativeNotePath.split('/'));
  if (!existsSync(fullPath)) {
    throw new Error(`Note not found at path: ${relativeNotePath}`);
  }

  const raw = readFileSync(fullPath, 'utf-8');
  const { frontmatter, body } = parseFrontmatter(raw);

  frontmatter.status = 'archived';
  frontmatter.archived_at = new Date().toISOString();

  const newContent = serializeFrontmatter(frontmatter, body);
  const archiveDir = join(vaultPath, '04-ARCHIVE');
  if (!existsSync(archiveDir)) {
    mkdirSync(archiveDir, { recursive: true });
  }

  const targetPath = join(archiveDir, basename(relativeNotePath));
  atomicWriteFile(targetPath, newContent);

  try {
    unlinkSync(fullPath);
  } catch {}

  return targetPath;
}

export default {
  parseFrontmatter,
  serializeFrontmatter,
  readNote,
  stageMemoryUpdate,
  walkVault,
  extractHeadings,
  setVaultRoot,
  VAULT_ROOT,
  INBOX_PATH
};


