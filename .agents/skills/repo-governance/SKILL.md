---
name: repo-governance
description: Authoritative repository scaffolding, essential structure governance, and brain-to-repo distillation rules for multi-agent autonomous engineering.
---
# Repo Governance & Scaffolding Skill
1. Verify essential files exist: \`node src/cli/scaffold.js --check\`.
2. If any are missing, run: \`node src/cli/scaffold.js\`.
3. Before git push, distill allowlisted brain artifacts into \`specs/\` and \`.agent-state/HANDOFF.md\`.
4. Ensure \`.gitignore\` contains the complete leak denylist.
