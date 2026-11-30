# Design: Taskboard as a fleet of machines on one Tailscale network

Status: proposal. This document changes no production code.
Base commit: `8a9bb59` (master, 2026-11-30).

## Goal

The user controls all Taskboard machines from any machine or from a phone. The place of control does not change what the user sees or can do. The Tailscale network (tailnet) defines which machines are in the fleet.

## Terms

- **Fleet**: all Taskboard servers on one tailnet that the user owns.
- **Owner machine**: the machine that runs a task, holds a card, or holds an account. Each object has exactly one owner machine.
- **Peer**: another Taskboard server in the fleet.
- **Fleet id**: an id in the form `<machine>~<id>`. The code already uses this form (`SEP = '~'`, `server/machines.ts:18`).
- **Card**: an approval card (`server/approvals.ts`).

## Labels for claims

- **Observed**: I read it in the code at the cited line, or I saw it on this Mac.
- **Inferred**: it follows from the observed code, but I did not run it.
- **Unknown**: I could not check it.
- **Proposed**: a part of this design.

## Coordination with tasks #15 and #16

- Task #15 (remote control verification) writes `docs/remote-control-verification.md`. At the time of writing, that task had no output (observed). Its feature table should confirm or correct the "today" claims in this document.
- Task #16 (phone web app) owns the phone layout and the device sign-in layer. At the time of writing, that task had no output (observed). This design assumes that task #16 supplies a revocable device credential that is not a URL token. Section 8 shows where that credential fits.
- I did not edit either worktree.

## Today: how the Machines feature works

The facts in this section are observed unless a line says otherwise.

- The server binds `127.0.0.1` only (`server/config.ts:10`, `server/index.ts:120`).
- The user adds a machine with a name, an address and the other machine's `~/.taskboard/token` (`server/index.ts:1602`, `web/src/App.tsx:412`). The list is in `~/.taskboard/machines.json` (`server/machines.ts:11`).
- Every 2 seconds the server polls `/api/tasks` and `/api/groups` of each peer, with an 8 second timeout (`server/machines.ts:40-63`).
- Requests for a fleet id are forwarded to the owner machine with its token (`server/index.ts:1515-1548`).
- Terminals and the task browser view are forwarded through WebSockets (`server/index.ts:2607-2631`, `server/browser-forward.ts`).
- When the controller starts, types into, or changes a task on another machine, a card always opens on the controller's machine (`server/index.ts:1514`, `1537-1541`).
- A few dashboard actions go to a peer signed with HMAC (`transfer.signedRequest`, `server/transfer.ts:145-160`). Examples are a transfer, browser sound, reset, upload and sign-ins.
- The HMAC key is the sender's own server token. The receiver tries the stored token of each paired machine (`server/transfer.ts:150-159`). So each side must store the other side's full server token.

Two facts set the limits of today's design:

1. The stored token is the peer's full server token. `tokenOk` accepts it for every route (`server/index.ts:257`). A paired machine can do everything that `tb` can do on the peer (inferred).
2. "From the dashboard" means an `Origin` header in `ALLOWED_ORIGINS` and no token (`server/index.ts:255`, `645`). `ALLOWED_ORIGINS` holds only `127.0.0.1` and `localhost` addresses. A browser that opens `https://<machine>.<tailnet>.ts.net` sends another origin. So that browser cannot make changes or open the event WebSocket (`server/index.ts:341-342`, `2573`). This is observed. See "Tests through `tailscale serve`" in section 1.

## 1. How a machine finds the other machines

### Today

Discovery is manual. The user types each address (observed, `web/src/App.tsx:412`).

At first Tailscale was not installed on this Mac (observed). The section "Observed on the user's tailnet" below gives the facts that I read after the install.

### Options

| Option | How it works | Result |
|---|---|---|
| A. Manual list (today) | The user types the address and the token. | Works. Each new machine needs N-1 manual steps. |
| B. Peer list from the Tailscale client | The server runs `tailscale status --json`. It probes `https://<DNSName>/api/fleet/hello` on each online peer that is owned by the same user or has `tag:taskboard`. | No typing. The probe costs one HTTPS request for each peer at start and on change. |
| C. Tailscale Services (`svc:taskboard`) | All hosts serve one service name. | One name balances to one host. It cannot list the hosts. It does not fit a mesh. |
| D. mDNS / Bonjour | Local multicast. | Multicast does not cross the tailnet (inferred). It finds only machines on the same LAN. |

