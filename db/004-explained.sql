-- Figures of this name differ on purpose from this day on. An empty account stands for all of them.
create table explained (
  name text,
  account text,
  from_day date,
  reason text not null,
  primary key (name, account, from_day)
);
