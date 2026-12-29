const db = require("../models");
const { Op, QueryTypes } = require("sequelize");
const {
  sequelize,
  EmployeeShiftRoster,
  EmployeeShiftRosterWeek,
  EmployeeShiftRosterDays,
  ShiftMaster,
  Personal,
} = db;

const {
  OPEN_ENDED_DAYS,
  httpError,
  getUserId,
  normalizeDate,
  toDateString,
  isValidDateString,
  addDays,
  getMonday,
  getDayName,
  getMonthWeekInfo,
  getISTToday,
  getPagination,
  buildPaginationResponse,
  assertDateEditable,
  deleteWeekIfEmpty,
  removeRosterDays,
  generateRosterSchedule,
  findOverlappingRosters,
  findRosterOnDate,
  FAR_FUTURE,
} = require("../services/rosterService");

// =====================================================
// DETAIL HELPERS
// =====================================================

const getEmployeeDetails = async (records) => {
  const isArray = Array.isArray(records);
  const rows = isArray ? records : records ? [records] : [];

  if (!rows.length) return isArray ? [] : null;

  const plainRows = rows.map((item) => (item?.toJSON ? item.toJSON() : item));

  const employeeIds = [
    ...new Set(
      plainRows
        .map((item) => item.Esr_pr_id)
        .filter((id) => id !== null && id !== undefined)
    ),
  ];

  const shiftIds = [
    ...new Set(
      plainRows
        .map((item) => item.Esr_shift_id)
        .filter((id) => id !== null && id !== undefined)
    ),
  ];

  const employees = employeeIds.length
    ? await Personal.findAll({
        where: { pr_id: { [Op.in]: employeeIds } },
        attributes: ["pr_id", "pr_first_name", "pr_last_name", "pr_email"],
        raw: true,
      })
    : [];

  const shifts = shiftIds.length
    ? await ShiftMaster.findAll({
        where: { Sm_shift_id: { [Op.in]: shiftIds } },
        attributes: [
          "Sm_shift_id",
          "Sm_shift_code",
          "Sm_shift_name",
          "Sm_start_time",
          "Sm_end_time",
          "Sm_grace_in_minutes",
          "Sm_grace_out_minutes",
          "Sm_half_day_after_minutes",
          "Sm_early_go_minutes",
          "Sm_is_overnight",
          "Sm_IsActive",
        ],
        raw: true,
      })
    : [];

  const employeeMap = new Map(
    employees.map((employee) => [Number(employee.pr_id), employee])
  );
  const shiftMap = new Map(
    shifts.map((shift) => [Number(shift.Sm_shift_id), shift])
  );

  const result = plainRows.map((plain) => ({
    ...plain,
    EmployeeDetails: employeeMap.get(Number(plain.Esr_pr_id)) || null,
    ShiftDetails:
      plain.Esr_shift_id !== null && plain.Esr_shift_id !== undefined
        ? shiftMap.get(Number(plain.Esr_shift_id)) || null
        : null,
  }));

  return isArray ? result : result[0];
};

const getShiftBreaks = async (shiftId, transaction = null) => {
  const options = {
    replacements: { shiftId },
    type: QueryTypes.SELECT,
  };

  if (transaction) options.transaction = transaction;

  return sequelize.query(
    `
      SELECT
        smb_shift_break_id,
        smb_shift_id,
        smb_break_name,
        smb_start_time,
        smb_end_time,
        smb_is_paid,
        smb_createdat,
        smb_createdby,
        smb_updatedat,
        smb_updatedby,
        smb_isactive
      FROM shift_master_breaks
      WHERE smb_shift_id = :shiftId
        AND smb_isactive = true
      ORDER BY smb_start_time ASC
    `,
    options
  );
};

// =====================================================
// ASSIGN SHIFT
// =====================================================