### Recommendation: option B, with option A as the fallback

- Proposed: a new module `server/fleet-discovery.ts` runs `tailscale status --json` every 60 seconds and when the user opens the Machines list.
- Proposed: a peer is a candidate when it is online and one of these conditions is true:
  - it has the tag `tag:taskboard`
  - the same user owns it
- Proposed: the server probes each candidate at its MagicDNS name, `https://<DNSName>/api/fleet/hello`. The route is public on the tailnet and returns only the machine id (`machineId()`, `server/config.ts:34`), the name and the version.
- Inferred: MagicDNS names give HTTPS certificates through `tailscale serve`. So peers do not need raw IP addresses.
- Unknown: the path of the Tailscale CLI on each Mac. The App Store build, the standalone build and Homebrew install it in different places. The module must look in a list of paths and report "Tailscale not found" on the Machines page.
- Proposed: keep the manual ＋ form for a machine outside the tailnet and for tests.

### Observed on the user's tailnet (2026-11-30)

I installed Tailscale 1.104.7 with Homebrew on this Mac and read `tailscale status --json` after the user signed in. These facts are observed:

- Each peer record has `DNSName`, `OS`, `Online` and `UserID`. So the filter in option B can use these fields.
- No device has `Tags`. All six devices have the same `UserID`. So the filter "owned by the same user" applies, and `tag:taskboard` is not in use.
- `MagicDNSEnabled` was `false`. `tailscale serve` HTTPS needs MagicDNS and HTTPS certificates (inferred from the Tailscale Serve docs). On 2026-11-30 I turned on both in the admin console at the user's request. After that, `MagicDNSEnabled` is `true` and `CertDomains` holds `marios-mac-studio.tail421f.ts.net`.
- Only this Mac (`marios-mac-studio`) is online. The other five devices were last seen 1545 to 1802 days ago. So I could not test a peer probe.
- At first, `tailscale serve status` printed "No serve config". Then, at the user's request, I ran `tailscale serve --bg 4317`. Now `https://marios-mac-studio.tail421f.ts.net` (tailnet only) goes to `http://127.0.0.1:4317`.

### Tests through `tailscale serve` (2026-11-30)

I ran these tests from this Mac against its own tailnet address. The results are observed:

| Test | Result |
|---|---|
| `GET /api/info` through serve | 200. The first request took 31 s. The server issued the HTTPS certificate then (inferred). |
| `POST` with `Origin: https://marios-mac-studio.tail421f.ts.net` | 403 `{"error":"origin not allowed"}`. This confirms that a browser at the tailnet address cannot make changes. |
| WebSocket `/ws/events` with the tailnet origin | Refused (serve answered 404 after the server closed the socket). The same request with `Origin: http://127.0.0.1:4317` gets 101. |
| A test server on port 4396, served on `:8443` with `--accept-app-caps` | Serve added `Tailscale-User-Login: mgczacki@gmail.com`, `Tailscale-User-Name`, `Tailscale-User-Profile-Pic`, `Tailscale-Headers-Info`, `X-Forwarded-For: 100.75.86.64` and `X-Forwarded-Proto: https`. |
| The same request with forged `Tailscale-User-Login` and `Tailscale-App-Capabilities` | Serve replaced the forged login with the real one and removed the forged capability header. |
| The same forged header sent directly to `127.0.0.1:4396` | The server received `tailscale-user-login: attacker@example.com`. This confirms the local process problem in section 2. |
| `Tailscale-App-Capabilities` | Not present. The tailnet has no grant with the capability yet (inferred). |

I removed the `:8443` serve entry and stopped the test server after the tests.

