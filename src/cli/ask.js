#!/usr/bin/env node
import { resolveCliProvider } from './supervisor.js';
import { estimateTokens } from '../core/context-compiler.js';
import { runTask, consultDual, askDaemonHttp } from '../core/orchestrator.js';
import { runInteractiveDialogue } from '../core/dialogue.js';

const args = process.argv.slice(2);
const isNew = args.includes('--new');
const shouldApply = args.includes('--apply');
const shouldRepair = args.includes('--repair');
const shouldDual = args.includes('--dual');
const shouldParallel = args.includes('--parallel');
const adviseOnly = args.includes('--advise');
const noBridge = args.includes('--no-bridge');
const noAutoStart = args.includes('--no-autostart');
const forceEffort = args.includes('--force-effort');
const showQuota = args.includes('--quota');
const fullRepo = args.includes('--full-repo');
const providerArg = args.find(a => a.startsWith('--provider='));
const modeArg = args.find(a => a.startsWith('--mode='));
const effortArg = args.find(a => a.startsWith('--effort='));
const filesArg = args.find(a => a.startsWith('--files='));
const sessionArg = args.find(a => a.startsWith('--session='));
const goalArg = args.find(a => a.startsWith('--goal='));
const deliverableArg = args.find(a => a.startsWith('--deliverable='));
const rawUserArg = args.find(a => a.startsWith('--raw-user='));
const allowVerbatim = args.includes('--allow-verbatim');
const persistChat = args.includes('--persist');
const ephemeralChat = args.includes('--ephemeral');
const sensitiveChat = args.includes('--sensitive');
const withTree = args.includes('--with-tree');
const interactiveMode = args.includes('--interactive');
const maxTurnsArg = args.find(a => a.startsWith('--max-turns='));
const maxTurns = maxTurnsArg ? Math.max(1, Math.min(6, Number(maxTurnsArg.split('=')[1]) || 3)) : 3;
const verifyArg = args.find(a => a.startsWith('--verify='));
const maxRepairsArg = args.find(a => a.startsWith('--max-repairs='));
const resumeIdx = args.indexOf('--resume');
const resumeArg = args.find(a => a.startsWith('--resume='));
const maxHopsArg = args.find(a => a.startsWith('--max-hops='));

const resumeConsultationId = resumeArg
  ? resumeArg.split('=')[1].trim()
  : (resumeIdx !== -1 && args[resumeIdx + 1] && !args[resumeIdx + 1].startsWith('--') ? args[resumeIdx + 1].trim() : null);
const maxAutoHops = maxHopsArg ? Math.max(0, Number(maxHopsArg.split('=')[1]) || 0) : 5;
const maxRepairs = maxRepairsArg ? Math.max(0, Number(maxRepairsArg.split('=')[1]) || 0) : 3;
const mode = modeArg ? modeArg.split('=')[1].toLowerCase() : 'analysis';
const filePaths = filesArg ? filesArg.split('=')[1].split(',').map(s => s.trim()).filter(Boolean) : [];
const sessionKey = sessionArg ? sessionArg.split('=')[1].trim() : null;
const goalText = goalArg ? goalArg.slice('--goal='.length).trim() : '';
const deliverableText = deliverableArg ? deliverableArg.slice('--deliverable='.length).trim() : '';
const rawUserPrompt = rawUserArg ? rawUserArg.slice('--raw-user='.length).trim() : '';
const verifyCommand = verifyArg ? verifyArg.slice('--verify='.length) : (shouldRepair ? 'npm test' : '');
const skipTokenIdx = (resumeIdx !== -1 && resumeConsultationId === args[resumeIdx + 1]) ? resumeIdx + 1 : -1;
const question = args.filter((a, i) => !a.startsWith('--') && i !== skipTokenIdx).join(' ');

if (showQuota) {
  const port = Number(process.env.AI_BRAIN_PORT || 4100);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/quota`);
    const data = await res.json();
    console.log(JSON.stringify(data, null, 2));
    process.exit(0);
  } catch (err) {
    console.error(`Error fetching quota from http://127.0.0.1:${port}/api/quota: ${err.message}`);
    process.exit(1);
  }
}

if (!question) {
  console.error('Usage: node src/cli/ask.js "<question>" [--provider=auto|claude|gemini] [--dual] [--mode=analysis|edit|propose] [--files=a,b] [--full-repo] [--apply] [--repair] [--verify="npm test"] [--max-repairs=3] [--new] [--resume=<id>] [--max-hops=5] [--no-bridge] [--no-autostart] [--effort=low|medium|high|extra|neon] [--force-effort] [--quota] [--advise]');
  process.exit(1);
}

const explicitProvider = providerArg ? providerArg.split('=')[1].toLowerCase() : null;
const explicitEffort = effortArg ? effortArg.split('=')[1].toLowerCase() : null;

if (adviseOnly) {
  const routed = resolveCliProvider(null, { question, fileCount: filePaths.length, estimatedTokens: estimateTokens(question), mode });
  console.log(routed.advice.advisoryNote);
  process.exit(0);
}