exports.assignShift = async (req, res) => {
  const transaction = await sequelize.transaction();

  try {
    const userId = getUserId(req);
    if (!userId) {
      throw httpError(401, "Logged-in user ID not found. Please check authentication middleware.");
    }

    const body = req.body || {};
    const pr_id = body.pr_id ?? body.employee_id ?? body.employeeId ?? body.Esr_pr_id;
    const shift_id = body.shift_id ?? body.shiftId ?? body.Esr_shift_id;
    const from_date = body.from_date ?? body.fromDate ?? body.Esr_from_date;
    const to_date = body.to_date ?? body.toDate ?? body.Esr_to_date ?? null;
    const assignment_type = String(
      body.assignment_type ?? body.assignmentType ?? body.Esr_assignment_type ?? "MANUAL"
    ).toUpperCase();

    if (!pr_id || !shift_id || !from_date) {
      throw httpError(
        400,
        "pr_id (or employee_id/Esr_pr_id), shift_id (or Esr_shift_id) and from_date (or Esr_from_date, YYYY-MM-DD) are required."
      );
    }
    if (!isValidDateString(from_date)) throw httpError(400, "Invalid from_date. Use YYYY-MM-DD.");
    if (to_date && !isValidDateString(to_date)) throw httpError(400, "Invalid to_date. Use YYYY-MM-DD.");
    if (to_date && to_date < from_date) throw httpError(400, "to_date cannot be before from_date.");
    if (!["MASTER", "MANUAL"].includes(assignment_type)) {
      throw httpError(400, "assignment_type must be MASTER or MANUAL.");
    }

    const employee = await Personal.findOne({ where: { pr_id }, transaction });
    if (!employee) throw httpError(404, "Employee not found.");

    const shift = await ShiftMaster.findOne({
      where: { Sm_shift_id: shift_id, Sm_IsActive: true },
      transaction,
    });
    if (!shift) throw httpError(404, "Active shift not found.");

    assertDateEditable(from_date, shift.Sm_start_time);

    if (to_date && to_date < getISTToday().date) {
      throw httpError(400, "Cannot assign a shift that ends in the past.");
    }

    // Prevents two active rosters covering the same date
    const overlapping = await findOverlappingRosters({
      pr_id,
      from: from_date,
      to: to_date,
      transaction,
    });
    if (overlapping.length) {
      throw httpError(
        409,
        `Employee already has an active shift overlapping ${from_date} to ${to_date || "open-ended"} ` +
          `(roster ${overlapping.map((r) => r.Esr_roster_id).join(", ")}). Use change shift instead.`
      );
    }

    const effectiveTo = to_date || addDays(from_date, OPEN_ENDED_DAYS);

    const roster = await EmployeeShiftRoster.create(
      {
        Esr_pr_id: pr_id,
        Esr_shift_id: shift_id,
        Esr_from_date: from_date,
        Esr_to_date: to_date,
        Esr_assignment_type: assignment_type,
        Esr_CreatedBy: userId,
        Esr_IsActive: true,
      },
      { transaction }
    );

    const { createdWeeks, createdDays } = await generateRosterSchedule({
      rosterId: roster.Esr_roster_id,
      employeeId: pr_id,
      shiftId: shift_id,
      fromDate: from_date,
      generationEndDate: effectiveTo,
      userId,
      transaction,
    });

    await transaction.commit();

    return res.status(201).json({
      success: true,
      message: "Shift assigned successfully.",
      data: {
        roster_id: roster.Esr_roster_id,
        pr_id,
        shift_id,
        from_date,
        to_date,
        generated_until: effectiveTo,
        total_weeks: createdWeeks.length,
        total_days: createdDays.length,
      },
    });
  } catch (error) {
    if (!transaction.finished) await transaction.rollback();

    console.error("assignShift Error:", error);

    return res.status(error.status || 500).json({
      success: false,
      message: "Failed to assign shift.",
      error: error.message,
    });
  }
};

// =====================================================
// ROSTER LIST
// =====================================================

