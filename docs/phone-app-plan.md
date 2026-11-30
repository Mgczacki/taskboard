# Phone web app for Taskboard: plan and gaps

Status: plan for task #16. This file is Step 1. Step 2 builds the items in the "Build" section.

Each claim has a tag:

- **[observed]**: I ran it or read it in the code.
- **[inferred]**: I did not test it. It follows from the code or from the vendor documents.
- **[unknown]**: I could not check it.

## 1. What a phone client needs

The phone must do five jobs. The table gives the server API that each job uses today.

| Job | Server API today | Phone gap |
| --- | --- | --- |
| Task list | `/ws/events` sends `tasks`, `groups` and `approvals` messages. `GET /api/tasks` returns the same list. | The list view puts 4 columns in 412 px. The titles wrap to one word on each line. [observed] |
| Task status | `Task.status`, `Task.ask`, `Task.statusSource` in the `tasks` message. `GET /api/tasks/:id/peek` returns the last screen lines as text. | The task panel uses an xterm terminal. A terminal is hard to use with a phone keyboard. [inferred] |
| Controller chat | `POST /api/tasks/controller/send` types a message. `POST /api/controller/start` starts the controller. `GET /api/tasks/controller/peek` returns its screen. | No chat view exists. The controller opens only as a terminal. [observed] |
| Approval cards | `/ws/events` `approvals` and `pending` messages. `POST /api/approvals/:id/approve` and `/deny`, `POST /api/permits/:id/decide`, `POST /api/pending/:id/answer`. | The Waiting page works at 412 px when the sidebar is off. Long hashes and paths go past the right edge. [observed] |
| Notifications | `Notification.requestPermission()` in the sidebar foot. Desktop notices come from `web/src/cardAlert.ts` while the page is open. "Notify me on my phone" asks the controller to use the Claude app. | No Web Push. A phone gets nothing when the page is closed. [observed] |

## 2. Test at a phone screen size

I started a test server on port 4399 with three fake tasks and one permit card. I used the task browser with the viewport `412x915x2.6,mobile,touch` and an Android Chrome user agent. Results:

- The sidebar (`.rail`) is 244 px wide. The main view gets 168 px. [observed]
- The notice stack covers the full List page. You must press Hide to see the list. [observed]
- With the sidebar hidden, the Waiting page is usable. The permit card shows Run, Copy and Deny. The SHA-256 text goes past the right edge. [observed]
- The header chips ("Nothing", "1 to approve") are cut at the right. [observed]
- The page has no web manifest, no service worker and no `theme-color`. Chrome cannot install it. [observed]

## 3. Access today and what a phone changes

- The server listens on `127.0.0.1` only (`server/config.ts` `HOST`). [observed]
- A `GET /api/...` request needs no credential. `GET /api/approvals` returned 200 with no header. [observed]
- A state change needs an allowed `Origin` (`http://127.0.0.1:4317` and three dev origins) or the token in `~/.taskboard/token`. [observed]
- The server treats a request as "the dashboard" (`fromDashboard` in `server/index.ts`) when it has an allowed `Origin` and no agent header (`x-taskboard-token`, `x-tb-actor`). [observed]

**Gap 1.** `tailscale serve --bg 4317` (the text in the Add machine dialog) publishes every `GET` route to every device on the tailnet with no credential. [inferred from the code]

**Gap 2.** A phone browser through Tailscale sends `Origin: https://<mac>.<tailnet>.ts.net`. I sent that origin to the test server:

- `POST /api/approvals/<id>/deny` returned **403** "origin not allowed". [observed]
- The WebSocket upgrade on `/ws/events` was closed with no response. [observed]

So today **a phone browser does not count as the dashboard for approvals**. It cannot approve, deny or receive live updates. [observed]

## 4. Secure access: options and choice

The user wants Tailscale plus one more layer. Tailscale is layer 1 in each option below.

