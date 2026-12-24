ALTER TABLE monthly_payroll
  ALTER COLUMN mp_payroll_run_date DROP DEFAULT;

ALTER TABLE monthly_payroll
  ALTER COLUMN mp_payroll_run_date TYPE DATE
    USING mp_payroll_run_date::date,
  ALTER COLUMN mp_payroll_run_date DROP NOT NULL;

UPDATE monthly_payroll
   SET mp_payroll_run_date = NULL
 WHERE mp_ps_status = (
   SELECT ps_id
     FROM payroll_status
    WHERE ps_code = 'DRAFT'
 );

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM monthly_payroll
     GROUP BY mp_pr_id, mp_year, mp_month
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION
      'Duplicate monthly_payroll employee/month/year records exist; resolve them before creating the unique index';
  END IF;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_monthly_payroll_employee_year_month
  ON monthly_payroll (mp_pr_id, mp_year, mp_month);
