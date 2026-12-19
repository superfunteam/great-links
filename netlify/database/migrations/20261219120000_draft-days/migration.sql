-- Autopilot: when the written holes can't fill a day, the build fills it from
-- the rated word pool and saves it as a draft. A draft is held back from
-- players until the day before it plays, unless an editor approves or edits
-- it first. Additive only.
alter table schedule_days add column if not exists draft boolean not null default false;
