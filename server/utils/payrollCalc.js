
const r2 = (n) =>
  Math.round((Number(n) + Number.EPSILON) * 100) / 100;

// Optional balancing head
const REMAINDER_HEAD_CODE = "SPECIAL_ALLOWANCE";

const bad = (msg) =>
  Object.assign(new Error(msg), { status: 400 });

/**
 * items: [{
 *   head_id,
 *   head_code,
 *   head_name,
 *   head_type,
 *   calc_type,
 *   value,
 *   override_amount
 * }]
 *
 * based_on is no longer required.
 *
 * FIXED      = Monthly fixed amount
 * PERCENTAGE = Percentage of monthly CTC
 *
 * override_amount = HR manually entered monthly final amount
 */

function calculate(ctcAnnual, items) {
  const annual = Number(ctcAnnual);

  if (!Number.isFinite(annual) || annual <= 0) {
    throw bad("CTC (Annual) must be greater than 0");
  }

  if (!Array.isArray(items) || !items.length) {
    throw bad("At least one salary component is required");
  }

  const ctcMonthly = r2(annual / 12);
  const done = new Map();

  const earnings = items.filter(
    (i) => i.head_type === "EARNING"
  );

  const deductions = items.filter(
    (i) => i.head_type === "DEDUCTION"
  );

  const isRemainder = (item) =>
    REMAINDER_HEAD_CODE &&
    item.head_type === "EARNING" &&
    item.head_code === REMAINDER_HEAD_CODE;

  // Validate and calculate component amount
  const rule = (item) => {
    const value = Number(item.value);

    if (!Number.isFinite(value) || value < 0) {
      throw bad(`Invalid value for ${item.head_name}`);
    }

    if (item.calc_type === "FIXED") {
      return r2(value);
    }

    if (item.calc_type === "PERCENTAGE") {
      if (value > 100) {
        throw bad(
          `${item.head_name}: percentage cannot exceed 100`
        );
      }

      return r2((ctcMonthly * value) / 100);
    }

    throw bad(
      `${item.head_name}: unsupported calculation type "${item.calc_type}"`
    );
  };

  // Apply HR override and save final amount
  const finish = (item, calculated) => {
    const hasOverride =
      item.override_amount !== null &&
      item.override_amount !== undefined;

    const override = hasOverride
      ? Number(item.override_amount)
      : null;

    if (
      hasOverride &&
      (!Number.isFinite(override) || override < 0)
    ) {
      throw bad(
        `Invalid override amount for ${item.head_name}`
      );
    }

    const monthly = hasOverride
      ? r2(override)
      : r2(calculated);

    const line = {
      ...item,
      calculated: r2(calculated),
      monthly,
      annual: r2(monthly * 12),
      is_overridden: hasOverride && monthly !== r2(calculated),
    };

    done.set(item.head_id, line);

    return line;
  };

  // STEP 1: Calculate all normal earnings
  earnings
    .filter((item) => !isRemainder(item))
    .forEach((item) => {
      finish(item, rule(item));
    });

  // STEP 2: Calculate total earnings before remainder
  const earningsBeforeRemainder = r2(
    [...done.values()].reduce(
      (sum, item) => sum + item.monthly,
      0
    )
  );

  // STEP 3: Calculate remaining CTC
  earnings
    .filter(isRemainder)
    .forEach((item) => {
      const remaining = r2(
        ctcMonthly - earningsBeforeRemainder
      );

      finish(item, Math.max(0, remaining));
    });

  // STEP 4: Calculate gross earnings
  const gross = r2(
    [...done.values()]
      .filter((item) => item.head_type === "EARNING")
      .reduce((sum, item) => sum + item.monthly, 0)
  );

  // STEP 5: Calculate deductions
  deductions.forEach((item) => {
    finish(item, rule(item));
  });

  // STEP 6: Preserve original order
  const lines = items.map((item) => done.get(item.head_id));

  // STEP 7: Calculate deduction total
  const totalDeduction = r2(
    lines
      .filter((item) => item.head_type === "DEDUCTION")
      .reduce((sum, item) => sum + item.monthly, 0)
  );

  // STEP 8: Final summary
  return {
    lines,

    summary: {
      ctc_annual: r2(annual),
      ctc_monthly: ctcMonthly,

      gross_monthly: gross,

      total_deduction_monthly: totalDeduction,

      net_monthly: r2(gross - totalDeduction),

      earning_percent_of_ctc: ctcMonthly
        ? r2((gross / ctcMonthly) * 100)
        : 0,

      unallocated_monthly: r2(
        ctcMonthly - gross
      ),
    },
  };
}

module.exports = {
  calculate,
  r2,
};
