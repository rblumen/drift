# Key rotation runbook (draft)

> **Draft for the owner's review** (M6, #462). Rotate `TOKEN_ENC_KEYS` yearly or on suspicion (build plan, ongoing tasks). Rotate the others on suspicion. Never paste a key into a terminal that echoes it, an issue, a PR or chat. Generate values with the clipboard commands in `runbook-m3-setup.md` §6.

Each key lives in three places: Vercel env vars (Production, and Preview for staging), Bitwarden (that environment's note), and nowhere else. Rotate staging first and check it, then production.

## 1. `TOKEN_ENC_KEYS` (application-level encryption, spec D10)

**What it protects.** AES-256-GCM encryption of:
- SnapTrade user secrets (`snaptrade_users.user_secret_enc`, Commercial mode, M9; empty in Personal-key mode);
- problem-report snapshots (`support_reports.snapshot_enc`, #458).

Each value is stored as `v<n>:base64(iv‖ciphertext‖tag)`. New values use the highest version in the keyring. Decryption accepts any version listed (`api/_lib/crypto.ts`).

**Losing a version that is still in use makes those values unreadable.** For SnapTrade secrets, every user must re-link. Never delete a version until step 6 confirms nothing uses it.

Steps:
1. Generate a new key, the next version: `v2:` + 32 random bytes in base64. Use the `TOKEN_ENC_KEYS` command in runbook-m3-setup §6 with `v2:` in place of `v1:`.
2. In Bitwarden, add the new key **next to** the old one. Don't replace it.
3. In Vercel, set `TOKEN_ENC_KEYS` to `v1:<old>,v2:<new>` (comma-separated, old first) and redeploy. New writes now use `v2`; old values still decrypt.
4. Check: the `/api/v1/health` route answers OK, linking a brokerage works, and sending a problem report with a snapshot works (on staging first).
5. Re-encrypt the old values:
   - **Problem-report snapshots** are short-lived support data. Either wait until no report older than the rotation is still needed, or delete old snapshots by setting `snapshot_enc = null` on reports closed before the rotation (a migration or a logged admin task).
   - **SnapTrade secrets (M9):** run the re-encryption script, which **is not built yet** (follow-up). It must decrypt and re-encrypt each row in place with the same context, `encryptionContext(table,rowId)`, log counts only, and be idempotent.
6. Confirm nothing uses `v1`. Count rows per version without reading any values:
   ```sql
   select split_part(snapshot_enc, ':', 1) as v, count(*) from public.support_reports where snapshot_enc is not null group by 1;
   select split_part(user_secret_enc, ':', 1) as v, count(*) from public.snaptrade_users group by 1;
   ```
7. Only when `v1` shows 0 rows everywhere: remove `v1:<old>` from Vercel and redeploy. Keep it in Bitwarden, marked retired, for 30 days, then delete it.

**On suspicion of a leak:** the old key must stop working, so step 7 can't wait for the data to age out. Rotate, re-encrypt or delete every `v1` value, then remove `v1`. If the database leaked too, treat the SnapTrade secrets as exposed: delete those SnapTrade users so the users re-link ([breach-response.md](breach-response.md) §2).

Your local copy for `npm run admin:read -- snapshot` must be the same keyring. Copy it from Bitwarden into the shell only for the read, then remove it.

## 2. `TICKER_REF_KEY` (ticker refs in logs, spec §8)

There's no data to migrate. Changing the key changes every ref, so old logs and Sentry issues no longer match new ones. Rotate only on suspicion.
1. Generate a new key (runbook-m3-setup §6), replace it in Vercel and Bitwarden, and redeploy.
2. Note the date in Sentry (a release note or comment): refs before and after it don't match.
3. Locally, `scripts/admin/ticker-ref.ts` needs the new key.

## 3. `CRON_SECRET`

Safe to rotate any time. Vercel Cron sends it as `Authorization: Bearer …`.
1. Generate a new secret, replace it in Vercel and Bitwarden, and redeploy. Cron jobs pick it up from the new deployment.
2. Check: the next scheduled run of the health, alerts and deletion crons succeeds (Vercel → Cron Jobs → logs).

## 4. Others

| Secret | Where to rotate | Then |
|---|---|---|
| `SUPABASE_SECRET_KEY` | Supabase → Settings → API keys: create a new one | Set it in Vercel, redeploy, check `/api/v1/health`, delete the old key |
| `RESEND_API_KEY` | Resend → API keys | Set it in Vercel, redeploy, send a test (sign-in email) |
| `SNAPTRADE_CONSUMER_KEY` | SnapTrade dashboard | Set it in Vercel, redeploy, sync once |
| `SENTRY_DSN` | Sentry → project → Client keys | Set it in Vercel, redeploy |
| Database password and pooler URIs | Supabase → Database | Update the GitHub `production`/`staging` environment secret `SUPABASE_DB_URL` and Bitwarden |

Record each rotation (date, which key, why) in Bitwarden's note for that environment.
