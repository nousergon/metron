-- A later lot snapshot must not restore trades superseded by a real history,
-- even when the broker corrected the date or kind of a trade.
create table replaced_lot_trade (
  account text references account(id),
  key text,
  primary key (account, key)
);