exports.getRosterList = async (req, res) => {
  try {
    const pagination = getPagination(req);
    const { pr_id, shift_id, assignment_type, is_active, from_date, to_date } = req.query;

    const where = {};

    if (pr_id) where.Esr_pr_id = pr_id;
    if (shift_id) where.Esr_shift_id = shift_id;
    if (assignment_type) where.Esr_assignment_type = assignment_type;

    if (is_active !== undefined && is_active !== "") {
      where.Esr_IsActive = is_active === "true" || is_active === "1";
    }

    if (from_date) {
      if (!isValidDateString(from_date)) throw httpError(400, "Invalid from_date. Use YYYY-MM-DD.");
      where.Esr_from_date = { [Op.gte]: from_date };
    }

    if (to_date) {
      if (!isValidDateString(to_date)) throw httpError(400, "Invalid to_date. Use YYYY-MM-DD.");
      where.Esr_to_date = { [Op.lte]: to_date };
    }

    const options = {
      where,
      order: [["Esr_roster_id", "DESC"]],
    };

    if (pagination.isPaginated) {
      options.limit = pagination.limit;
      options.offset = pagination.offset;
    }

    const result = await EmployeeShiftRoster.findAndCountAll(options);
    const records = await getEmployeeDetails(result.rows);

    return res.status(200).json({
      success: true,
      ...buildPaginationResponse(records, result.count, pagination),
    });
  } catch (error) {
    console.error("getRosterList Error:", error);

    return res.status(error.status || 500).json({
      success: false,
      message: "Failed to fetch roster.",
      error: error.message,
    });
  }
};

// =====================================================
// DAY-WISE ROSTER RECORDS
// =====================================================

exports.getRosterDays = async (req, res) => {
  try {
    const { pr_id, roster_id, shift_id, from_date, to_date, day_type, is_active } = req.query;
    const pagination = getPagination(req);
    const where = {};

    if (pr_id) where.esrd_pr_id = pr_id;
    if (roster_id) where.esrd_roster_id = roster_id;
    if (shift_id) where.esrd_shift_id = shift_id;

    if (from_date && !isValidDateString(from_date)) {
      throw httpError(400, "Invalid from_date. Use YYYY-MM-DD.");
    }
    if (to_date && !isValidDateString(to_date)) {
      throw httpError(400, "Invalid to_date. Use YYYY-MM-DD.");
    }
    if (from_date && to_date && from_date > to_date) {
      throw httpError(400, "from_date cannot be later than to_date.");
    }

    if (from_date || to_date) {
      where.esrd_date = {};
      if (from_date) where.esrd_date[Op.gte] = from_date;
      if (to_date) where.esrd_date[Op.lte] = to_date;
    }

    if (day_type) {
      const normalizedDayType = String(day_type).toUpperCase();
      if (!["WORKING", "WEEK_OFF", "HOLIDAY"].includes(normalizedDayType)) {
        throw httpError(400, "day_type must be WORKING, WEEK_OFF, or HOLIDAY.");
      }
      where.esrd_day_type = normalizedDayType;
    }

    if (is_active !== undefined && is_active !== "") {
      const value = String(is_active).toLowerCase();
      if (!["true", "false", "1", "0"].includes(value)) {
        throw httpError(400, "is_active must be true, false, 1, or 0.");
      }
      where.esrd_isact = ["true", "1"].includes(value);
    }

    const options = {
      where,
      order: [["esrd_date", "ASC"], ["esrd_id", "ASC"]],
    };

    if (pagination.isPaginated) {
      options.limit = pagination.limit;
      options.offset = pagination.offset;
    }

    const result = await EmployeeShiftRosterDays.findAndCountAll(options);

    const shiftIds = [
      ...new Set(
        result.rows
          .map((row) => row.esrd_shift_id)
          .filter((id) => id !== null && id !== undefined)
          .map(Number)
      ),
    ];

    const shifts = shiftIds.length
      ? await ShiftMaster.findAll({
          where: { Sm_shift_id: { [Op.in]: shiftIds } },
          attributes: ["Sm_shift_id", "Sm_shift_code", "Sm_shift_name"],
        })
      : [];

    const shiftById = new Map(
      shifts.map((shift) => [Number(shift.Sm_shift_id), shift.toJSON()])
    );

    const records = result.rows.map((row) => {
      const record = row.toJSON();
      const shift = shiftById.get(Number(record.esrd_shift_id));

      return {
        ...record,
        Sm_shift_code: shift?.Sm_shift_code ?? null,
        Sm_shift_name: shift?.Sm_shift_name ?? null,
        ...getMonthWeekInfo(record.esrd_date),
      };
    });

    return res.status(200).json({
      success: true,
      ...buildPaginationResponse(records, result.count, pagination),
    });
  } catch (error) {
    console.error("getRosterDays Error:", error);

    return res.status(error.status || 500).json({
      success: false,
      message: "Failed to fetch day-wise shift roster records.",
      error: error.message,
    });
  }
};

