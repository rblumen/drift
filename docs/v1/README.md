# Drift v1.0 planning

Planning docs for **Drift v1.0**, which adds Drift users, cross-device sync,
brokerage account linking, and shared households. Alpha and beta are
testing periods, not build stages: an internal alpha test (you alone) comes
first, then an open beta with hosted free accounts and linking offered as a
Premium waitlist; Premium opens only if demand justifies it (spec D24).
The current 0.x release series stays browser-only. Guest mode carries that
experience forward into v1.0.

| Doc | Purpose |
|---|---|
| [`study-account-linking.md`](study-account-linking.md) | Exploratory study: options, rationale, regulatory landscape, cost estimates. Historical record; the specs win where they differ |
| [`spec-account-linking.md`](spec-account-linking.md) | Product spec: decisions, data model, behavior, API, security |
| [`spec-households.md`](spec-households.md) | Household requirements and the shared vocabulary |
| [`build-plan-account-linking.md`](build-plan-account-linking.md) | Milestones, gates, and who does each step (agent vs. you) |
| [`runbook-m3-setup.md`](runbook-m3-setup.md) | M3 vendor setup, step by step: Supabase, Resend, Sentry, Cloudflare DNS, Vercel env vars, GitHub environments |
| [`runbook-key-rotation.md`](runbook-key-rotation.md) | Rotating `TOKEN_ENC_KEYS`, `TICKER_REF_KEY`, `CRON_SECRET` and vendor keys (draft, M6) |
| [`breach-response.md`](breach-response.md) | What to do if user data may be exposed: contain, investigate, notify (draft, M6) |
| [`../legal/`](../legal/) | Beta Terms and Privacy Notice (drafts, M6; the app renders these files) |

Read in this order: spec, then households, then build plan. Go to the study
when you want the "why".
