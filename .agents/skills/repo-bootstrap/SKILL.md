---
name: repo-bootstrap
description: Verifies or bootstraps essential repository structure and governance before any push or task
---
# Repo Bootstrap Skill
1. Run `node src/cli/scaffold.js --check` to verify all essential files exist.
2. If missing files are reported, run `node src/cli/scaffold.js` to create them.
3. Before git push, distill any allowlisted brain artifacts into `specs/` and `.agent-state/HANDOFF.md`.
