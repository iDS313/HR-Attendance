
const db = require("../models");
const { Op, fn, col, cast, where: seqWhere } = require("sequelize");

const { successResponse, handleDbError } = require("../utils/response");

const { DailyAttendance, Organizations, Personal } = db;

// ============================================================
// DATE HELPERS
// ============================================================

const formatDateOnly = (date) => {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");

  return `${year}-${month}-${day}`;
};

const getIstDateTime = (now = new Date()) => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const values = Object.fromEntries(
    parts
      .filter((part) => part.type !== "literal")
      .map(({ type, value }) => [type, value]),
  );

  return {
    date: `${values.year}-${values.month}-${values.day}`,
    minutes: Number(values.hour) * 60 + Number(values.minute),
  };
};

const parseDate = (value) => {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return null;
  }

  const date = new Date(`${value}T00:00:00.000Z`);

  if (
    Number.isNaN(date.getTime()) ||
    date.toISOString().substring(0, 10) !== value
  ) {
    return null;
  }

  return date;
};

const getDateRange = (period, selectedDate, today) => {
  const anchor = selectedDate || today;
  const date = parseDate(anchor);

  if (!date) {
    throw new Error("Invalid date. Use YYYY-MM-DD format.");
  }

  if (period === "day") {
    return {
      from: anchor,
      to: anchor,
    };
  }

  if (period === "week") {
    const day = date.getUTCDay();
    const difference = day === 0 ? -6 : 1 - day;

    const start = new Date(date);
    start.setUTCDate(date.getUTCDate() + difference);

    const end = new Date(start);
    end.setUTCDate(start.getUTCDate() + 6);

    return {
      from: formatDateOnly(start),
      to: formatDateOnly(end),
    };
  }

  if (period === "month") {
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth();

    return {
      from: formatDateOnly(new Date(Date.UTC(year, month, 1))),
      to: formatDateOnly(new Date(Date.UTC(year, month + 1, 0))),
    };
  }

  if (period === "all") {
    return {
      from: null,
      to: null,
    };
  }

  throw new Error("Invalid period. Use day, week, month, or all.");
};

// ============================================================
// MISSING PUNCH CONDITIONS
// ============================================================

const getMissingPunchConditions = () => {
  // The database columns may be timestamps even though the Sequelize model
  // declares them as strings. Cast first so COALESCE never compares a
  // timestamp with an empty string.
  const normalizedPunchIn = fn(
    "TRIM",
    fn("COALESCE", cast(col("punch_in"), "TEXT"), ""),
  );
  const normalizedPunchOut = fn(
    "TRIM",
    fn("COALESCE", cast(col("punch_out"), "TEXT"), ""),
  );
  const missingPunchIn = seqWhere(
    normalizedPunchIn,
    "",
  );

  const missingPunchOut = seqWhere(
    normalizedPunchOut,
    "",
  );

  return {
    missingPunchIn,
    missingPunchOut,
  };
};

// ============================================================
// GET MISSING PUNCH REPORT
// GET /api/missing-punch
// ============================================================

