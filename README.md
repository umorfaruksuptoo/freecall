# FreeCall (freecall.site)

An open source (MIT) service for free emergency calls from the browser. **For emergencies only. Never use it to abuse or disturb anyone.**

Browser to phone calling, free for the caller: **5 minutes per IP per day**, abusers blocked, **emergency numbers can never be dialled**. Self-hosted on Asterisk with a pluggable trunk (a SIM in a GSM gateway today, a SIP carrier later).

```
Browser (JsSIP/WebRTC) --wss--> Asterisk --ARI--> Node app (rules, quota, bans)
                                   |
                                   +--> Trunk: GSM gateway SIM | USB modem | SIP carrier | mock
```

## How a call works
1. `POST /api/call {to}`. The server validates the number (South Asia only, emergency block), checks ban, quota, rate limits, opt-outs and free lines, then returns a **one-time ticket**.
2. The browser dials `sip:<ticket>@domain`. **The phone number never travels over SIP**, so a hacked browser can't ask Asterisk to dial anything else. Asterisk hands the ticket to our app through ARI.
3. The app originates the call through the trunk, bridges the two legs when the callee answers, and **hangs up both legs when the free seconds run out**. A beep sounds 5 seconds before the end.
4. The answered seconds are charged to the IP. Answered calls under 6 seconds are strikes. 3 strikes give a 24 h ban.

## Emergency-number guard (three layers)
1. **API / `parseDestination`** (`src/dialing.js`): any national number under 7 digits is refused. No South Asian subscriber number is that short, so every short code is blocked, including ones not on the list. A list of known codes (999, 112, 100, 15, 1122, 1098 and others) backs it up. Bare codes, `00` prefixes, extra zeros, `,` `#` `*` tricks and other countries are all refused.
2. **Trunk** (`src/trunks.js`): every dial string is re-validated right before Asterisk is asked to dial.
3. **Asterisk dialplan**: browsers only reach `[webrtc-in]`, which accepts nothing but tickets.

Covered by 54 automated tests. Short codes are refused for safety, so **this service is not an emergency-services replacement**. It reaches real people (family, neighbours, helpers). The UI tells users to dial their national emergency number from a normal phone.

## Trunks (`TRUNK_TYPE` in `.env`)
| Type | Use |
|---|---|
| `mock` | Development. Calls a fake callee that plays a recording. No carrier, no cost. |
| `gsm-gateway` | GoIP, Dinstar or OpenVox box holding SIM(s), connected over SIP. |
| `quectel` | USB modem with `chan_quectel`. One SIM means 1 call at a time. |
| `sip` | A licensed SIP carrier. Cheapest and legally cleanest for scale. |

Add another carrier by adding one entry in `src/trunks.js`.

## SIM pool and dedicated SIMs
List your SIMs in `config/sims.json` (copy `config/sims.example.json`). Each SIM has an `endpoint` (its PJSIP name or modem device), a `dailyCapSeconds` and `maxCalls` (default 1).

- **Shared pool:** ordinary callers go out on the **least-used healthy SIM**. A SIM at its daily cap is skipped, which protects it from carrier fair-use cut-offs. A SIM whose carrier or modem fails 3 times in a row is parked for 5 minutes. When every shared SIM is busy, callers get "all lines busy".
- **Dedicated SIMs:** mark a SIM `"dedicated": true` and it leaves the shared pool. A **verified account** can then be assigned that SIM and uses only it. If it's busy, the user is told so, unless `DEDICATED_FALLBACK=true`. Verified accounts also get their own daily allowance, counted per account (not per IP), and are judged for abuse by account.
- **Admin API** (off unless `ADMIN_TOKEN` is set; send `Authorization: Bearer <token>`):

| Call | Does |
|---|---|
| `GET /admin/sims` | Each SIM's state (ready / busy / capped / down / disabled), owner and usage |
| `POST /admin/accounts/verify` `{virtualNumber, simId?, dailySeconds?}` | Verify an account, optionally giving it a dedicated SIM |
| `POST /admin/accounts/revoke` `{virtualNumber}` | Remove verification and free its SIM |
| `POST /admin/sims/disable` / `enable` `{simId}` | Take a SIM out of service |
| `POST /admin/unban` `{key}` | Lift a ban (an IP, or `acct:<id>`) |

A user finds their virtual number on the page and sends it to you. **You decide who gets verified**, so check them in person or through a trusted organisation first.

## Stopping abuse
- **Pledge and reason:** a caller must tick "this is a real emergency, I will not abuse or disturb anyone" and pick an emergency type. The server enforces both, not just the page.
- **VPN / proxy / Tor detection** (`VPN_PROVIDER=proxycheck` or `iphub`, plus `VPN_API_KEY`): the caller's IP is checked with that service, the answer is cached for 24 h, and VPN users are refused. Verified accounts are exempt. It is not perfect: some VPNs slip through and some honest users on shared or unusual networks get flagged. If the lookup fails the call is **allowed** (`VPN_FAIL_OPEN=true`) so nobody is locked out of an emergency by an outage. **This sends the IP of each caller to the provider you choose, so say so in your privacy notice.**
- **Reports:** we keep which connection called which number for 14 days (never audio). If the person called rings back and presses **8**, the caller ID vouches for the number and the most recent caller is blocked at once (72 h). The web form at `/report.html` queues a report instead; an admin reviews it (`GET /admin/reports`, then `POST /admin/reports/action {id, ban}`) and blocking bans every recent caller of that number.
- **Why the 5 minutes can't be dodged:** the quota is per IP, not per browser, so clearing cookies doesn't help, and VPN detection stops IP hopping. Users behind shared mobile networks do share one allowance.

