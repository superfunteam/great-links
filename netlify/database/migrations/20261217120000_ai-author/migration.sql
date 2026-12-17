-- AI puzzle author: the master word pool (pairs and seeds) moves into the
-- database so editors can approve, reject and rate entries, plus a queue of AI
-- jobs run by the ai-worker background function. tools/pairs.txt and
-- tools/seeds.txt stay the 'repo' source; netlify/lib/pool.mjs copies any
-- missing repo entry in as approved (never resurrecting a rejected row).
-- Additive only.

create table pool_pairs (
  phrase       text        primary key check (phrase ~ '^[a-z]{2,10} [a-z]{2,10}$'),
  status       text        not null default 'approved' check (status in ('approved','pending','rejected')),
  source       text        not null default 'repo' check (source in ('repo','ai','editor')),
  familiarity  smallint    check (familiarity between 1 and 5),
  -- subset of {obscure, regional, offensive, ambiguous, brand, not_a_phrase}, validated in code
  flags        text[]      not null default '{}',
  note         text        check (note is null or length(note) <= 300),
  proposed_by  bigint      references staff (id) on delete set null,
  reviewed_by  bigint      references staff (id) on delete set null,
  reviewed_at  timestamptz,
  rated_at     timestamptz,
  created_at   timestamptz not null default now()
);
create index pool_pairs_status on pool_pairs (status);

create table pool_seeds (
  word         text        primary key check (word ~ '^[A-Z]{3,5}$'),
  status       text        not null default 'approved' check (status in ('approved','pending','rejected')),
  source       text        not null default 'repo' check (source in ('repo','ai','editor')),
  note         text        check (note is null or length(note) <= 300),
  proposed_by  bigint      references staff (id) on delete set null,
  reviewed_by  bigint      references staff (id) on delete set null,
  reviewed_at  timestamptz,
  created_at   timestamptz not null default now()
);
create index pool_seeds_status on pool_seeds (status);

create table ai_jobs (
  id           bigserial   primary key,
  kind         text        not null check (kind in
                 ('seed_chains','generate_puzzle','generate_course','suggest_pairs','rate_pairs','scout_seeds')),
  status       text        not null default 'queued' check (status in ('queued','running','done','error')),
  input        jsonb       not null default '{}',
  result       jsonb,
  error        text,
  progress     jsonb,
  usage        jsonb,
  created_by   bigint      references staff (id) on delete set null,
  created_at   timestamptz not null default now(),
  started_at   timestamptz,
  finished_at  timestamptz
);
create index ai_jobs_owner on ai_jobs (created_by, created_at desc);

-- One row per Anthropic API request (via the Netlify AI Gateway), failed and
-- refused calls included. cost_usd and credits are ESTIMATES from token counts
-- (netlify/lib/ai-author.mjs price table); the Netlify bill is authoritative.
-- Netlify bills only requests that end successfully, so an HTTP-level failure
-- costs 0; a 200 is billed from its usage even on refusal or max_tokens.
create table ai_calls (
  id                 bigserial     primary key,
  job_id             bigint        references ai_jobs (id) on delete set null,
  kind               text          not null,
  model              text          not null,
  staff_id           bigint        references staff (id) on delete set null,
  input_tokens       int           not null default 0,
  output_tokens      int           not null default 0,
  cache_read_tokens  int           not null default 0,
  cache_write_tokens int           not null default 0,
  ms                 int,
  stop_reason        text,
  ok                 boolean       not null default true,
  error              text,
  request_id         text,                 -- Anthropic 'request-id' response header
  nf_request_id      text,                 -- Netlify 'x-nf-request-id' response header
  cost_usd           numeric(10,6) not null default 0,
  credits            numeric(12,4) not null default 0,
  created_at         timestamptz   not null default now()
);
create index ai_calls_at on ai_calls (created_at desc);
