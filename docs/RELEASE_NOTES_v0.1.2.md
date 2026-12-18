# Bandi Crew · 班底队 v0.1.2

First public release of Bandi Crew, an AI crew workbench for non-programmer
creators, small merchants and one-person companies: you assign, they deliver
with proof. 普通人自己的 AI 班底：派活、盯活、验活，你说了算。

Repository: https://github.com/hengzhiliu214-maker/bandi-crew
Run from source (Node.js 22.12+): `npm ci`, `npx vite build`, `npm run dev`,
then open http://localhost:4317 . No npm package is published for this release.

## Relationship to Orbit

Derivative of Orbit by Kevin Forge (MIT, baseline `b6ec17d` / v1.4.0).
`LICENSE` is unchanged; see NOTICE, AUTHORS and docs/ATTRIBUTION.md.
92 derivative commits after the upstream baseline are preserved with original
SHAs. Not an official Orbit release; not endorsed by Kevin Forge.

## What is in this release

- Multi-seat workbench: assign tasks to AI seats, watch who is running,
  queued, stuck or waiting for approval, and accept work by the files and
  records left behind.
- Structured dispatch door, preflight checks, now-dashboard data, event
  ledger and evidence collection; pending-decision gate cards (local API).
- Approval policy: safe actions can be auto-approved with an audit record,
  dangerous actions are blocked for the owner; unknown tools fail closed.
- Quota dashboard for seat accounts (shared pools shown once, never summed;
  failures keep the last value with its timestamp, never shown as zero).
- Antigravity seat.
- Graphite UI with seat and status colours.

## Known limitations

- Early version, not plug-and-play: command-line start (Node.js 22.12+),
  at least one installed and logged-in local AI tool; full build also needs Bun.
- A new browser defaults to "Full access" approval; switch to "Ask me" first.
- No npm package or installer for v0.1.2; source only.
- Decision cards have no browser buttons yet (local API only); the Now panel
  is read-only. Acknowledging a card is not approval.
- Data directory is still `~/.orbit`; internal binaries and some UI copy still
  carry the Orbit name. The local API binds loopback only and has no account
  auth: never expose it to public networks.
- Native links for Claude Code, WorkBuddy and Antigravity are not fully
  verified; start with OpenAI Codex, which has real test evidence.
- Attended by design: no ACK/timeout re-reminder, so nobody-watching cannot
  guarantee a wake-up. Backups are manual. Very large sessions slow down.
- Known issue B52 is kept deliberately: an approval created before its body
  arrives is not re-washed when the body lands (narrow trigger; the
  immediately-visible first version contract takes precedence).
- Seven pre-existing test failures remain, same names as the baseline.

## Project documents

- Contributing: CONTRIBUTING.md
- Security: SECURITY.md
- Code of conduct: CODE_OF_CONDUCT.md
- Support: SUPPORT.md
- Attribution: docs/ATTRIBUTION.md, AUTHORS, NOTICE, LICENSE

## Changes since v0.1.0

- CI test gate is baseline-aware; new failures still fail.
- Model adapter removed from the public repository.
- Vulnerable dependencies upgraded within major versions; npm audit clean.
- UI polish: tokens, colours, panel rhythm, quota rule.
