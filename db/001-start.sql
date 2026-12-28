create table account (
  id text primary key,
  portfolio text not null,
  name text not null,
  tax_type text check (tax_type in ('taxable', 'deferred', 'free')),
  source text not null check (source in ('sample', 'file', 'flex', 'snaptrade'))
);

create table statement (
  account text primary key references account(id),
  day date not null,
  received_at timestamptz not null default now(),
  cash jsonb,
  holdings_complete boolean not null,
  lots_complete boolean not null,
  holdings_day date,
  lots_day date
);

create table holding (
  account text references account(id),
  symbol text,
  quantity numeric not null,
  cost numeric,
  currency text not null,
  value numeric,
  name text,
  kind text,
  primary key (account, symbol)
);

create table "transaction" (
  account text references account(id),
  key text,
  date date not null,
  currency text not null,
  kind text not null check (kind in (
    'buy', 'reinvest', 'sell', 'dividend', 'interest', 'deposit', 'withdrawal',
    'fee', 'split', 'transfer-in', 'transfer-out', 'exchange'
  )),
  symbol text,
  quantity numeric,
  price numeric,
  amount numeric,
  fees numeric,
  ratio numeric,
  cost_per_share numeric,
  market_value numeric,
  acquired date,
  to_amount numeric,
  to_currency text,
  counted_on date,
  primary key (account, key)
);

create table lot (
  account text references account(id),
  key text,
  symbol text not null,
  acquired date,
  closed date,
  quantity numeric not null,
  cost numeric,
  proceeds numeric,
  currency text not null,
  primary key (account, key)
);

create table evening (
  account text references account(id),
  day date,
  value numeric,
  cost numeric,
  cash numeric,
  shares jsonb,
  without_price text[],
  origin text not null check (origin in ('own', 'brought')),
  primary key (account, day)
);

create table figure (
  day date,
  portfolio text,
  account text,
  name text,
  subject text,
  ours numeric,
  other numeric,
  same boolean,
  reason text,
  primary key (day, portfolio, account, name, subject)
);
