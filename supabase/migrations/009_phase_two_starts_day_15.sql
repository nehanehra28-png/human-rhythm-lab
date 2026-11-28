begin;

alter table public.phase_two_checks
  drop constraint phase_two_checks_day_check,
  add constraint phase_two_checks_day_check check (day between 15 and 31);

alter policy phase_two_own_read on public.phase_two_checks
  using (
    user_id = auth.uid()
    and public.is_cohort_member(cohort_id)
    and public.current_program_day(cohort_id) >= 15
  );

alter policy phase_two_own_insert on public.phase_two_checks
  with check (
    user_id = auth.uid()
    and public.is_cohort_member(cohort_id)
    and day <= public.current_program_day(cohort_id)
    and public.current_program_day(cohort_id) between 15 and 31
  );

alter policy phase_two_own_update on public.phase_two_checks
  with check (
    user_id = auth.uid()
    and public.is_cohort_member(cohort_id)
    and day <= public.current_program_day(cohort_id)
    and public.current_program_day(cohort_id) between 15 and 31
  );

commit;