// =====================================================
// UPDATE ONE ROSTER DAY
// =====================================================

exports.updateRosterDay = async (req, res) => {
  let transaction;

  try {
    const dayId = Number(req.params.day_id);
    if (!Number.isInteger(dayId) || dayId < 1) {
      throw httpError(400, "day_id must be a positive integer.");
    }

    const body = req.body || {};
    const has = (field) => Object.prototype.hasOwnProperty.call(body, field);

    const allowedFields = ["esrd_shift_id", "esrd_date", "esrd_day_type", "esrd_isact"];
    if (!allowedFields.some(has)) {
      throw httpError(
        400,
        "Provide at least one of esrd_shift_id, esrd_date, esrd_day_type, or esrd_isact."
      );
    }

    transaction = await sequelize.transaction();

    const day = await EmployeeShiftRosterDays.findByPk(dayId, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!day) throw httpError(404, "Roster day record not found.");

    const roster = await EmployeeShiftRoster.findByPk(day.esrd_roster_id, { transaction });
    if (!roster || !roster.Esr_IsActive) {
      throw httpError(409, "The roster for this day is missing or closed.");
    }

    const currentDate = toDateString(day.esrd_date);
    const rosterFrom = toDateString(roster.Esr_from_date);
    const rosterTo = toDateString(roster.Esr_to_date);

    // Work out the target date and shift, then check both against the lock rules
    let targetDate = currentDate;
    if (has("esrd_date")) {
      if (!isValidDateString(body.esrd_date)) {
        throw httpError(400, "Invalid esrd_date. Use YYYY-MM-DD.");
      }
      targetDate = body.esrd_date;
    }

    let targetShiftId = day.esrd_shift_id;
    if (has("esrd_shift_id")) {
      if (body.esrd_shift_id === null || body.esrd_shift_id === "") {
        targetShiftId = null;
      } else {
        const id = Number(body.esrd_shift_id);
        if (!Number.isInteger(id) || id < 1) {
          throw httpError(400, "esrd_shift_id must be a positive integer or null.");
        }
        const shift = await ShiftMaster.findOne({
          where: { Sm_shift_id: id, Sm_IsActive: true },
          transaction,
        });
        if (!shift) throw httpError(404, "Active shift not found.");
        targetShiftId = id;
      }
    }

    const currentShift = day.esrd_shift_id
      ? await ShiftMaster.findByPk(day.esrd_shift_id, { transaction })
      : null;
    const targetShift = targetShiftId
      ? await ShiftMaster.findByPk(targetShiftId, { transaction })
      : null;

    assertDateEditable(currentDate, currentShift?.Sm_start_time ?? "00:00:00");
    assertDateEditable(targetDate, targetShift?.Sm_start_time ?? "00:00:00");

    const updates = {};

    if (has("esrd_shift_id")) {
      updates.esrd_shift_id = targetShiftId;
    }

    if (has("esrd_day_type")) {
      const dayType = String(body.esrd_day_type).toUpperCase();
      if (!["WORKING", "WEEK_OFF", "HOLIDAY"].includes(dayType)) {
        throw httpError(400, "esrd_day_type must be WORKING, WEEK_OFF, or HOLIDAY.");
      }
      updates.esrd_day_type = dayType;
    }

    if (has("esrd_isact")) {
      const value = String(body.esrd_isact).toLowerCase();
      if (!["true", "false", "1", "0"].includes(value)) {
        throw httpError(400, "esrd_isact must be true, false, 1, or 0.");
      }
      updates.esrd_isact = ["true", "1"].includes(value);
    }

    const oldWeekId = day.esrd_week_id;

    if (has("esrd_date") && targetDate !== currentDate) {
      if (targetDate < rosterFrom || (rosterTo && targetDate > rosterTo)) {
        throw httpError(400, "esrd_date must be within the roster date range.");
      }

      const duplicate = await EmployeeShiftRosterDays.findOne({
        where: {
          esrd_roster_id: day.esrd_roster_id,
          esrd_date: targetDate,
          esrd_id: { [Op.ne]: day.esrd_id },
        },
        transaction,
      });
      if (duplicate) {
        throw httpError(409, "This roster already has a day record for the new date.");
      }

      const week = await EmployeeShiftRosterWeek.findOne({
        where: {
          esrw_roster_id: day.esrd_roster_id,
          esrw_week_start_date: getMonday(targetDate),
        },
        transaction,
      });
      if (!week) {
        throw httpError(409, "No stored roster week exists for the new esrd_date.");
      }

      updates.esrd_date = targetDate;
      updates.esrd_day_name = getDayName(targetDate);
      updates.esrd_week_id = week.esrw_id;
    }

    updates.esrd_updatedat = new Date();
    updates.esrd_updatedby = getUserId(req);

    await day.update(updates, { transaction });

    if (updates.esrd_week_id && updates.esrd_week_id !== oldWeekId) {
      await deleteWeekIfEmpty(oldWeekId, transaction);
    }

    await transaction.commit();

    return res.status(200).json({
      success: true,
      message: "Roster day record updated successfully.",
      data: day.toJSON(),
    });
  } catch (error) {
    if (transaction && !transaction.finished) await transaction.rollback();

    console.error("updateRosterDay Error:", error);

    return res.status(error.status || 500).json({
      success: false,
      message: "Failed to update roster day record.",
      error: error.message,
    });
  }
};