const getMissingPunchReport = async (req, res) => {
  try {
    const {
      period = "month",
      date,
      missingType = "all",
      page = 1,
      pageSize = 10,
    } = req.query;

    // --------------------------------------------------------
    // VALIDATE PERIOD
    // --------------------------------------------------------

    const selectedPeriod = String(period).toLowerCase();
    const { date: today, minutes: currentMinutes } = getIstDateTime();

    if (!["day", "week", "month", "all"].includes(selectedPeriod)) {
      return res.status(400).json({
        success: false,
        message: "Period must be day, week, month, or all.",
      });
    }

    // --------------------------------------------------------
    // DATE RANGE
    // --------------------------------------------------------

    let dateRange;

    try {
      dateRange = getDateRange(selectedPeriod, date, today);
    } catch (error) {
      return res.status(400).json({
        success: false,
        message: error.message,
      });
    }

    // Never include future attendance dates, even when the requested period
    // or explicit date extends into the future.
    const effectiveToDate =
      !dateRange.to || dateRange.to > today ? today : dateRange.to;
    const dateCondition = {
      attendance_date: { [Op.lte]: today },
    };

    if (dateRange.from && dateRange.to) {
      dateCondition.attendance_date[Op.between] = [
        dateRange.from,
        effectiveToDate,
      ];
    }

    // --------------------------------------------------------
    // MISSING PUNCH TYPE
    // --------------------------------------------------------

    const selectedMissingType = String(missingType)
      .toLowerCase()
      .replace(/\s+/g, "_");

    const punchConditions = getMissingPunchConditions();

    const eligibleDates = (thresholdMinutes) => ({
      [Op.or]: [
        { attendance_date: { [Op.lt]: today } },
        ...(currentMinutes >= thresholdMinutes
          ? [{ attendance_date: today }]
          : []),
      ],
    });

    const missingPunchInEligible = {
      [Op.and]: [
        punchConditions.missingPunchIn,
        eligibleDates(11 * 60),
      ],
    };
    const missingPunchOutEligible = {
      [Op.and]: [
        punchConditions.missingPunchOut,
        eligibleDates(21 * 60),
      ],
    };

    const missingTypeConditions = {
      all: {
        [Op.or]: [missingPunchInEligible, missingPunchOutEligible],
      },
      punch_in: missingPunchInEligible,
      punch_out: missingPunchOutEligible,
      both: {
        [Op.and]: [missingPunchInEligible, missingPunchOutEligible],
      },
    };

    const selectedCondition =
      missingTypeConditions[selectedMissingType];

    if (!selectedCondition) {
      return res.status(400).json({
        success: false,
        message:
          "Invalid missingType. Use all, punch_in, punch_out, or both.",
      });
    }

    // --------------------------------------------------------
    // PAGINATION
    // --------------------------------------------------------

    const isAllRecords = String(pageSize).toLowerCase() === "all";

    const currentPage = Math.max(1, parseInt(page, 10) || 1);

    const limit = isAllRecords
      ? null
      : Math.min(100, Math.max(1, parseInt(pageSize, 10) || 10));

    const offset = isAllRecords ? 0 : (currentPage - 1) * limit;

    // --------------------------------------------------------
    // COMMON ATTRIBUTES
    // --------------------------------------------------------

    const attributes = [
      "id",
      "attendance_date",
      "emp_id",
      "punch_in",
      "punch_out",
      "total_hours",
      "expected_hours",
      "status_id",
      "is_late_arrived",
      "is_early_gone",
      "late_arrival",
      "early_go",
      "is_regularized",
      "regularization_id",
      "regularized_at",
      "regularized_by",
    ];

    // --------------------------------------------------------
    // FETCH REPORT DATA
    // --------------------------------------------------------

    const reportWhere = {
      ...dateCondition,
      [Op.and]: [selectedCondition],
    };

    const reportOptions = {
      where: reportWhere,
      attributes,
      order: [
        ["attendance_date", "DESC"],
        ["id", "DESC"],
      ],
      raw: true,
    };

    if (!isAllRecords) {
      reportOptions.limit = limit;
      reportOptions.offset = offset;
    }

    const { rows, count } = await DailyAttendance.findAndCountAll(
      reportOptions,
    );

    // Resolve employee names in one query for the current page (or all rows).
    const employeeIds = [
      ...new Set(rows.map((record) => record.emp_id).filter(Boolean)),
    ];
    const employees = employeeIds.length
      ? await Organizations.findAll({
          where: { or_emp_id: { [Op.in]: employeeIds } },
          attributes: ["or_emp_id"],
          include: [
            {
              model: Personal,
              as: "personal",
              attributes: ["pr_first_name", "pr_last_name"],
              required: false,
            },
          ],
        })
      : [];
    const employeeNames = new Map(
      employees.map((employee) => {
        const personal = employee.personal;
        const name = personal
          ? [personal.pr_first_name, personal.pr_last_name]
              .filter(Boolean)
              .join(" ")
              .trim()
          : "";
        return [employee.or_emp_id, name || null];
      }),
    );

    // --------------------------------------------------------
    // FETCH SUMMARY
    // Summary is based on the selected date range, not the
    // selected missingType filter.
    // --------------------------------------------------------

    const summaryRows = await DailyAttendance.findAll({
      where: {
        ...dateCondition,
        [Op.and]: [missingTypeConditions.all],
      },
      attributes: ["attendance_date", "punch_in", "punch_out"],
      raw: true,
    });

    let missingPunchInCount = 0;
    let missingPunchOutCount = 0;
    let bothMissingCount = 0;

    summaryRows.forEach((record) => {
      const punchInMissing =
        !record.punch_in || String(record.punch_in).trim() === "";

      const punchOutMissing =
        !record.punch_out || String(record.punch_out).trim() === "";

      const attendanceDate = String(record.attendance_date).slice(0, 10);
      const punchInEligible =
        attendanceDate < today || currentMinutes >= 11 * 60;
      const punchOutEligible =
        attendanceDate < today || currentMinutes >= 21 * 60;

      if (punchInMissing && punchInEligible) {
        missingPunchInCount++;
      }

      if (punchOutMissing && punchOutEligible) {
        missingPunchOutCount++;
      }

      if (
        punchInMissing &&
        punchInEligible &&
        punchOutMissing &&
        punchOutEligible
      ) {
        bothMissingCount++;
      }
    });

    // --------------------------------------------------------
    // RESPONSE
    // --------------------------------------------------------

    const totalPages = isAllRecords
      ? 1
      : Math.ceil(count / limit);

    return successResponse(
      res,
      200,
      "Missing punch report fetched successfully",
      {
        filters: {
          period: selectedPeriod,
          date: date || null,
          from_date: dateRange.from,
          to_date: effectiveToDate,
          missing_type: selectedMissingType,
        },

        summary: {
          total_missing_records: summaryRows.length,
          missing_punch_in: missingPunchInCount,
          missing_punch_out: missingPunchOutCount,
          both_missing: bothMissingCount,
        },

        pagination: {
          currentPage: isAllRecords ? 1 : currentPage,
          pageSize: isAllRecords ? "All" : limit,
          totalRecords: count,
          totalPages,
          hasPrevious: !isAllRecords && currentPage > 1,
          hasNext: !isAllRecords && currentPage < totalPages,
        },

        data: rows.map((record) => {
          const punchInMissing =
            !record.punch_in ||
            String(record.punch_in).trim() === "";

          const punchOutMissing =
            !record.punch_out ||
            String(record.punch_out).trim() === "";

          const attendanceDate = String(record.attendance_date).slice(0, 10);
          const punchInEligible =
            attendanceDate < today || currentMinutes >= 11 * 60;
          const punchOutEligible =
            attendanceDate < today || currentMinutes >= 21 * 60;
          const missingPunchIn = punchInMissing && punchInEligible;
          const missingPunchOut = punchOutMissing && punchOutEligible;

          let missingPunch = "Complete";

          if (missingPunchIn && missingPunchOut) {
            missingPunch = "Both Missing";
          } else if (missingPunchIn) {
            missingPunch = "Missing Punch In";
          } else if (missingPunchOut) {
            missingPunch = "Missing Punch Out";
          }

          return {
            ...record,
            employee_name: employeeNames.get(record.emp_id) || null,
            missing_punch: missingPunch,
          };
        }),
      },
    );
  } catch (error) {
    console.error("Missing punch report error:", error);

    return handleDbError(
      res,
      error,
      "Failed to fetch missing punch report",
    );
  }
};

module.exports = {
  getMissingPunchReport,
};
