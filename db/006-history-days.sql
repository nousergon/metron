-- The days of which a broker has listed all transactions, and the day under which it lists each. An earlier release leaves these out.
alter table statement add column history datemultirange not null default '{}';
alter table "transaction" add column listed date;
alter table lot add column listed date;