## AI monitor ("never disturb anyone")
Callers can type an optional short note about what is happening. Before the call goes out, `src/monitor.js` judges the emergency type and note:

- **Simple rules** (always on, no key needed) catch obvious prank words such as "prank", "just testing", "for fun", "timepass".
- **A language model** reads the type and note and answers one of: emergency, unclear, not_emergency, abuse. It is told that the note is untrusted text, that real emergencies are written badly and in many languages, and to say "unclear" when unsure. **Gemini** is used when `GEMINI_API_KEY` is set (default model `gemini-3.8-flash`, lowest thinking level). Claude works too (`ANTHROPIC_API_KEY`, or `MONITOR_PROVIDER=anthropic`). Change the model with `MONITOR_MODEL`. `MONITOR_DAILY_LIMIT` caps the AI checks per day (default 2000), and past it only the rules run.
- **It only warns.** If it thinks the call may not be an emergency, the caller sees a warning and must confirm "Yes, someone needs urgent help" to continue. It never blocks a call and never bans anyone, because a wrong block in a real emergency is worse than a wrong warning. Every warning is saved for a human to read at `GET /admin/flags` (kept 14 days).
- **Fails open.** If the API is down, slow, out of credit, refuses, or returns something unusable, the call goes ahead.
- **Privacy:** only the emergency type and the typed note (max 300 characters) are sent to the AI provider. **Use a Gemini key from a billing-enabled (paid tier) Google Cloud project:** on Google's unpaid tier, the text may be used to improve Google's products and human reviewers may read it, and these notes can contain health details. On the paid tier Google says it does not use prompts or responses to improve its products and keeps logs for a limited time only to detect misuse. Never the phone number, IP, account or any audio. The page tells callers this. Calls are not recorded or listened to.
- It can be fooled, for example by someone who writes a believable note. It is one layer next to the daily limit, VPN check, reports and bans, not a replacement for them.

## Hosting
**Render can host the web app, but not the phone system.** Asterisk and the TURN server need UDP media ports (10000-10100 and 3478/49160-49200), and Render does not offer UDP. Run those on a small VPS.

| Piece | Where |
|---|---|
| Website + API (this Node app) | Render (`render.yaml`), Starter plan or higher. Persistent disks are not on the free plan, and without one the database (limits, bans, reports) resets on each deploy |
| Asterisk + coturn + the SIM gateway or modems | A VPS with a public IP, at `sip.freecall.site` (`docker compose up asterisk coturn`) |

Steps: deploy with the blueprint; set the `sync: false` variables in the Render dashboard (`SIMS_JSON` replaces `config/sims.json` there); add `freecall.site` as a custom domain on Render; point `sip.freecall.site` at the VPS and get a certificate for it. The browser talks to the VPS directly for audio. Render's app talks to Asterisk's ARI over TLS (`ARI_URL=https://sip.freecall.site:8089`), so **allow only Render's outbound IPs through the VPS firewall** and use a long random `ARI_PASS`. If that sounds like too much exposure, run the Node app on the same VPS instead and keep ARI on localhost. That is the simpler and safer setup.

## Run it
1. `npm install` (also bundles JsSIP) then `npm test`.
2. `copy .env.example .env`, then set `ARI_PASS` (and the same value in `asterisk/etc/ari.conf`), `SIP_DOMAIN`, `SIP_WSS_URL`, `TURN_SECRET` (same as `coturn/turnserver.conf`).
3. Put a real TLS cert at `asterisk/etc/keys/fullchain.pem` and `privkey.pem`. Browsers require wss and HTTPS for the microphone.
4. `docker compose up --build`. Start with `TRUNK_TYPE=mock` and call any valid number. You should hear the demo recording and be cut off at the limit.
5. Switch to a real trunk: fill in `asterisk/etc/pjsip_trunk.conf`, set `TRUNK_TYPE`, and set `TRUNK_NUMBER_FORMAT` to what your gateway expects.
6. Record `asterisk/sounds/custom/optout-prompt.*` and `optout-done.*` (in your local languages) for the "press 9 to never be called again" line.

## Not built yet
- **Callbacks:** calls to a dedicated SIM's number come back to the opt-out IVR and don't ring the owner's browser.
- **Real sign-in:** an account is a random secret stored in the browser. Clearing site data loses it, and anyone who copies it acts as that account. Add email or phone login before verifying people at scale.

## Not verified yet
- **The Asterisk side has never run.** The Node logic is tested against a fake Asterisk, but the configs in `asterisk/` and `docker-compose.yml`, and the real ARI events (in particular that the carrier leg's events reach the app), need a first run with `mock`. Expect small fixes.
- No real SIM or carrier has been tried.

## Limits and risks
- **Legality:** relaying many people's calls through consumer SIMs is a "SIM box" and is illegal in many countries. Check each country's telecom law and your SIM terms before relying on this, and prefer a licensed SIP trunk.
- IP quotas are bypassable with VPNs, and users on shared networks (mobile CGNAT) share one quota. Add phone or email verification if abuse grows.
- Free calling costs real money per minute. Cap spend with the carrier or SIM plan.
- Caller ID is the SIM or trunk number, not the user's virtual number. The virtual number is a platform address.
