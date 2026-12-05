# Requirements

> **[E]** first-hand source · **[H]** hypothesis · **[?]** unknown

## 1. Users

| Who | Delivery |
|---|---|
| **Technical** — writes code, already uses a coding agent | Deep integration with one harness (DSH first) |
| **Non-technical** — desktop chat apps (ChatGPT, Claude Desktop, Workbuddy) | **MCP only** — these apps expose no model endpoint or client config |
| **Enterprise admin** | Server + console |

**[E]** Non-technical users are on desktop chat apps, not coding agents. This decides
delivery: **MCP is the common denominator, not per-harness adapters.**

## 2. The core job

**[E]** Not answering questions — **turning a vague direction into executable next steps,
and driving them.** That needs memory and project context, not a stronger model.

## 3. The trust gradient

**[E]** This gradient *is* the product's tiering:

| Hand it over | Hesitate | Never |
|---|---|---|
| Gathering, summarizing | Content going into formal documents | Safety-critical, regulated work |
| First drafts (you edit) | External commitments | Irreversible deletes and changes |
| Repetitive checks | Judgments about people | Decisions that are yours to make |
| Reminders, follow-up | Cross-team coordination | |

## 4. Four conditions for "I dare hand it over"

**Visible** · **Stoppable** · **Retrievable** · **Not behind my back**

**[E]** The fourth came from a direct complaint and *inverted* the earlier assumption. The
pain is not being interrupted too much — it is being kept in the dark and having things
continue without consent.

## 5. Two constraints across everything

**Telling cannot be skipped.** How you interrupt can be optimized — queue rather than
modal — but telling is not optional.

**Personal memory is private.** Ownership decides visibility:

| Ownership | Enterprise | Person |
|---|---|---|
| Personal (goals, lessons, private context) | invisible | read, edit, delete |
| Organizational (work context, team knowledge) | auditable | read |

Precondition, not a setting. If the org can read personal memory, nobody puts anything
real in the agent. **[E]** Companies accept this — they need to see **behavior**, not content.

## 6. Functional requirements

**P0 — single-machine, usable** (exit: you use it daily)

| | Requirement | Acceptance |
|---|---|---|
| F1 | Report when done | No task ends silently. Ever. |
| F2 | Ask before the next task | Never starts a new task alone; steps *within* one may be automatic |
| F3 | Memory | CJK retrieval works; every entry readable, editable, deletable; personal/org isolated |
| F4 | Visible | Status inspectable; every action traceable to a task |
| F5 | Consequence tiering + approval | Exact terms with revision; changed terms invalidate; at-most-once; 30-min timeout denies |
| F6 | Stoppable | Unsure, out of bounds, failing → hands back. No guessing or routing around. |

**P1 — autonomy and collaboration**

| | Requirement | Acceptance |
|---|---|---|
| F7 | "Needs you" queue | Cross-harness; blocks only that branch; interruption count visible |
| F8 | Scheduled tasks | Reports every run; **never chains into a new task**; visible, pausable, deletable |
| F9 | Team board | Agent is delegate, never owner or project lead |
| F10 | Communication | Identifiable as agent-sent; **never impersonates**; proactive posts need approval; idempotency key |

**P2 — enterprise and cross-harness**

| | Requirement | Acceptance |
|---|---|---|
| F11 | Thin server | Token type decides trust; offboarding revokes remotely; chain verifies offline |
| F12 | Memory ownership | Set at write time; personal and org never bleed |
| F13 | Audit | Answers "what left the company" — where, how much, classification, blocked. **No content.** |
| F14 | MCP service | Memory and approval work from any MCP-capable harness |
| F15 | Admin console | Shows what any employee ends up with, **and why** |

## 7. Open questions

**Blocking P0**

1. **How is "one task" bounded?** "Get this project done" — one task or many? Needs interaction design.
2. **Does proactive correction annoy?** E.g. flagging an optimistic estimate. **Off by default, opt-in.**

**Needs validation**

3. **Can the accountability layer be priced alone?** Buyers may expect it bundled.
4. **One user so far** — technical. No non-technical sample beyond "which app".
5. **MCP reality check** — what ChatGPT / Claude Desktop / Workbuddy actually permit is untested.

**Positioning**

6. **[E]** Companies actively adopt AI and are currently permissive; no incidents yet. A
   willing buyer, but "nothing has gone wrong, why buy?" The honest answer is value — make
   it genuinely better to use — with governance as byproduct. **Employee-side value must
   not be crowded out by governance features.**

## Sources

Interviews (2026-12-05) for gradient, conditions, memory boundary, delivery ·
MCP as common denominator: [dsh-ee sdk-local](https://github.com/hikariming/dsh-ee/tree/main/extensions/sdk-local) ·
Exact-terms approval: [Poppy Operations v3](https://personalagentprotocol.org/docs/1.0/extensions/operations) ·
"Needs you" queue: [Orca](https://orca.dev/docs) · Delegate only: [Linear](https://linear.app/developers/agents)
