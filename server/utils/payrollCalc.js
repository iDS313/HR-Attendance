// Pure calculation (no DB). Amounts are FULL-MONTH amounts; LOP proration, ESI ceiling etc. come in the payroll run step.
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/**
 * @param {number} ctcAnnual
 * @param {Array} items  [{ head_id, head_code, head_name, head_type, calc_type, value, based_on }]
 */
function calculate(ctcAnnual, items) {
  const ctcMonthly = r2(ctcAnnual / 12);
  const lines = items.map((i) => ({ ...i, monthly: 0, annual: 0 }));
  const earnings = lines.filter((l) => l.head_type === "EARNING");
  const deductions = lines.filter((l) => l.head_type === "DEDUCTION");
  const amt = (base, l) => (l.calc_type === "PERCENTAGE" ? (base * Number(l.value)) / 100 : Number(l.value));

  // 1) earnings based on CTC (FIXED = monthly amount)
  earnings.filter((l) => l.based_on !== "GROSS").forEach((l) => (l.monthly = r2(amt(ctcMonthly, l))));
  // 2) earnings based on GROSS = % of the earnings calculated in step 1
  const baseTotal = earnings.reduce((s, l) => s + l.monthly, 0);
  earnings.filter((l) => l.based_on === "GROSS").forEach((l) => (l.monthly = r2(amt(baseTotal, l))));

  const gross = r2(earnings.reduce((s, l) => s + l.monthly, 0));
  const basic = earnings.find((l) => l.head_code === "BASIC");
  const basicMonthly = basic ? basic.monthly : 0;

  // 3) deductions (TAXABLE = gross for now; real taxable logic comes with TDS later)
  const bases = { BASIC: basicMonthly, GROSS: gross, TAXABLE: gross, MONTHLY: ctcMonthly };
  deductions.forEach((l) => (l.monthly = r2(amt(bases[l.based_on] ?? 0, l))));

  lines.forEach((l) => (l.annual = r2(l.monthly * 12)));
  const totalDeduction = r2(deductions.reduce((s, l) => s + l.monthly, 0));

  return {
    lines,
    summary: {
      ctc_annual: r2(ctcAnnual),
      ctc_monthly: ctcMonthly,
      gross_monthly: gross,
      total_deduction_monthly: totalDeduction,
      net_monthly: r2(gross - totalDeduction),
      earning_percent_of_ctc: ctcMonthly ? r2((gross / ctcMonthly) * 100) : 0,
      unallocated_monthly: r2(ctcMonthly - gross), // CTC not yet given to any earning head
    },
  };
}

module.exports = { calculate, r2 };