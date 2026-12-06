import fs from 'node:fs';
import path from 'node:path';

/**
 * Extracts inner text between start and end delimiters using non-greedy substring scanning
 * @param {string} text - Source text
 * @param {string} openDelim - Opening tag or delimiter
 * @param {string} closeDelim - Closing tag or delimiter
 * @returns {Array<string>} Array of matched contents
 */
export function extractDelimiterBlocks(text, openDelim, closeDelim) {
  const results = [];
  let startIndex = 0;

  while (startIndex < text.length) {
    const openPos = text.indexOf(openDelim, startIndex);
    if (openPos === -1) break;

    const contentStart = openPos + openDelim.length;
    const closePos = text.indexOf(closeDelim, contentStart);
    if (closePos === -1) break;

    results.push(text.slice(contentStart, closePos));
    startIndex = closePos + closeDelim.length;
  }

  return results;
}

/**
 * Parses Claude's <result> response using robust substring delimiter scanning
 * @param {string} rawResponse - Full text response from Claude
 * @returns {Object} Parsed response object
 */
export function parseModelResult(rawResponse) {
  if (!rawResponse || typeof rawResponse !== 'string') {
    return { status: 'CANNOT', summary: 'Empty or invalid response', proposal: '', needs: '', needItems: [], risks: [], edits: [], creates: [] };
  }

  // Find <result> block (handle four-backtick fence if present)
  let cleanText = rawResponse;
  const fenceMatch = rawResponse.match(/````(?:xml)?\s*([\s\S]*?)````/i) || 
                     rawResponse.match(/```(?:xml)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    cleanText = fenceMatch[1];
  }

  const resultBlocks = extractDelimiterBlocks(cleanText, '<result>', '</result>');
  const mainContent = resultBlocks.length > 0 ? resultBlocks[0] : cleanText;

  // Extract status
  const statusMatch = mainContent.match(/<status>\s*(DONE|NEED|CANNOT)\s*<\/status>/i);
  const status = statusMatch ? statusMatch[1].toUpperCase() : 'DONE';

  // Extract summary
  const summaryBlocks = extractDelimiterBlocks(mainContent, '<summary>', '</summary>');
  const summary = summaryBlocks.length > 0 ? summaryBlocks[0].trim() : '';

  // Extract optional solution proposal
  const proposalBlocks = extractDelimiterBlocks(mainContent, '<proposal>', '</proposal>');
  const proposal = proposalBlocks.length > 0 ? proposalBlocks[0].trim() : '';

  // Extract needs (raw + optional structured <need ...> elements)
  const needsBlocks = extractDelimiterBlocks(mainContent, '<needs>', '</needs>');
  const needs = needsBlocks.length > 0 ? needsBlocks[0].trim() : '';
  const needItems = [];
  if (needs) {
    const needTagRegex = /<need\b([^>]*?)(?:\/>|>([\s\S]*?)<\/need>)/gi;
    let needMatch;
    while ((needMatch = needTagRegex.exec(needs)) !== null) {
      const attrs = needMatch[1] || '';
      const getAttr = (name) => {
        const m = attrs.match(new RegExp(`${name}=["']([^"']*)["']`, 'i'));
        return m ? m[1].trim() : '';
      };
      const item = {
        type: (getAttr('type') || 'user').toLowerCase(),
        path: getAttr('path'),
        query: getAttr('query'),
        text: (needMatch[2] || '').trim()
      };
      const startAttr = getAttr('start') || getAttr('startLine');
      const endAttr = getAttr('end') || getAttr('endLine');
      const dirAttr = getAttr('dir');
      const globAttr = getAttr('glob');
      const regexAttr = getAttr('regex');
      if (startAttr) item.startLine = Number(startAttr);
      if (endAttr) item.endLine = Number(endAttr);
      if (dirAttr) item.dir = dirAttr;
      if (globAttr) item.glob = globAttr;
      if (regexAttr) item.isRegex = regexAttr === 'true';
      needItems.push(item);
    }
  }

  // Extract risks
  const risksBlocks = extractDelimiterBlocks(mainContent, '<risks>', '</risks>');
  const risks = risksBlocks.length > 0 ? risksBlocks[0].trim().split('\n').filter(Boolean) : [];

  // Extract edits: <edit file="..."> ... </edit>
  const edits = [];
  const editRegex = /<edit\s+file=["']([^"']+)["']\s*>([\s\S]*?)<\/edit>/gi;
  let match;

  while ((match = editRegex.exec(mainContent)) !== null) {
    const file = match[1].trim();
    const body = match[2];

    // Check for SEARCH / REPLACE format first
    const searchReplaceMatch = body.match(/<{4,7}\s*SEARCH[^\n]*\n([\s\S]*?)\n={4,7}\n([\s\S]*?)\n>{4,7}\s*REPLACE/i);
    if (searchReplaceMatch) {
      edits.push({
        file,
        old: searchReplaceMatch[1],
        new: searchReplaceMatch[2]
      });
      continue;
    }

    // Otherwise check for <old>...</old> and <new>...</new>
    const oldBlocks = extractDelimiterBlocks(body, '<old>', '</old>');
    const newBlocks = extractDelimiterBlocks(body, '<new>', '</new>');

    if (oldBlocks.length > 0) {
      edits.push({
        file,
        old: oldBlocks[0],
        new: newBlocks.length > 0 ? newBlocks[0] : ''
      });
    }
  }

  // Extract creates: <create file="..."> ... </create>
  const creates = [];
  const createRegex = /<create\s+file=["']([^"']+)["']\s*>([\s\S]*?)<\/create>/gi;

  while ((match = createRegex.exec(mainContent)) !== null) {
    const file = match[1].trim();
    const body = match[2];
    const contentBlocks = extractDelimiterBlocks(body, '<content>', '</content>');
    creates.push({
      file,
      content: contentBlocks.length > 0 ? contentBlocks[0] : body.trim()
    });
  }

  return {
    status,
    summary,
    proposal,
    needs,
    needItems,
    risks,
    edits,
    creates
  };
}

/**
 * Counts non-overlapping occurrences of a substring
 * @param {string} source - Source string
 * @param {string} target - Substring to search
 * @returns {number} Occurrence count
 */
export function countOccurrences(source, target) {
  if (!target) return 0;
  let count = 0;
  let pos = 0;
  while ((pos = source.indexOf(target, pos)) !== -1) {
    count++;
    pos += target.length;
  }
  return count;
}

/**
 * Validates candidate edits against target files in-memory
 * @param {Array<{file: string, old: string, new: string}>} edits - Edits to validate
 * @param {Function} fileReader - (filePath) => string content
 * @returns {{valid: boolean, error?: string, modifiedFiles: Map<string, string>}}
 */
export function validateAndApplyEdits(edits, fileReader) {
  const modifiedFiles = new Map();

  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i];
    const filePath = edit.file;

    // Get current file content (from modified map or disk)
    let currentContent = modifiedFiles.get(filePath);
    if (currentContent === undefined) {
      try {
        currentContent = fileReader(filePath);
      } catch (err) {
        return {
          valid: false,
          error: `edit ${i + 1}: target file "${filePath}" could not be read: ${err.message}`,
          modifiedFiles
        };
      }
    }

    // Count occurrences of old string
    const matchCount = countOccurrences(currentContent, edit.old);

    if (matchCount === 0) {
      return {
        valid: false,
        error: `edit ${i + 1}: <old> matched 0 times in "${filePath}". Ensure exact whitespace and line matches.`,
        modifiedFiles
      };
    }

    if (matchCount > 1) {
      return {
        valid: false,
        error: `edit ${i + 1}: <old> matched ${matchCount} times in "${filePath}" (ambiguous match, include more surrounding context lines).`,
        modifiedFiles
      };
    }

    // Exact single match: apply replacement
    const newContent = currentContent.replace(edit.old, edit.new);
    modifiedFiles.set(filePath, newContent);
  }

  return {
    valid: true,
    modifiedFiles
  };
}

/**
 * Applies validated edits to disk
 * @param {Map<string, string>} modifiedFiles - Map of relative path to new content
 * @param {Array<{file: string, content: string}>} creates - New files to create
 * @param {string} rootDir - Base repository directory
 */
export function commitEditsToDisk(modifiedFiles, creates = [], rootDir = process.cwd()) {
  for (const [relPath, content] of modifiedFiles.entries()) {
    const fullPath = path.resolve(rootDir, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf-8');
  }

  for (const create of creates) {
    const fullPath = path.resolve(rootDir, create.file);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, create.content, 'utf-8');
  }
}