try {
  if (shouldDual) {
    const dualRes = await consultDual({
      question,
      goal: goalText,
      deliverable: deliverableText,
      rawUserPrompt,
      allowVerbatim,
      mode,
      files: filePaths,
      fullRepo,
      forceNewChat: isNew,
      sessionKey,
      effort: explicitEffort,
      forceEffort,
      persist: persistChat,
      ephemeral: ephemeralChat ? true : (persistChat ? false : undefined),
      sensitive: sensitiveChat,
      maxAutoHops,
      noBridge,
      noAutoStart
    });
    if (Array.isArray(dualRes.alerts) && dualRes.alerts.length > 0) {
      for (const alert of dualRes.alerts) console.error(alert);
    }
    console.log('=== CLAUDE SONNET 5.5 ===\n' + (dualRes.claude.ok ? dualRes.claude.responseText.trim() : `UNAVAILABLE: ${dualRes.claude.health?.alert || dualRes.claude.error}`));
    console.log('\n=== GEMINI NEON ===\n' + (dualRes.gemini.ok ? dualRes.gemini.responseText.trim() : `UNAVAILABLE: ${dualRes.gemini.health?.alert || dualRes.gemini.error}`));
    if (!dualRes.ok) process.exit(1);
    process.exit(0);
  }

  if (interactiveMode) {
    const dlgRes = await runInteractiveDialogue({
      question,
      goal: goalText,
      deliverable: deliverableText,
      rawUserPrompt,
      allowVerbatim,
      provider: explicitProvider || 'claude',
      mode,
      files: filePaths,
      maxTurns,
      forceNewChat: isNew,
      resumeConsultationId,
      sessionKey,
      effort: explicitEffort,
      forceEffort,
      persist: persistChat,
      ephemeral: ephemeralChat ? true : (persistChat ? false : undefined),
      sensitive: sensitiveChat,
      noAutoStart,
      askFn: (payload) => askDaemonHttp(payload)
    });
    if (Array.isArray(dlgRes.alerts) && dlgRes.alerts.length > 0) {
      for (const alert of dlgRes.alerts) console.error(alert);
    }
    if (dlgRes.responseText) console.log(dlgRes.responseText.trim());
    if (dlgRes.needsClarification) {
      console.error(`\n[${dlgRes.status}] Consultation ${dlgRes.consultationId}${dlgRes.chatUrl ? ` (${dlgRes.chatUrl})` : ''}`);
      if (Array.isArray(dlgRes.userQuestions) && dlgRes.userQuestions.length > 0) {
        console.error('Questions needing your input:');
        dlgRes.userQuestions.forEach((q, idx) => console.error(`  ${idx + 1}. ${q.text || q.query || q.path}`));
      }
      console.error(`Resume: node src/cli/ask.js --resume=${dlgRes.consultationId} "<your answers>"`);
    }
    if (!dlgRes.ok) {
      console.error(`Error: ${dlgRes.error || dlgRes.status}`);
      process.exit(1);
    }
    process.exit(0);
  }

  const outcome = await runTask({
    question,
    goal: goalText,
    deliverable: deliverableText,
    rawUserPrompt,
    allowVerbatim,
    provider: explicitProvider,
    mode,
    files: filePaths,
    fullRepo,
    apply: shouldApply || shouldRepair,
    repair: shouldRepair,
    maxRepairs,
    verifyCommand,
    forceNewChat: isNew,
    resumeConsultationId,
    sessionKey,
    persist: persistChat,
    ephemeral: ephemeralChat ? true : (persistChat ? false : undefined),
    sensitive: sensitiveChat,
    includeTree: withTree,
    parallel: shouldParallel,
    maxAutoHops,
    noBridge,
    noAutoStart,
    effort: explicitEffort,
    forceEffort
  });

  if (outcome.routed?.autoSelected && outcome.routed?.advice && !resumeConsultationId) {
    console.error(`[Advisor] Auto-routed to ${outcome.provider} — ${outcome.routed.advice.advisoryNote}`);
  }
  if (outcome.quotaPlan?.adjusted) {
    console.error(`[Quota Router] ${outcome.quotaPlan.zone} (${outcome.quotaPlan.remainingPct ?? '?'}% left) — ${outcome.quotaPlan.reason}`);
  }
  if (outcome.provider === 'gemini' && !explicitEffort && !resumeConsultationId) {
    console.error(`[Neon Router] Auto-selected thinking level: ${(outcome.effort || 'medium').toUpperCase()}`);
  }

  if (Array.isArray(outcome.alerts) && outcome.alerts.length > 0) {
    for (const alert of outcome.alerts) console.error(alert);
  }

  console.log((outcome.responseText || '').trim());

  if (outcome.needsClarification) {
    console.error(`\n[${outcome.status}] Consultation ${outcome.consultationId}${outcome.chatUrl ? ` (${outcome.chatUrl})` : ''}`);
    if (outcome.proposal) console.error(`Proposal:\n${outcome.proposal}`);
    if (Array.isArray(outcome.userQuestions) && outcome.userQuestions.length > 0) {
      console.error('Questions needing your input:');
      outcome.userQuestions.forEach((q, idx) => console.error(`  ${idx + 1}. ${q.text || q.query || q.path}`));
    }
    console.error(`Resume: node src/cli/ask.js --resume=${outcome.consultationId} "<your answers or modifications>"`);
  } else if (outcome.filesModified?.length || outcome.createdFiles?.length) {
    console.log(`[Edit Validator] Applied ${(outcome.filesModified || []).length} edited file(s) and ${(outcome.createdFiles || []).length} created file(s).`);
  }

  if (!outcome.ok) {
    console.error(`Error: ${outcome.error || outcome.status}`);
    process.exit(1);
  }
} catch (err) {
  console.error('Error:', err.message);
  process.exit(1);
}
