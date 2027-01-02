-- Whether all cash of that evening was in dollars. Null if nobody noted it, as in an evening of an earlier release.
alter table evening add column only_dollars boolean;
