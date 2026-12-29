const {
  httpError,
  getUserId,
  getISTToday,
  isValidDateString,
  addDays,
} = require("../services/rosterService");
const {
  applyShiftRange,
  getEmployeeCalendar,
} = require("../services/rosterRangeService");

const MAX_CALENDAR_DAYS = 366;

const sendError = (res, label, error) => {
  console.error(`${label} Error:`, error);

  return res.status(error.status || 500).json({
    success: false,
    message: error.status ? error.message : "Something went wrong.",
    error: error.message,
  });
};

const lastDayOfMonth = (value) => {
  const [year, month] = value.split("-").map(Number);
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
};

// GET /api/shift-roster/employee/:pr_id/calendar?from=YYYY-MM-DD&to=YYYY-MM-DD
exports.getEmployeeCalendar = async (req, res) => {
  try {
    const { pr_id } = req.params;
    if (!pr_id) throw httpError(400, "pr_id is required.");

    const currentMonthStart = `${getISTToday().date.slice(0, 8)}01`;
    const from = req.query.from || currentMonthStart;
    const to = req.query.to || lastDayOfMonth(from);

    if (!isValidDateString(from) || !isValidDateString(to)) {
      throw httpError(400, "from and to must be YYYY-MM-DD.");
    }
    if (to < from) throw httpError(400, "to cannot be earlier than from.");

    const span = (new Date(to) - new Date(from)) / 86400000 + 1;
    if (span > MAX_CALENDAR_DAYS) {
      throw httpError(400, `A calendar request can cover at most ${MAX_CALENDAR_DAYS} days.`);
    }

    const records = await getEmployeeCalendar({ pr_id, from, to });

    return res.status(200).json({
      success: true,
      from,
      to,
      records,
      totalRecords: records.length,
    });
  } catch (error) {
    return sendError(res, "getEmployeeCalendar", error);
  }
};

// PUT /api/shift-roster/employee/:pr_id/range
// body: { shift_id, from_date, to_date? }   (to_date empty = open-ended)
exports.upsertEmployeeShiftRange = async (req, res) => {
  try {
    const { pr_id } = req.params;
    const body = req.body || {};

    const shift_id = body.shift_id ?? body.Esr_shift_id;
    const from = body.from_date ?? body.Esr_from_date;
    const to = body.to_date ?? body.Esr_to_date ?? null;

    if (!shift_id) throw httpError(400, "shift_id is required.");
    if (!from) throw httpError(400, "from_date is required.");

    const result = await applyShiftRange({
      pr_id,
      shift_id: Number(shift_id),
      from,
      to: to || null,
      userId: getUserId(req),
      assignmentType: String(body.assignment_type || "MANUAL").toUpperCase(),
    });

    return res.status(200).json({
      success: true,
      message: "Shift updated successfully.",
      data: result,
    });
  } catch (error) {
    return sendError(res, "upsertEmployeeShiftRange", error);
  }
};

// DELETE /api/shift-roster/employee/:pr_id/range?from_date=...&to_date=...
// to_date is required so a missing value can't clear every future day by accident
exports.clearEmployeeShiftRange = async (req, res) => {
  try {
    const { pr_id } = req.params;
    const { from_date, to_date } = req.query;

    if (!from_date) throw httpError(400, "from_date is required.");
    if (!to_date) throw httpError(400, "to_date is required to clear a shift range.");

    const result = await applyShiftRange({
      pr_id,
      shift_id: null,
      from: from_date,
      to: to_date,
      userId: getUserId(req),
    });

    return res.status(200).json({
      success: true,
      message: "Shift cleared for the selected range.",
      data: result,
    });
  } catch (error) {
    return sendError(res, "clearEmployeeShiftRange", error);
  }
};