| Option | What it stops | Cost | Problems |
| --- | --- | --- | --- |
| A. `tailscale serve` with HTTPS and tailnet access rules (ACLs) | Devices outside the tailnet. ACLs can limit access to the user's own devices. TLS keeps the traffic private and gives the "secure context" that a service worker and Web Push need. | Low. No server code. | Every device that the ACL allows can read all data. A lost phone that stays on the tailnet keeps access. This is layer 1, not a second layer. |
| B. A device token for each phone, which the user can revoke | A tailnet device that was never paired. A lost phone after revoke. | Medium. A cookie, a hash file and a Settings list. | The first copy of the token must reach the phone without a URL and without a log. Option C solves that. |
| C. A one-time pairing code (or QR code) | It is a way to start option B. It is not a layer by itself. | Low on top of B. | A QR code that holds the secret puts the secret in a URL or an image. A typed short code avoids that. |
| D. A second factor such as a passkey (WebAuthn) | A stolen cookie. A person who has the unlocked phone but not the screen lock. | High. WebAuthn needs CBOR and COSE parsing, or a new dependency. A passkey binds to one host name, so a change of the tailnet name breaks it. | No package for it is in the repository now. Android also asks for the screen lock again for each sign-in. |

**Choice: A + B, with C to deliver the token.** Reasons:

1. B adds a credential that Tailscale does not have: the user revokes one phone in Settings and the other devices keep access.
2. C gives B its first secret with no URL and no log. The code is short, used one time, and ends after 5 minutes.
3. A gives HTTPS, which the cookie (`Secure`), the service worker and Web Push need.
4. D adds more than it costs only when the phone can leave the tailnet. Add D later with a WebAuthn library, if the user wants it.

### Design

- **A second listener**, `127.0.0.1:<port + 1>` (4318 by default). It starts only when Settings > Phone access is on. The local listener on 4317 does not change. `tailscale serve` points at 4318. The command is `tailscale serve --bg --https=443 http://127.0.0.1:4318`. Both listeners use `127.0.0.1` only.
- **The gate on 4318** (`server/phone.ts`):
  - It removes the agent headers: `x-taskboard-token`, `x-tb-actor`, `x-tb-task-token`, `x-tb-mail-controller`.
  - It refuses `/api/hooks/*` and `/ws/cdp/*`. Only agents use them.
  - It sends the app files (HTML, scripts, manifest, icons) with no cookie. These files hold no data.
  - Each `/api` and `/ws` request needs a valid device cookie, with two exceptions: `POST /api/phone/pair` and `GET /api/phone/session`.
  - An `Origin` header must be `https://` and equal the phone address. The phone address is the value in Settings, or `https://` and the `Host` header.
  - By default, a request needs the `Tailscale-User-Login` header that `tailscale serve` adds. Tailscale Funnel (the public internet) does not add it, so the gate refuses Funnel traffic. [inferred from the Tailscale documents]
  - The gate records that login when the phone pairs. Later requests must have the same login.
- **The device cookie**: `tb_phone=<device id>.<secret>`, `HttpOnly; Secure; SameSite=Strict; Path=/`, 90 days.
  - The server keeps only the SHA-256 of the secret, in `~/.taskboard/phone-devices.json` (mode 0600).
  - The secret is never in a URL, never in a log line and never in the page's JavaScript.
- **The pairing code**: 8 characters from a 31-character set, about 40 bits.
  - The desktop dashboard (port 4317 only) makes it.
  - It is valid for 5 minutes and for one use. Five wrong entries end it.
  - The phone types it on the pairing screen.
- **Revoke**: Settings > Phone access lists each device, with its name, when it paired and when it was last used. Revoke deletes the hash at once. The phone can also remove itself with "Forget this phone".

### Does the phone count as the dashboard?

After the gate accepts a request, it sets `Origin` to the local origin (`http://127.0.0.1:4317`) and changes the `Referer` in the same way. The request then reaches the same routes as the desktop page. So:

- `fromDashboard` is true for a paired phone. The phone can approve the same cards as the desktop page. [observed in the tests of Step 2]
- An agent cannot use the phone path. The gate removes its headers, and it has no device cookie. [observed in the tests of Step 2]
- The rule "only the dashboard approves" stays the same. The phone becomes one more dashboard, and only after the user pairs it.

Limit, which exists today and does not change: an agent on the Mac can send a forged `Origin` header to 4317 with `curl`. The code says this check "guards against mistakes, not against an agent that deliberately calls the API" (`server/index.ts`). The phone path adds no new way around it. [observed in the code]

## 5. Build (Step 2)