// =====================================================
// DELETE ONE ROSTER DAY
// =====================================================

exports.deleteRosterDay = async (req, res) => {
  let transaction;

  try {
    const dayId = Number(req.params.day_id);
    if (!Number.isInteger(dayId) || dayId < 1) {
      throw httpError(400, "day_id must be a positive integer.");
    }

    transaction = await sequelize.transaction();

    const day = await EmployeeShiftRosterDays.findByPk(dayId, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!day) throw httpError(404, "Roster day record not found.");

    const shift = day.esrd_shift_id
      ? await ShiftMaster.findByPk(day.esrd_shift_id, { transaction })
      : null;
    assertDateEditable(toDateString(day.esrd_date), shift?.Sm_start_time ?? "00:00:00");

    const deletedRecord = day.toJSON();
    const weekId = day.esrd_week_id;

    await day.destroy({ transaction });
    await deleteWeekIfEmpty(weekId, transaction);
    await transaction.commit();

    return res.status(200).json({
      success: true,
      message: "Roster day record deleted successfully.",
      data: deletedRecord,
    });
  } catch (error) {
    if (transaction && !transaction.finished) await transaction.rollback();

    console.error("deleteRosterDay Error:", error);

    return res.status(error.status || 500).json({
      success: false,
      message: "Failed to delete roster day record.",
      error: error.message,
    });
  }
};

// =====================================================
// EMPLOYEE SHIFT HISTORY
// =====================================================

exports.getEmployeeShiftHistory = async (req, res) => {
  try {
    const { pr_id } = req.params;
    if (!pr_id) throw httpError(400, "pr_id is required.");

    const pagination = getPagination(req);

    const options = {
      where: { Esr_pr_id: pr_id },
      order: [["Esr_roster_id", "DESC"]],
    };

    if (pagination.isPaginated) {
      options.limit = pagination.limit;
      options.offset = pagination.offset;
    }

    const result = await EmployeeShiftRoster.findAndCountAll(options);
    const records = await getEmployeeDetails(result.rows);

    return res.status(200).json({
      success: true,
      ...buildPaginationResponse(records, result.count, pagination),
    });
  } catch (error) {
    console.error("getEmployeeShiftHistory Error:", error);

    return res.status(error.status || 500).json({
      success: false,
      message: "Failed to fetch employee shift history.",
      error: error.message,
    });
  }
};

// =====================================================
// CURRENT AND DATE-SPECIFIC SHIFT
// =====================================================

exports.getCurrentEmployeeShift = async (req, res) => {
  try {
    const { pr_id } = req.params;
    if (!pr_id) throw httpError(400, "pr_id is required.");

    const roster = await findRosterOnDate(pr_id, getISTToday().date);

    if (!roster) {
      return res.status(404).json({
        success: false,
        message: "No current shift found for employee.",
      });
    }

    const result = await getEmployeeDetails(roster);
    const breaks = await getShiftBreaks(roster.Esr_shift_id);

    return res.status(200).json({
      success: true,
      data: { ...result, Breaks: breaks },
    });
  } catch (error) {
    console.error("getCurrentEmployeeShift Error:", error);

    return res.status(error.status || 500).json({
      success: false,
      message: "Failed to fetch current employee shift.",
      error: error.message,
    });
  }
};

