-- What the owner says that shares cost which arrived without it. An entry that fits no transfer has no effect.
create table entered_cost (
  account text references account(id),
  symbol text,
  date date,
  acquired date not null check (acquired <= date),
  cost_per_share numeric not null check (cost_per_share >= 0),
  primary key (account, symbol, date)
);
