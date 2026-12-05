# Troth

Cross-harness identity, memory, and accountability layer for personal agents.

## What it does

- **Identity** — the agent knows whose it is, whom it acts for, and where its authority comes from
- **Memory** — remembers project context and your standards; every entry is readable, editable, expiring, and deletable
- **Approval gate** — consequence decides whether it asks; urgency decides whether it interrupts or queues
- **Task lifecycle** — reports when a task is done, and asks before starting the next one

## What it does not do

It is not a model, not a model gateway, not an MCP gateway, not a knowledge base. It is the
layer that makes an agent accountable.

## Status

**Early.** The bundle loads and its subsystems are being built. Functionality described
above is the target, not verified behavior — see `docs/REQUIREMENTS.md` for the acceptance
criteria each piece must meet.

## Known limitations

- Personal memory is stored locally and is not yet separated from organizational memory by
  ownership. Ownership-based visibility is required before any organizational deployment.
- The server that issues identity, collects audit, and handles revocation does not exist yet.
  Until it does, identity is self-reported and audit is local only — both unverifiable.
- CJK search requires a tokenization layer; without it, word-level queries return nothing.

## Sources

Portions adapted from [dsh-ee](https://github.com/hikariming/dsh-ee) (Apache-2.0).
See [NOTICE](../../NOTICE).
