begin;

alter table public.experiences
  drop constraint experiences_day_check,
  add constraint experiences_day_check check (day between 1 and 31);

commit;