The tag is optional. A tagged device loses its user owner in Tailscale. Then `tailscale serve` sends no user identity headers for its traffic ([Tailscale Serve docs](https://tailscale.com/docs/features/tailscale-serve)). Section 2 uses app capabilities because they work for both kinds of devices.

## 2. How the fleet trusts a machine

### Tools from Tailscale

These facts come from the Tailscale documentation. The tests in section 1 confirm the first and third items for a user device:

- `tailscale serve` adds `Tailscale-User-Login`, `Tailscale-User-Name` and `Tailscale-User-Profile-Pic` for traffic from user devices. It does not add them for tagged devices ([Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve)).
- `tailscale serve --accept-app-caps=<name>` forwards matching grant capabilities as JSON in the `Tailscale-App-Capabilities` header. This works for user devices and tagged devices. It needs Tailscale v1.92 or later ([Tailscale identity](https://tailscale.com/docs/concepts/tailscale-identity), [Application capabilities](https://tailscale.com/kb/1537/grants-app-capabilities)).
- Serve removes incoming copies of these headers. The docs tell the backend to listen on localhost only, because a direct caller can set the headers itself ([Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve)).
- `tailscale whois --json <ip>` and the LocalAPI return the node, its user or tags, and its capabilities ([Application capabilities](https://tailscale.com/kb/1537/grants-app-capabilities)).

### The local process problem

Agents run as the user on the same Mac (observed, README "Security"). An agent can call `127.0.0.1:4317` and set `Tailscale-App-Capabilities` itself. So a header alone cannot prove that a request came through the tailnet (inferred). The design uses the header only as a hint at enrollment. A call back over the tailnet supplies the proof.

### Options

| Option | Trust anchor | Copy tokens by hand | A paired machine can | Local agent can forge |
|---|---|---|---|---|
| A. Shared server token (today) | The user copies `~/.taskboard/token`. | Yes | use every route, as `tb` does | Not applicable. Agents can already read the token. |
| B. Serve identity header only | `Tailscale-User-Login` | No | whatever the header allows | Yes, on `127.0.0.1` |
| C. App capability, then a call back, then per-machine keys | Tailnet grant plus an Ed25519 key for each machine | No | only the peer routes | No for enrollment (inferred). See the note below. |
| D. Tailscale Funnel or a public endpoint | Public internet | No | Not applicable | Not applicable. The user excludes this option. |

### Recommendation: option C

The tailnet policy decides who can join. Each machine gets its own key, so no machine holds another machine's server token.

1. Proposed: the user adds one grant to the tailnet policy once:

   ```json
   {
     "grants": [{
       "src": ["autogroup:member"],
       "dst": ["tag:taskboard", "autogroup:self"],
       "ip": ["tcp:443"],
       "app": { "github.com/mgczacki/taskboard/cap/fleet": [{ "role": "machine" }, { "role": "user" }] }
     }]
   }
   ```

   The capability name is a placeholder. The user chooses the final name.
2. Proposed: each server runs `tailscale serve --bg --accept-app-caps=github.com/mgczacki/taskboard/cap/fleet 4317`. Taskboard prints this command. It does not run it.
3. Proposed: each server creates an Ed25519 key pair at first start in `~/.taskboard/fleet-key` (mode `0600`). It uses the same file pattern as `machine-id` (`server/config.ts:33-36`).
4. Proposed: enrollment of machine A with machine B:
   1. A sends `POST /api/fleet/enroll` to B through B's serve address. The body holds A's machine id, MagicDNS name and public key.
   2. B reads `Tailscale-App-Capabilities`. B continues only when the role `machine` is present.
   3. B calls back `https://<A's MagicDNS name>/api/fleet/challenge` with a random value. A signs the value with its private key.
   4. B runs `tailscale whois --json` on the address of A's MagicDNS name. B checks that the node has the same capability.
   5. B stores A's public key and fleet id in `machines.json`. A does the same steps for B.
5. Proposed: every peer request after enrollment has an Ed25519 signature over the method, the path, the SHA-256 of the body, a time and a nonce. This replaces `x-taskboard-token` in `machines.call` (`server/machines.ts:41`) and the HMAC in `transfer.peer` (`server/transfer.ts:150`).
6. Proposed: a new identity `peer:<machine id>` handles signed peer requests. It can reach only an allow list of routes: read state, forward task actions, relay signed dashboard decisions, and forward terminals. It cannot change Settings, `machines.json` or accounts.

Note on local agents: an agent on machine A can read A's private key, because the agent runs as the same user (inferred). So that agent can act as machine A toward machine B. Today the same agent can read A's copy of B's full token, which is a larger risk. This design reduces that risk. It does not remove it. README already states that these checks guard against mistakes, not against an agent that works around them on purpose.

Proposed: when the capability is missing, B opens a card "Machine A asks to join the fleet". The user approves or denies it on a dashboard. Removal of a machine from the tailnet grant ends its access. Each machine checks `tailscale whois` again when the event stream reconnects (section 3), and at least every 10 minutes.

## 3. A view that shows the whole fleet

### Today

| Data | Shared across machines today | Evidence |
|---|---|---|
| Tasks | Yes. The list merges remote tasks. | observed, `server/index.ts:1638`, `server/machines.ts:66` |
| Groups | No. The server polls remote groups but never shows them. | observed, `server/machines.ts:52`, `server/index.ts:1877` |
| Approvals and pending questions | No. Only local cards. | observed, `server/index.ts:409`, `411` |
| Accounts and usage | No. Only local accounts. | observed, `server/index.ts:1803` |
| Managers | No. A manager belongs to a group in the local vault. | inferred from `server/manager-role.ts:34` and `groups` |
| Mail and Inbox | No. Each machine has its own A2A Notes setup. | inferred, no machine reference in `server/a2anotes/` |
| Documents | Read only. Remote files are fetched with `?machine=`. Sending between machines does not work. | observed, `web/src/components/Docs.tsx:18-22`, README "Known limits" |

Each instance shows only the remote data that it polls itself. So two instances show the same fleet only when the user adds the same machines to both by hand (inferred).

### Options

| Option | How it works | Same view everywhere | Cost | One machine fails |
|---|---|---|---|---|
| A. Full mesh polling (today) | Each server polls each peer every 2 s. | Only when each `machines.json` is the same | N×(N-1) polls every 2 s | Only its own data goes stale |
| B. One hub machine | One server holds the fleet state. The others report to it. | Yes | N streams | The hub fails and the fleet view goes with it |
| C. Full mesh event stream, owner keeps the data | Each server opens one signed WebSocket to each peer and gets change events. It resyncs from a version number after a gap. | Yes, when membership comes from the tailnet (section 1) | N×(N-1) idle sockets and events only on change | Only its own data goes stale |

### Recommendation: option C

- Proposed: each object has one owner machine. Only the owner writes it. Other machines keep a read copy with the owner's version number.
- Proposed: the event stream sends these kinds of objects, each with a fleet id:
  - tasks
  - groups, with members as fleet ids
  - cards and pending questions
  - accounts, without credentials, with usage windows and the `who` value from `accounts.status` (`server/accounts.ts:109`)
  - manager assignments
  - Inbox mail items
- Proposed: the dashboard reads the merged copy from its own server. So the dashboard on any machine, and the phone app from task #16, show the same data.
- Proposed: each item shows its machine name. Each machine shows "last seen" and its delay. The rail already shows the delay (observed, `web/src/App.tsx:299`).
- Proposed: groups become fleet groups. A group lives on one owner machine and can hold tasks of every machine. A manager is a task on any machine. Its messages to group tasks on other machines go through the peer route for `send`.
- Proposed: the fleet merges accounts by `who`. Two machines that use the same Claude login share the same 5-hour and weekly windows (inferred from how subscription limits work). The Accounts page must show one row for each login, with a running count for each machine.
- Proposed: mail stays on one machine, the one that has A2A Notes set up. That machine is the mail machine. Other machines send `tb mail` items to it through the peer route.

## 4. Where the controller and the managers run

### Today

There is one controller on each machine (observed, README "One server and one controller per machine"). Each controller sees remote tasks in `tb list` (inferred from `server/index.ts:1638`). Each action that a controller takes on another machine opens a card on its own machine (observed, `server/index.ts:1537-1541`). This happens even when Settings lets the controller act without a card locally. Routing rules are free text in `machine.json` (observed, `server/machine.ts:20`, `232-234`).

### Options

| Option | Routing rules | Accounts | Remote Control link | One machine fails |
|---|---|---|---|---|
| A. One controller for each machine, local scope only | One rule set for each machine | Each controller uses local accounts | One link for each machine | The other machines continue |
| B. One fleet controller on a chosen machine | One rule set for the fleet | The controller uses accounts of its own machine. It places tasks on any machine. | One link | No controller until the user moves it |
| C. One controller for each machine, each controller fleet-aware (recommended) | One fleet rule set, copied to all machines. Each machine can add local rules. | The controller of the owner machine starts tasks with that machine's accounts | One link for each machine. Any link controls the fleet. | The other controllers continue with fleet-wide actions |

### Recommendation: option C

- Proposed: every controller sees the whole fleet: tasks, cards, accounts and usage.
- Proposed: a controller asks the owner machine to do an action. The owner machine applies its own Settings, as for a local action with the actor `controller`. This replaces the card that always opens on the source (`server/index.ts:1537`). The owner machine shows its card in the fleet view, so the user still sees and decides it from any dashboard.
- Proposed: fleet routing rules live in one owner machine's file and replicate as in section 3. `machine.json` keeps only local rules. Examples of local rules are "this Mac has the GPU" or "this Mac holds the sekai repositories".
- Proposed: accounts never move. An account is a settings folder on one machine (observed, README "Accounts"). A task always uses an account on its own machine.
- Proposed: a manager is a normal task, so it runs on the machine of its task. The fleet group (section 3) lets it manage tasks on other machines.
- Inferred effect: the user can talk to any controller through its Remote Control link. Each link shows the same fleet.

## 5. How the fleet places a new task

### Today

- The user picks the machine in the New task form (observed, `web/src/App.tsx:343`, `server/index.ts:1519`).
- The controller decides from routing rules in text (observed, README "Task routing").
- The server picks an account only on the local machine: the fewest running tasks, then the lowest usage (observed, `server/accounts.ts:285-298`).
- `load.ts` measures memory for a note only. It never blocks a start (observed, `server/load.ts:1-2`).

### Recommendation

Proposed: a new server function `placement.rank(request)` returns a ranked list of machines, each with a reason. The New task form, `tb new` and the controller all use it. The order of rules:

1. The user's explicit choice (`machine`, `--machine`) wins. A start fails with a reason when that machine cannot run the task.
2. Hard filters remove a machine when:
   - it is offline, or its last event is more than 30 s old
   - the folder or repository is missing there (the existing `/folders` route answers per machine, `server/index.ts:1520`)
   - it has no signed-in account of the agent, or each such account is at `maxParallel` or at 100% usage (`accounts.unavailable`, `server/accounts.ts:185`)
3. Routing rules: fleet rules, then local rules (section 4).
4. Score: free account slots across the login (section 3), then usage, then the agent count against `load.noteAbove()`, then delay.

Proposed: the result shows "Placed on studio: 3 free slots on claude-default, 41% weekly use". This uses the style of the `why` text of `accounts.pick` today.

## 6. What breaks when a machine is offline or the link is slow

| Item | Today | Proposed |
|---|---|---|
| Task state | The list keeps the last tasks of the machine with `online: false` (observed, `server/machines.ts:58-60`). The cards do not show the age of the data (inferred). | Each item shows "as of <time>". Status values are not trusted after 30 s and show as "unknown". |
| Message to a remote task | The forward fails with 502. The message is lost unless the sender tries again (observed, `server/index.ts:1548`). | The sender's server keeps an outbox for each peer with an idempotency key. It sends the message when the peer is back, and shows "queued for <machine>". It drops the message after 24 h and tells the sender. |
| Card for a remote action by the controller | The card waits on the source. Approval runs the forward then. If the peer is offline, the run fails (observed, `server/index.ts:1535`, `1539`). | The card lives on the owner machine (section 4). If the owner is offline, no card exists yet. The controller gets "machine offline". |
| Card on the offline machine | The other machines do not show it (observed, section 3). | The read copy shows it as "machine offline: decide later". The fleet never queues a decision. The facts on a card can change. `merge-stale.ts` already refreshes stale merge cards locally. |
| Terminal | The socket closes with 4502 (observed, `server/index.ts:2615`). | No change. The dashboard shows the reason. |
| Browser view | Frames drop above a 2 MiB backlog (observed, `server/browser-forward.ts:11`). | No change. |
| Slow link | Each poll takes up to 8 s (observed, `server/machines.ts:40`). Polls do not wait for each other, so slow polls can overlap (inferred). | The event stream sends only changes. One resync request has its own timeout. |
| Task on an offline machine | The agent keeps running there. Its tmux session is local (observed, README). | No change. The data merges when the stream reconnects. |

## 7. What does not work across machines today

| Feature | Today | Needs |
|---|---|---|
| Task browser view | Works. The view and signed browser actions are forwarded (observed, `server/browser-forward.ts`, commit `cd0bc60`). README "Known limits" still says that task browsers do not work for tasks on other machines. That text is out of date for the view (inferred). | Fix the README line. Task #15 should test `tb browser open` and the sign-in transfer. |
| Task processes (`tb run`) | Hidden for remote tasks (observed, `web/src/components/TaskRuntime.tsx:18`). | Forward `/api/tasks/:id/procs*` and the log stream through the peer route. Size S. |
| Terminals | Work through a forwarded WebSocket. The peer's full token is in the URL query (observed, `server/index.ts:2611`). | Use a signed header in place of `?token=`. |
| Documents between tasks | Do not work between machines (observed, README "Known limits"). Read works with `?machine=` (observed). | A peer route that copies one outbox file into the target task's inbox. Use the file checks of `transfer.verifyFile` (`server/transfer.ts:130`). |
| Inbox file upload | Hidden for remote tasks (observed, `web/src/components/Docs.tsx:73`). | The same peer route as documents. |
| Worktrees | Each worktree is local to its machine (inferred, `server/task-worktree.ts`). A task can move with a checked transfer (observed, `server/transfer.ts:386`). | No shared worktree. Placement (section 5) must check that the repository exists on the target. |
| Folders and Browse… | Forwarded with `?machine=` (observed, `server/index.ts:1520`). | No change. |
| Scopes (`tb scope request`) | Local to the owner machine (inferred). | The card shows in the fleet view (section 3). The scope stays local. |
| Groups and managers | Local (section 3). | Fleet groups (section 3). |
| Mail | Local (section 3). | One mail machine (section 3). |
| Accounts and usage | Local (section 3). | Read copy merged by login (section 3). |

## 8. Approvals: which stay local, and how a remote or phone dashboard reaches them

### Today

`fromDashboard` is true only for a browser at a `127.0.0.1` or `localhost` origin (observed, `server/index.ts:255`, `645`). Many cards accept a decision only from `fromDashboard`. Examples are pull requests, merges, pushes, scopes, standing approvals, allow always rules and limit resets (observed, `server/index.ts:594-683`, `1144`, `1818`). A forwarded request carries a token, so the owner machine refuses these decisions from a peer (inferred). The user must sit at the owner machine.

### Proposed principals

| Principal | How the server knows it | Proposed |
|---|---|---|
| Local dashboard | Local origin, no token (today) | No change |
| Remote dashboard on this machine | The serve address origin, plus the device credential of task #16, plus `Tailscale-App-Capabilities` with role `user` | Same rights as the local dashboard, except the items in the "stay local" list below |
| Peer-relayed dashboard decision | Signed by a peer (section 2). The body says that the peer's own check for the dashboard passed. | May decide cards of the classes in the next list |
| Agent, controller, peer machine | Today's rules | No change |

The relay uses the pattern that already exists for signed browser actions (observed, `server/index.ts:1529-1534`, `server/runtime-routes.ts:103-106`).

### Cards that any dashboard can decide (proposed)

- permits
- new tasks, sends and status changes
- scopes
- questions (pending)
- pull requests and merges
- pushes that are not forced

### Actions that stay on the owner machine's own dashboard (proposed)

The user can still reach the owner machine's dashboard from a phone through that machine's serve address. The decision does not go through another machine.

- Release and restart cards for that machine's server. A release changes the server that checks every other decision.
- Settings that lower control: `permissionAutoApprove`, `controllerCanApprovePermits`, urgent mode (`server/index.ts:1573`, `1459`).
- Allow always rules and standing approvals (`server/index.ts:520`, `660`).
- Adding or removing a fleet member, and the join card of section 2.
- Force push cards.
- Rollback. It has no card and stays a command that only the user runs (observed, README).

Proposed: a phone can also use a second factor from task #16 (for example a passkey) for the "stay local" actions. Task #16 decides whether to require it.

## Options and recommendation

| Question | Options | Recommendation |
|---|---|---|
| 1. Discovery | Manual list. Tailscale peer list. Tailscale Services. mDNS. | Tailscale peer list with a `/api/fleet/hello` probe. Keep manual add. |
| 2. Trust | Shared token. Identity header only. App capability with a call back and a key for each machine. | App capability, call back and Ed25519 keys. A peer identity with an allow list of routes. |
| 3. Fleet view | Mesh polling. Hub. Mesh event stream with owner data. | Mesh event stream. The owner keeps each object. The other machines keep read copies. |
| 4. Controller | Local only. One fleet controller. One fleet-aware controller on each machine. | One fleet-aware controller on each machine. The owner machine applies its own policy. |
| 5. Placement | User choice. Text rules. Ranked placement. | User choice, then filters, then rules, then score, with a reason. |
| 6. Offline | Fail (today). Queue everything. Queue messages only. | Queue messages with a time limit. Never queue a decision. |
| 7. Cross-machine gaps | See section 7. | Peer routes for processes, documents and uploads. |
| 8. Approvals | Owner dashboard only (today). Relay all. Relay most and keep a short list on the owner. | Relay most. Keep the list in section 8 on the owner machine's own dashboard. |

## Build plan

Sizes: S is up to 1 day, M is 2 to 4 days, L is 1 to 2 weeks. The sizes are estimates for one agent with tests.

1. **Fleet identity and keys (M).** Add `~/.taskboard/fleet-key`, signed peer requests, and the `peer:<id>` identity with its route allow list. Keep the token path for old peers. This step replaces the full token in `machines.call` and in the terminal URL. Tests: a signature that is wrong, old or replayed fails.
2. **Enrollment without tokens (M).** Add `/api/fleet/hello`, `/api/fleet/enroll` and `/api/fleet/challenge`. Add the check of `Tailscale-App-Capabilities` and the `tailscale whois` call back. Add the join card. The step depends on step 1.
3. **Discovery (S).** Add `server/fleet-discovery.ts` (`tailscale status --json`, the probe and the CLI path list). Show "found on tailnet: Join" on the Machines page. The step depends on step 2.
4. **Event stream (L).** Add a signed WebSocket between peers with owner versions and resync. Remove the 2 s poll. Show "as of" and "unknown" for stale data. The step depends on step 1.
5. **Fleet read copies (L).** Replicate groups, cards, pending questions, accounts merged by `who`, and mail items. Show them on all pages with a machine label. The step depends on step 4.
6. **Remote dashboard principal (M).** Accept the serve origin with task #16's device credential and the `user` role. Add the "stay local" list. The step depends on task #16 and step 2.
7. **Relay of dashboard decisions (M).** Sign dashboard decisions to the owner machine for the classes in section 8. The step depends on steps 1, 5 and 6.
8. **Controller policy on the owner (S).** Replace the card that always opens on the source (`server/index.ts:1537`) with the owner's Settings. The step depends on steps 5 and 7.
9. **Placement (M).** Add `placement.rank`, used by the New task form, `tb new` and the controller. Add fleet routing rules. The step depends on step 5.
10. **Offline outbox (S).** Queue messages for each peer with an idempotency key and a 24 h limit. The step depends on step 4.
11. **Cross-machine gaps (M).** Add peer routes for task processes, document send and inbox upload. Fix the README line about task browsers. The step depends on step 1.
12. **Fleet groups and managers (M).** Let groups hold fleet ids. Let managers send to tasks on other machines through the peer route. The step depends on step 5.

Total: about 6 to 9 weeks for one agent (inferred from the sizes).

## Open questions

- What capability name does the user want for the tailnet grant? The placeholder is `github.com/mgczacki/taskboard/cap/fleet`.
- The devices are user-owned today (observed). Does the user want to keep them user-owned or tag them with `tag:taskboard`? The design works for both. The tailnet policy is different for each.
- Which machine is the mail machine?
- What does task #16 choose as the device credential? Step 6 waits for that decision.
- Do the results of task #15 confirm the "today" rows in sections 3, 7 and 8?

Next action: the user reviews this design and answers the open questions. Then step 1 can start as its own task.