exports.getEmployeeShiftByDate = async (req, res) => {
  try {
    const { pr_id, date } = req.params;

    if (!pr_id || !date) throw httpError(400, "pr_id and date are required.");
    if (!isValidDateString(date)) throw httpError(400, "Invalid date. Use YYYY-MM-DD.");

    const roster = await findRosterOnDate(pr_id, date);

    if (!roster) {
      return res.status(404).json({
        success: false,
        message: "No shift assigned to employee for selected date.",
      });
    }

    const result = await getEmployeeDetails(roster);
    const breaks = await getShiftBreaks(roster.Esr_shift_id);

    return res.status(200).json({
      success: true,
      data: { ...result, Breaks: breaks },
    });
  } catch (error) {
    console.error("getEmployeeShiftByDate Error:", error);

    return res.status(error.status || 500).json({
      success: false,
      message: "Failed to fetch employee shift for date.",
      error: error.message,
    });
  }
};

// =====================================================
// CHANGE EMPLOYEE SHIFT (from a future date onward)
// =====================================================

exports.changeEmployeeShift = async (req, res) => {
  let transaction;

  try {
    const userId = getUserId(req);
    const { roster_id } = req.params;
    const {
      Esr_shift_id,
      Esr_from_date,
      Esr_to_date = null,
      Esr_assignment_type = "MANUAL",
    } = req.body;

    if (!Esr_shift_id || !Esr_from_date) {
      throw httpError(400, "Esr_shift_id and Esr_from_date are required.");
    }
    if (!isValidDateString(Esr_from_date)) {
      throw httpError(400, "Invalid Esr_from_date. Use YYYY-MM-DD.");
    }
    if (Esr_to_date && !isValidDateString(Esr_to_date)) {
      throw httpError(400, "Invalid Esr_to_date. Use YYYY-MM-DD.");
    }
    if (Esr_to_date && Esr_to_date < Esr_from_date) {
      throw httpError(400, "Esr_to_date cannot be earlier than Esr_from_date.");
    }
    if (!["MASTER", "MANUAL"].includes(Esr_assignment_type)) {
      throw httpError(400, "Esr_assignment_type must be MASTER or MANUAL.");
    }

    transaction = await sequelize.transaction();

    const oldRoster = await EmployeeShiftRoster.findByPk(roster_id, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!oldRoster) throw httpError(404, "Roster record not found.");
    if (!oldRoster.Esr_IsActive) throw httpError(400, "Roster is closed and cannot be changed.");

    const today = getISTToday().date;
    const oldFrom = toDateString(oldRoster.Esr_from_date);
    const oldTo = toDateString(oldRoster.Esr_to_date);

    if (oldTo && oldTo < today) {
      throw httpError(400, "This roster has already ended and cannot be changed.");
    }
    if (Esr_from_date <= oldFrom) {
      throw httpError(400, "New shift effective date must be after the existing roster start date.");
    }
    if (oldTo && Esr_from_date > oldTo) {
      throw httpError(400, "The roster ends before this date. Use assign shift instead.");
    }

    const oldShift = await ShiftMaster.findByPk(oldRoster.Esr_shift_id, { transaction });
    const newShift = await ShiftMaster.findOne({
      where: { Sm_shift_id: Esr_shift_id, Sm_IsActive: true },
      transaction,
    });
    if (!newShift) throw httpError(404, "New active shift not found.");

    // If the change takes effect today, the running shift must not have started yet
    assertDateEditable(Esr_from_date, oldShift?.Sm_start_time ?? "00:00:00");

    const overlapping = await findOverlappingRosters({
      pr_id: oldRoster.Esr_pr_id,
      from: Esr_from_date,
      to: Esr_to_date,
      excludeRosterId: oldRoster.Esr_roster_id,
      transaction,
    });
    if (overlapping.length) {
      throw httpError(409, "Employee already has another active shift roster for the selected date range.");
    }

    // Remove the old shift's day rows from the effective date onward
    await removeRosterDays({
      rosterId: oldRoster.Esr_roster_id,
      from: Esr_from_date,
      to: FAR_FUTURE,
      transaction,
    });

    // Cap the old roster. It stays active so past dates still resolve.
    await oldRoster.update(
      { Esr_to_date: addDays(Esr_from_date, -1), Esr_UpdatedBy: userId },
      { transaction }
    );

    const newRoster = await EmployeeShiftRoster.create(
      {
        Esr_pr_id: oldRoster.Esr_pr_id,
        Esr_shift_id,
        Esr_from_date,
        Esr_to_date: Esr_to_date || null,
        Esr_assignment_type,
        Esr_CreatedBy: userId,
        Esr_IsActive: true,
      },
      { transaction }
    );

    const generationEnd = Esr_to_date || addDays(Esr_from_date, OPEN_ENDED_DAYS);

    const { createdWeeks, createdDays } = await generateRosterSchedule({
      rosterId: newRoster.Esr_roster_id,
      employeeId: oldRoster.Esr_pr_id,
      shiftId: Esr_shift_id,
      fromDate: Esr_from_date,
      generationEndDate: generationEnd,
      userId,
      transaction,
    });

    const breaks = await getShiftBreaks(Esr_shift_id, transaction);

    await transaction.commit();

    const result = await getEmployeeDetails(newRoster);

    return res.status(200).json({
      success: true,
      message: "Employee shift changed successfully.",
      data: {
        ...result,
        roster_id: newRoster.Esr_roster_id,
        total_weeks: createdWeeks.length,
        total_days: createdDays.length,
        effective_from: Esr_from_date,
        effective_to: Esr_to_date || null,
        generated_until: generationEnd,
        Weeks: createdWeeks,
        Days: createdDays,
        Breaks: breaks,
      },
    });
  } catch (error) {
    if (transaction && !transaction.finished) await transaction.rollback();

    console.error("changeEmployeeShift Error:", error);

    return res.status(error.status || 500).json({
      success: false,
      message: "Failed to change employee shift.",
      error: error.message,
    });
  }
};

