-- The broker's own value of the whole account, as {"currency", "amount"}. Without it there is nothing to compare with.
alter table statement add column total jsonb;
