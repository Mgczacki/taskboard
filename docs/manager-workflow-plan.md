# Plan for the manager and task workflow

This plan starts from the user's review of their work with the Moments manager (#1).
The review is in `/Users/mario/AgentVault/controller/plans/manager-workflow-observations.md`.
I checked its causes against the code, the event files, and the log and chat transcript of #1 on 2026-12-03.
Each claim says if it is observed, inferred or unknown.

## Main finding

Task #1 had the title "Moments manager" but no manager role for most of the reviewed period.

- Observed: the user started #1 on 2026-11-30 at 01:20 UTC with the text of the Group manager template.
- Observed: that template did not set the role. Its help text told the user to set the role in the group Scope view.
- Observed: `manager-actions.jsonl` shows the first role for the group `moments` on 2026-12-03 at 08:01 UTC.
- Observed: `manager-events.jsonl` has no event for `moments` before that time. A task without the role gets no event digests and no check-ins.
- Inferred: this is the main reason that #1 did not notice idle workers.
- Unknown: whether the other friction would have been smaller with the role.

## How it works today

- A preset sets the actions that need no card. The presets are `watch`, `direct` and `create` (`server/manager-role.ts`).
- Taskboard groups the events of a group for two minutes. It then sends one digest to the manager (`server/manager-events.ts`).
- After 30 minutes without communication from a worker, Taskboard sends a check-in to the manager (`server/manager-checkins.ts`).
- A check-in skips a worker that waits for the user. Item 5 adds an exception for a document that waits 24 hours for review.
- Claude tasks write their own log entries. Taskboard writes the entries of other agents from the last reply.

## Each observation

| Observation | What I found | Can Taskboard fix it? |
|---|---|---|
| The user had to ask for the status | Observed: a text search found 17 status questions from the user to #1 from 30 November to 3 December. | Partly. Items 2 and 6. |
| Thin bug reports | Observed: "It still doesn't work." is in the chat of 3 December. | Partly. Item 2. |
| "Done" was not defined | Observed: the user wrote that the system "was not general" as told. Unknown: whether a done check would have shown this earlier. | Partly. Items 2 and 7. |
| No now list and later list | Observed: the template for `board.md` had no such lists. | Yes. Item 2. |
| Permissions came up in the middle of work | Observed: urgent mode was on for #1 from 30 November. The inbox notice lists what it permits. Unknown: whether #1 still had that notice in its context. | Partly. Items 2 and 8. |
| Testing fell to the user | Unknown: I did not check the tests of each worker. | Partly. Item 2. |
| The manager stopped watching | Observed: no role, as stated above. Unknown: whether #1 missed the device report of #18. The log of #1 shows that the file arrived. | Yes. Items 1, 3 and 4. |
| Input suggestions were read as decisions | Observed: #1 withdrew 15 decisions on 30 November. Commit `bd2c8b4` labels the input hint in `tb tail`. The release that runs now has it. | Already fixed for `tb tail`. Item 2 adds the rule. |
| Deliverables missed the mark | Unknown: I did not review the deliverables. | Partly. Item 2. |

## Ranked plan

Size: S is less than one day. M is one to three days. L is more than three days. These sizes are estimates.

| Rank | Change | Size | Risk | Not confirmed | State |
|---|---|---|---|---|---|
| 1 | The Group manager template sets the role when the task starts. The user selects the preset in the form. | S | Low. The form can replace a manager only when the user selects a preset. | Replacement of an existing manager from the form. I tested a group without a manager in a sandbox browser. | Built |
| 2 | Each manager gets `manager-guide.md` with its permissions and working rules. | S | Low. An agent can ignore a rule. | Whether the rules change what managers do. | Built |
| 3 | A running task that gets the role or a new preset receives a message with the guide. | S | Low. It adds one message for each change. | Delivery to a real Claude or Codex session. A stand-in agent received it in a sandbox. | Built |
| 4 | When a worker stops, the digest lists each worker without a next step. | S | Low. Digests are longer. The `sekai-router` group had 1004 events from 1 to 3 December. | The token cost for a busy group. | Built |
| 5 | The manager gets a check-in when a worker's document has waited 24 hours for review. It repeats once a day. | S | Medium. The manager can ask the worker to act before the user has read the document. The check-in tells it not to. | Whether managers follow that text. | Built |
| 6 | `tb manager report` puts the last report of each group on the dashboard, in the Report tab of the group drop-down. | M | Medium. It adds a second place for the status next to the log. | Whether managers keep the report current. | Built |
| 7 | Done checks as data on a task. `tb complete` then asks for the result of each check. | M | Medium. It adds steps to small tasks. | Whether managers fill in the checks. | Planned |
| 8 | `tb info` shows the current permissions: preset, caps, urgent mode and delegation. | S | Low. | Whether agents read it before they ask. | Planned |
| 9 | A bug report form on the dashboard that fills in the platform, build and link. | L | Medium. The data is in the product, not in Taskboard. | Whether Taskboard can read the build and sign-in state. | Not planned |

Item 2 holds these rules from the review:

- One update at each milestone, with works, broken, blocked and decisions needed.
- Numbered decisions with a recommendation.
- Only text that the user sent, or a card that the user decided, counts as a decision.
- Done checks before a build starts.
- A Now list and a Later list in `board.md`.
- A test on the real screens before the manager asks the user to test.
- A lookup of the missing bug details before a question to the user.
- A complete message, ready to paste, when the user must pass on a request.

## Limits

- The changes have no effect until the user releases them. I did not release, restart or push.
- A manager that runs now keeps its launch instructions. It gets the guide when its session starts again, or when its role or preset changes.
- The template sets the role only on this machine. On another machine, the user sets the role in the group Scope view.

## Next decision

On 2026-12-03, the user approved item 5 and chose the dashboard for item 6. The user decides when to release the changes.
