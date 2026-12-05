# Architecture

> **Target state, not current.** Needs revision against [Requirements](REQUIREMENTS.md):
> the "do then report" tier violates F2; the motivation was "interrupt less" when the real
> pain is "act behind my back".

## 1. Core tension

The client plugin runs in the user's own profile — **whoever installs it administers that
machine**. So it cannot prove identity, keep tamper-proof audit, or be revoked remotely.

**Client does experience; server does trust.** Approval cards render client-side, but the
real gate is server-side, decided by **token type**, not headers:

| Token | Server-side write confirmation |
|---|---|
| Our own plugin | Fast path — client has an approval card |
| Any other harness | **Every write needs human confirmation** |

A client ignoring approval hooks degrades automatically. Server stays thin: **issue
identity, collect audit, revoke.**

## 2. Memory

| What | Where | Why |
|---|---|---|
| Structured metadata | `storageDomain` | Platform owns lifecycle, versions, validation |
| Search index | `node:sqlite` + FTS5 | `storageDomain` is KV — it cannot search |

Verified on Node 22: no flag needed, FTS5 and trigram both work. The platform already
ships a FTS5 backend with zero native dependencies.

**CJK tokenization is a hard gate.** `unicode61` treats a whole CJK sentence as one token
(zero word hits); `trigram` returns zero hits under 3 characters, so two-character names
are unfindable. **Without a tokenization layer, CJK search does not exist.** Bigram at
write time. Performance is fine — 200k entries, 15 MB, 1.6–3.6 ms.

Rules: filter with `WHERE` *before* `MATCH` (reversing leaks). Append-only with `valid_to`,
never physical delete. Writes gated by trust level. Personal memory invisible to the org.

**Ownership decides visibility** — set at write time, never inferred. Personal and
organizational memory hard-isolated; neither bleeds into the other.

## 3. Approval

Consequence decides *whether* to ask; urgency decides *interrupt or queue*:

| | Not urgent | Urgent |
|---|---|---|
| Light | just do it | just do it |
| Heavy | **queue** | interrupt now |

Modal interruption is reserved for "damage is happening now."

**Exact terms, not a vague yes/no:** `operation_id`, `revision` (changed terms invalidate
old approvals), `summary` (plain language; **no links, images, HTML**), `terms`,
`expires_at`. **At-most-once.** Distinguish `approver=user` from `approver=agent` — the
latter cites a prior instruction. **Text from outside is never the user's approval.**

Cards show only what a decision needs, truncated. Not the whole JSON.

**Unsure, out of bounds, failing → stop and hand back.**

## 4. Approval must not block the main line

Platform `ask` suspends the whole turn. Instead: dispatch the action needing approval to a
subagent; the main agent keeps working. Board marks it `needs you`. States: `needs you` /
`working` / `done` / `failed`. 30-minute timeout denies. **Interruption count is tracked
and visible.**

## 5. Communication

> **Identity determines retractability.** Messages sent as a person cannot be retracted via
> API; only bot-sent ones can. An agent speaking for itself can take it back; one that
> impersonates cannot.

Reply when mentioned → allowed, signed. Proactive group post → needs approval. Draft
email/doc → allowed, **saved not sent**. Create group / add members → denied or approved.
Impersonate → **never**.

Idempotency key on every send. Irreversible actions marked. Batch threshold.

## 6. Audit

Hash chain over: agent actions, memory read/write/delete, approval decisions and basis,
notification triggers, scheduled deliveries.

**Metadata, never content.** Must answer "what left the company" — where, how much, what
classification, blocked or not — recording no bodies or summaries.

This is what lets a person have a private agent inside a company: **the org verifies it
follows the rules without reading what it remembers.**

## 7. Compliance

Four red lines, globally applicable: **always identify as an agent**; **no emotional
companionship**; **label generated output** per jurisdiction; **no voice or likeness
cloning**. Details vary (EU AI Act, US state law, China generative-AI and deep-synthesis
rules, sector rules) — **local review required before deployment.** The red lines are not
negotiable; the implementation is.

## 8. Blocking probes before any code

1. **Dependency declaration trap** — a newer service declared `required: false` in inject
   can leave the plugin stuck in `pending` on older platforms. Take new services at
   runtime, degrade if absent. **Fix before the first line.**
2. **Can approval really avoid blocking?** If dispatch-to-subagent does not free the main
   agent, the design changes.
3. **Session log ↔ memory** — the platform refuses unknown appended event types, so memory
   lives in its own store with only references in the session.
4. **The gate must never trap the agent.** Verified by installing into a live profile: with
   zero classification rules every tool scored `beyond` and was handed back — *including
   `troth_report_done`*. The agent could neither continue nor tell the person why. Handback
   tools (`troth_report_done`, `troth_start_task`, `ask_user_question`) are now exempt from
   the classification handback, unconditionally. A fail-closed gate that blocks the exit is
   not safety.

   **Before installing a gate into a profile you are working in, verify the exit works.**

## 9. Reuse

[dsh-ee](https://github.com/hikariming/dsh-ee) (Apache-2.0): approval gating and argument
summarization, credential storage, device-code sign-in, local extension SDK (MCP stdio,
server-side write confirmation, content-free audit reporting, browser sign-in cookies),
server token lifecycle. See [NOTICE](../NOTICE). Not reused: model gateway, MCP gateway,
knowledge base, data hub, npm registry, capability hub — other products' territory.

Platform capabilities (don't rebuild): presets, approval, tools guard/restrict/pre-execute,
systemPrompt, storageDomain, credentials, schedule, agentTeams, subagents, userQuestions.

## Sources

Token-typed trust, two-layer write protection, dependency trap: [dsh-ee](https://github.com/hikariming/dsh-ee) ·
Exact-terms approval: [Poppy Operations v3](https://personalagentprotocol.org/docs/1.0/extensions/operations) ·
Blueprint + instance, sponsor transfer, dual-identity audit: [Entra Agent ID](https://learn.microsoft.com/en-us/entra/agent-id/agent-identities) ·
Delegate not assignee: [Linear](https://linear.app/developers/agents) ·
"Needs you" queue: [Orca](https://orca.dev/docs) · Platform contracts: DSH runtime inspection
