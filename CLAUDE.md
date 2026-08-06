## Agent skills

### Issue tracker

Issues live in this repo's GitHub Issues (uses the `gh` CLI). See `docs/agents/issue-tracker.md`.

### Domain docs

Single-context layout — `CONTEXT.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### README maintenance

`README.md` covers purpose, project structure, and setup/run instructions. Update it whenever a
change would make it stale — e.g. new/renamed `src/` modules or top-level dirs, a new package.json
script, a changed Bun/runtime requirement, a new required env var or provider credential, changes
to how the server is started or configured (`createServer` options), or a milestone change (e.g.
conversation persistence or tools landing) that shifts the "Status" section.
