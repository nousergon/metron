-- The keys under which a broker gave the same row again.
alter table "transaction" add column other_keys text[] not null default '{}';
alter table lot add column other_keys text[] not null default '{}';