// =====================================================
// CLOSE EMPLOYEE SHIFT
// =====================================================

exports.closeEmployeeShift = async (req, res) => {
  let transaction;

  try {
    const userId = getUserId(req);
    const { roster_id } = req.params;
    const { Esr_to_date } = req.body;

    if (Esr_to_date && !isValidDateString(Esr_to_date)) {
      throw httpError(400, "Invalid Esr_to_date. Use YYYY-MM-DD.");
    }

    const today = getISTToday().date;
    const closeDate = Esr_to_date || today;

    if (closeDate < today) {
      throw httpError(400, "A roster cannot be closed with a date in the past.");
    }

    transaction = await sequelize.transaction();

    const roster = await EmployeeShiftRoster.findByPk(roster_id, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!roster) throw httpError(404, "Roster record not found.");
    if (!roster.Esr_IsActive) throw httpError(400, "Roster is already closed.");

    const fromDate = toDateString(roster.Esr_from_date);
    const currentTo = toDateString(roster.Esr_to_date);

    if (currentTo && currentTo < today) {
      throw httpError(400, "This roster has already ended.");
    }
    if (closeDate < fromDate) {
      throw httpError(400, "Esr_to_date cannot be earlier than Esr_from_date.");
    }
    if (currentTo && closeDate > currentTo) {
      throw httpError(400, "Esr_to_date cannot be after the roster's current end date.");
    }

    // Remove day rows after the close date
    await removeRosterDays({
      rosterId: roster.Esr_roster_id,
      from: addDays(closeDate, 1),
      to: FAR_FUTURE,
      transaction,
    });

    // Keep the roster active so past dates still resolve
    await roster.update(
      { Esr_to_date: closeDate, Esr_UpdatedBy: userId },
      { transaction }
    );

    await transaction.commit();

    const updatedRoster = await EmployeeShiftRoster.findByPk(roster_id);
    const result = await getEmployeeDetails(updatedRoster);
    const breaks = await getShiftBreaks(updatedRoster.Esr_shift_id);

    return res.status(200).json({
      success: true,
      message: "Employee shift closed successfully.",
      data: { ...result, Breaks: breaks },
    });
  } catch (error) {
    if (transaction && !transaction.finished) await transaction.rollback();

    console.error("closeEmployeeShift Error:", error);

    return res.status(error.status || 500).json({
      success: false,
      message: "Failed to close employee shift.",
      error: error.message,
    });
  }
};