ALTER TABLE salary_slips
  ADD COLUMN IF NOT EXISTS payroll_release_date TIMESTAMPTZ;

UPDATE salary_slips
   SET payroll_release_date = published_at
 WHERE payroll_release_date IS NULL
   AND published_at IS NOT NULL;
