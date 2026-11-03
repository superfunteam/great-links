-- Sponsorships: a sponsor's small logo on the game's home screen for one puzzle
-- day or a date range. Sales and pricing happen outside the app; this only
-- records who is placed where, plus the two events that report delivery.
-- Additive only: the events kind CHECK is dropped and immediately re-added wider.

create table sponsors (
  id          bigserial   primary key,
  name        text        not null check (length(name) between 1 and 80),
  url         text        check (url is null or (url ~ '^https://' and length(url) <= 600)),
  -- a validated data URL; served decoded by /api/sponsor-logo, never inlined into the game
  logo        text        not null check (logo ~ '^data:image/(png|jpeg|webp|svg\+xml);base64,' and length(logo) <= 200000),
  logo_v      int         not null default 1,           -- cache-buster, bumped when the logo changes
  archived    boolean     not null default false,
  archived_at timestamptz,                               -- when archived; reports credit it for days before this
  created_by  bigint      references staff (id) on delete set null,
  created_at  timestamptz default now(),
  updated_at  timestamptz default now()
);

-- A single puzzle is start_day = end_day. When ranges overlap, the shortest
-- span wins, then the newest (see netlify/lib/sponsors.mjs).
create table sponsorships (
  id          bigserial   primary key,
  sponsor_id  bigint      not null references sponsors (id) on delete cascade,
  start_day   date        not null,
  end_day     date        not null,
  note        text        check (note is null or length(note) <= 200),
  created_by  bigint      references staff (id) on delete set null,
  created_at  timestamptz default now(),
  check (end_day >= start_day),
  check (end_day - start_day <= 366)
);
create index sponsorships_range on sponsorships (start_day, end_day);

-- full list from 20261027120000 plus the two sponsor kinds
alter table events drop constraint if exists events_kind_check;
alter table events add constraint events_kind_check check (kind in
  ('open','round_start','round_resume','practice_start','share_card','share_code','nudge','drill_down','nod_click',
   'sponsor_view','sponsor_click'));
