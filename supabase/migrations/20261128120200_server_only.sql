-- M3 database foundation, part 3: server-only tables.
-- Spec: docs/v1/spec-account-linking.md §4.2 "Server-only tables", D10, D18, D22.
--
-- RLS is on and there are no policies, so the anon and authenticated roles
-- see nothing even if a grant is ever added by mistake. Only service_role (the
-- secret key, used by the few api/v1/ routes D18 lists) has grants. The one
-- exception is referral_codes, whose owner can read their own code.

-- ---------------------------------------------------------------------------
-- snaptrade_users (Commercial mode only; not used in Personal-key mode, §6.4)
-- ---------------------------------------------------------------------------
create table public.snaptrade_users (
  user_id uuid primary key references auth.users (id) on delete cascade,
  snaptrade_user_id text not null unique,  -- random, never the email
  -- 'v<n>:' + base64(iv + ciphertext + tag), AES-256-GCM with the TOKEN_ENC_KEYS keyring (D10).
  user_secret_enc text not null check (user_secret_enc ~ '^v[0-9]+:[A-Za-z0-9+/=]+$'),
  created_at timestamptz not null default now(),
  last_active_at timestamptz
);
alter table public.snaptrade_users enable row level security;

-- ---------------------------------------------------------------------------
-- waitlist (§5.2)
-- ---------------------------------------------------------------------------
create table public.waitlist (
  id bigint generated always as identity primary key,
  email extensions.citext not null,
  interest text not null check (interest in ('beta', 'premium')),
  user_id uuid references auth.users (id) on delete set null,
  price_variant text,
  note text,
  heard_from text,
  heard_from_detail text,
  referral_code text,
  updates_opt_in boolean not null default false,
  created_at timestamptz not null default now(),
  invited_at timestamptz,
  unique (email, interest)
);
create index waitlist_user_id_idx on public.waitlist (user_id);
alter table public.waitlist enable row level security;

-- ---------------------------------------------------------------------------
-- support_reports (§5.9, §5.12)
-- ---------------------------------------------------------------------------
create table public.support_reports (
  id bigint generated always as identity primary key,
  user_id uuid references auth.users (id) on delete cascade,
  kind text not null default 'problem' check (kind in ('problem', 'feedback')),
  created_at timestamptz not null default now(),
  description text,
  diagnostics jsonb,                    -- no amounts or names
  portfolio_snapshot_enc text check (portfolio_snapshot_enc ~ '^v[0-9]+:[A-Za-z0-9+/=]+$'),
  status text not null default 'open' check (status in ('open', 'closed')),
  closed_at timestamptz
);
create index support_reports_user_id_idx on public.support_reports (user_id);
alter table public.support_reports enable row level security;

-- ---------------------------------------------------------------------------
-- support_access_log (D22). Append-only: service_role can insert and select,
-- never update or delete (see the grants migration). No FKs, so the record of
-- an access outlives the profile or report it was about.
-- ---------------------------------------------------------------------------
create table public.support_access_log (
  id bigint generated always as identity primary key,
  accessed_by text not null,            -- the maintainer
  subject_user_id uuid,
  report_id bigint,
  scope text not null,                  -- what was read
  reason text not null,
  accessed_at timestamptz not null default now()
);
create index support_access_log_subject_idx on public.support_access_log (subject_user_id, accessed_at desc);
alter table public.support_access_log enable row level security;

-- ---------------------------------------------------------------------------
-- referral_codes (M7)
-- ---------------------------------------------------------------------------
create table public.referral_codes (
  code text primary key check (code ~ '^[A-Za-z0-9_-]{4,32}$'),
  user_id uuid not null unique references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.referral_codes enable row level security;

create policy referral_codes_select_own on public.referral_codes
  for select to authenticated
  using (user_id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- rate_limits (fixed windows; written only by public.check_rate_limit)
-- ---------------------------------------------------------------------------
create table public.rate_limits (
  key text not null check (char_length(key) between 1 and 200),  -- route + hashed IP
  window_start timestamptz not null,
  count integer not null default 0 check (count >= 0),
  primary key (key, window_start)
);
create index rate_limits_window_start_idx on public.rate_limits (window_start);
alter table public.rate_limits enable row level security;
