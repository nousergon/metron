-- What a broker reports otherwise than we do, from the first day on which it was seen. The days are those of its lists.
create table difference (
  account text not null references account (id),
  kind text not null,
  symbol text not null, -- empty for the whole account
  first_seen date not null,
  last_seen date not null,
  gone date, -- null as long as it is there
  primary key (account, kind, symbol, first_seen)
);
create unique index on difference (account, kind, symbol) where gone is null;