1. **PWA**:
   - `web/public/manifest.webmanifest`, with 192 px and 512 px PNG icons and a maskable icon.
   - `theme-color` in `web/index.html`.
   - `web/public/sw.js`. It caches the app files only, and it never caches `/api`.
   - The page registers the service worker on an `https:` origin only, so the desktop page on `127.0.0.1` does not change.
2. **Add to home screen**: an "Install app" button that uses the `beforeinstallprompt` event, and short steps for the Chrome menu.
3. **Phone layout** (`web/src/components/Phone.tsx`), shown on the phone address, or on a narrow touch screen, or with `?phone=1`. It has four tabs:
   - Waiting: the existing Waiting page, which keeps all card logic.
   - Tasks: a short list in this order: Needs you, Working, Done, Other. A tap opens the status, the last screen lines and a message box.
   - Controller: a chat view. It shows the controller's last screen lines and a message box.
   - Phone: pairing state, notifications, install, and "Forget this phone".
4. **Push notifications** (`server/web-push.ts`):
   - VAPID keys (RFC 8292) are stored in `~/.taskboard/phone-vapid.json` (mode 0600).
   - `aes128gcm` encryption (RFC 8291) uses `node:crypto` only. A test checks it against the example in RFC 8291 Appendix A.
   - Push events:
     - a new approval card
     - a task that changes to `needs-you`
     - a task that changes from `working` to `unread`, `idle` or `review` (finished)
   - The text has the task number and title only. It has no command and no card detail. The push service (Google FCM for Chrome on Android) sees only the encrypted text. [inferred from RFC 8291]
   - The server sends only to known push service hosts. This stops a request to a local address.
5. **Settings > Phone access** on the desktop page: on/off, the `tailscale serve` command, the phone address, the pairing code, and the device list with Revoke.
6. **Tests**: the gate, pairing, revoke, the dashboard rule for a phone and for an agent, the push encryption vector, and the push triggers.

## 6. Results of Step 2

Files:

- `server/phone.ts`: settings, devices, pairing codes, the gate, the second listener and the `/api/phone/*` routes.
- `server/web-push.ts`: RFC 8291 encryption, the VAPID signature, sending, and the push events.
- `web/src/pwa.ts`, `web/src/components/Phone.tsx`, `PhonePair.tsx`, `PhoneSettings.tsx`, `web/src/phone.css`.
- `web/public/manifest.webmanifest`, `web/public/sw.js`, `web/public/icons/*`. `scripts/make-phone-icons.mjs` draws the icons.
- Tests: `tests/phone-access-server.test.ts`, `tests/phone-push.test.ts`.

Checks:

- The encryption gives the exact bytes of the RFC 8291 example. [observed in `tests/phone-push.test.ts`]
- A paired phone denied a permit card. The card shows `decidedBy.by: "user"`. [observed in the test and in the task browser]
- An agent header, the server token, a wrong origin, another tailnet login, a revoked cookie and a request without the tailnet header all get 401 or 403 on the phone listener. [observed in the test]
- The pairing code and the device secret are not in the server output. The server file has only the hash, with mode 0600. [observed in the test]
- At 412 x 915 px, the pairing screen, the four tabs and the Settings section work. Chrome offered "Add to home screen". [observed in the task browser on `http://127.0.0.1`]
- A real push through Google FCM to a real phone. [unknown: no phone and no tailnet in this task]
- The service worker on an https address. [unknown: the test had no https address]

Notes from the test:

- Opening a task terminal, or a decision notice to a task, resumes that task's agent. My fake test tasks started two real Codex sessions on the test server. I stopped them. The phone layout turns "Show the terminal below the card" off by default, so the Waiting page on a phone does not resume a task. [observed]

## 7. How to use it

1. On the Mac, open Settings > Phone access and turn on phone access.
2. Run `tailscale serve --bg --https=443 http://127.0.0.1:4318`.
3. Run `tailscale serve status`. Put the address in "Phone address" and select "Save the address".
4. On the phone, open that address in Chrome.
5. On the Mac, select "Make a pairing code". Type the code on the phone.
6. On the phone, open the Phone tab. Select "Turn on notifications" and "Add to home screen".

## 8. Open items

- I cannot test on a real Android phone or a real tailnet from this task. The Tailscale header names come from the Tailscale documents. [unknown until the user tests]
- The user must run `tailscale serve`. The task rules do not let me change the network setup.
- A passkey (option D) is not built. Add it later if the user wants it.
