const db = require("../models");
const { Op } = require("sequelize");
// Single-day override. Delegates to the shared service so day rows stay in sync.
const { applyShiftRange } = require("../services/rosterRangeService");
const {
  sequelize,
  ShiftMaster,
  ShiftMasterDays,
  ShiftMasterBreaks,
  EmployeeShiftRoster,
  EmployeeShiftRosterDays,
  Personal,
  AttendanceStatus,
} = db;

const {
  httpError,
  getUserId,
  formatDate,
  isValidDateString,
  isValidTime,
  timeToMinutes,
  getISTToday,
  getPagination,
  buildPaginationResponse,
  getMonthWeekInfo,
  overrideShiftForDate,
  FAR_FUTURE,
} = require("../services/rosterService");

// =====================================================
// HELPERS
// =====================================================

const attachAuditDetails = async (records) => {
  if (!records) return records;

  const isArray = Array.isArray(records);
  const rows = (isArray ? records : [records]).map((row) =>
    row?.toJSON ? row.toJSON() : row
  );

  const userIds = new Set();
  rows.forEach((row) => {
    [
      row.Sm_CreatedBy,
      row.Sm_UpdatedBy,
      row.Smd_CreatedBy,
      row.Smd_UpdatedBy,
      row.Smb_CreatedBy,
      row.Smb_UpdatedBy,
    ].forEach((id) => {
      if (id !== null && id !== undefined) userIds.add(Number(id));
    });
  });

  const users = userIds.size
    ? await Personal.findAll({
        where: { pr_id: [...userIds] },
        attributes: ["pr_id", "pr_first_name", "pr_last_name", "pr_email"],
        raw: true,
      })
    : [];

  const userMap = new Map(users.map((user) => [Number(user.pr_id), user]));

  const result = rows.map((row) => {
    const createdBy = row.Sm_CreatedBy ?? row.Smd_CreatedBy ?? row.Smb_CreatedBy ?? null;
    const updatedBy = row.Sm_UpdatedBy ?? row.Smd_UpdatedBy ?? row.Smb_UpdatedBy ?? null;

    return {
      ...row,
      CreatedByDetails:
        createdBy !== null ? userMap.get(Number(createdBy)) || null : null,
      UpdatedByDetails:
        updatedBy !== null ? userMap.get(Number(updatedBy)) || null : null,
    };
  });

  return isArray ? result : result[0];
};

const pick = (body, existing, key, fallback) => {
  if (body[key] !== undefined) return body[key];
  if (existing && existing[key] !== undefined && existing[key] !== null) {
    return existing[key];
  }
  return fallback;
};

const shiftLength = (start, end) =>
  (timeToMinutes(end) - timeToMinutes(start) + 1440) % 1440;

const offsetFromStart = (time, start) =>
  (timeToMinutes(time) - timeToMinutes(start) + 1440) % 1440;

const shiftWindow = (shift) => ({
  start: shift.Sm_start_time,
  end: shift.Sm_end_time,
});

// Validates shift timing and hours. Pass existing when updating.
const validateShiftInput = (body, existing = null) => {
  const start = pick(body, existing, "Sm_start_time", undefined);
  const end = pick(body, existing, "Sm_end_time", undefined);
  const overnight = pick(body, existing, "Sm_is_overnight", false);
  const expected = Number(pick(body, existing, "Sm_expected_hours", 9));
  const halfDay = Number(pick(body, existing, "Sm_half_day_hours", 5));

  if (!isValidTime(start) || !isValidTime(end)) {
    throw httpError(400, "Start and end time must be HH:mm or HH:mm:ss.");
  }

  if (typeof overnight !== "boolean") {
    throw httpError(400, "Sm_is_overnight must be true or false.");
  }

  if (!overnight && timeToMinutes(end) <= timeToMinutes(start)) {
    throw httpError(400, "End time must be after start time unless the shift is overnight.");
  }

  if (overnight && timeToMinutes(end) >= timeToMinutes(start)) {
    throw httpError(400, "An overnight shift must end earlier in the day than it starts.");
  }

  if (!Number.isFinite(expected) || expected <= 0 || expected > 24) {
    throw httpError(400, "Sm_expected_hours must be greater than 0 and at most 24.");
  }

  if (!Number.isFinite(halfDay) || halfDay < 0 || halfDay > expected) {
    throw httpError(400, "Sm_half_day_hours must be between 0 and Sm_expected_hours.");
  }

  for (const key of ["Sm_grace_in_minutes", "Sm_grace_out_minutes"]) {
    const value = Number(pick(body, existing, key, 0));
    if (!Number.isInteger(value) || value < 0) {
      throw httpError(400, `${key} must be a whole number of minutes, 0 or more.`);
    }
  }

  return { start, end, overnight, expected, halfDay };
};

const validateDays = (days) => {
  if (!Array.isArray(days)) {
    throw httpError(400, "days must be an array.");
  }

  const seen = new Set();

  for (const day of days) {
    const weekday = Number(day.Smd_day_of_week);

    if (!Number.isInteger(weekday) || weekday < 1 || weekday > 7) {
      throw httpError(400, "Smd_day_of_week must be 1 (Monday) to 7 (Sunday).");
    }
    if (seen.has(weekday)) {
      throw httpError(400, `Weekday ${weekday} is listed more than once.`);
    }
    seen.add(weekday);

    if (!day.Smd_day_name) {
      throw httpError(400, "Smd_day_name is required.");
    }

    const statusId = Number(day.Smd_attendance_status_id);
    if (!Number.isInteger(statusId) || statusId < 1) {
      throw httpError(400, "Smd_attendance_status_id is required.");
    }
  }
};

// Breaks must have valid times, sit inside the shift window, and not overlap each other
const validateBreaks = (breaks, { start, end }) => {
  if (!Array.isArray(breaks)) {
    throw httpError(400, "breaks must be an array.");
  }

  const length = shiftLength(start, end);
  const ranges = [];

  for (const item of breaks) {
    if (!item.Smb_break_name) {
      throw httpError(400, "Smb_break_name is required.");
    }
    if (!isValidTime(item.Smb_start_time) || !isValidTime(item.Smb_end_time)) {
      throw httpError(400, `Break "${item.Smb_break_name}" needs valid start and end times.`);
    }

    const s = offsetFromStart(item.Smb_start_time, start);
    const e = offsetFromStart(item.Smb_end_time, start);

    if (e <= s) {
      throw httpError(400, `Break "${item.Smb_break_name}" must end after it starts.`);
    }
    if (s >= length || e > length) {
      throw httpError(400, `Break "${item.Smb_break_name}" must fall inside the shift window.`);
    }

    ranges.push({ name: item.Smb_break_name, s, e });
  }

  ranges.sort((a, b) => a.s - b.s);

  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i].s < ranges[i - 1].e) {
      throw httpError(
        400,
        `Breaks "${ranges[i - 1].name}" and "${ranges[i].name}" overlap.`
      );
    }
  }
};

// Compares values loosely: "09:00" vs "09:00:00", 9 vs "9.00"
const sameValue = (a, b) => {
  const na = Number(a);
  const nb = Number(b);
  if (a !== null && b !== null && a !== "" && b !== "" && !Number.isNaN(na) && !Number.isNaN(nb)) {
    return na === nb;
  }
  return String(a ?? "").slice(0, 5) === String(b ?? "").slice(0, 5);
};

const TIMING_KEYS = [
  "Sm_start_time",
  "Sm_end_time",
  "Sm_is_overnight",
  "Sm_expected_hours",
  "Sm_half_day_hours",
  "Sm_grace_in_minutes",
  "Sm_grace_out_minutes",
  "Sm_half_day_after_minutes",
  "Sm_early_go_minutes",
];

const formatDDMMYYYY = (dateValue) => {
  const [y, m, d] = String(dateValue).slice(0, 10).split("-");
  return `${d}-${m}-${y}`;
};

// =====================================================
// SHIFT MASTER
// =====================================================

exports.createShift = async (req, res) => {
  const transaction = await sequelize.transaction();

  try {
    const userId = getUserId(req);

    const {
      Sm_shift_code,
      Sm_shift_name,
      Sm_grace_in_minutes = 0,
      Sm_grace_out_minutes = 0,
      Sm_half_day_after_minutes = null,
      Sm_early_go_minutes = null,
      days = [],
      breaks = [],
    } = req.body;

    if (!Sm_shift_code || !Sm_shift_name) {
      throw httpError(400, "Sm_shift_code and Sm_shift_name are required.");
    }

    const { start, end, overnight, expected, halfDay } = validateShiftInput(req.body);

    validateDays(days);
    validateBreaks(breaks, { start, end });

    const existingShift = await ShiftMaster.findOne({
      where: { Sm_shift_code },
      transaction,
    });
    if (existingShift) {
      throw httpError(409, "Shift code already exists.");
    }

    const shift = await ShiftMaster.create(
      {
        Sm_shift_code,
        Sm_shift_name,
        Sm_start_time: start,
        Sm_end_time: end,
        Sm_expected_hours: expected,
        Sm_half_day_hours: halfDay,
        Sm_grace_in_minutes: Number(Sm_grace_in_minutes),
        Sm_grace_out_minutes: Number(Sm_grace_out_minutes),
        Sm_half_day_after_minutes,
        Sm_early_go_minutes,
        Sm_is_overnight: overnight,
        Sm_CreatedBy: userId,
        Sm_IsActive: true,
      },
      { transaction }
    );

    if (days.length) {
      await ShiftMasterDays.bulkCreate(
        days.map((day) => ({
          Smd_shift_id: shift.Sm_shift_id,
          Smd_day_of_week: Number(day.Smd_day_of_week),
          Smd_day_name: day.Smd_day_name,
          Smd_attendance_status_id: Number(day.Smd_attendance_status_id),
          Smd_CreatedBy: userId,
          Smd_IsActive: true,
        })),
        { transaction }
      );
    }

    if (breaks.length) {
      await ShiftMasterBreaks.bulkCreate(
        breaks.map((item) => ({
          Smb_shift_id: shift.Sm_shift_id,
          Smb_break_name: item.Smb_break_name,
          Smb_start_time: item.Smb_start_time,
          Smb_end_time: item.Smb_end_time,
          Smb_is_paid: item.Smb_is_paid === undefined ? true : item.Smb_is_paid,
          Smb_CreatedBy: userId,
          Smb_IsActive: true,
        })),
        { transaction }
      );
    }

    await transaction.commit();

    const createdShift = await ShiftMaster.findByPk(shift.Sm_shift_id);
    const result = await attachAuditDetails(createdShift);

    return res.status(201).json({
      success: true,
      message: "Shift created successfully.",
      data: result,
    });
  } catch (error) {
    if (!transaction.finished) await transaction.rollback();

    console.error("createShift error:", error);

    return res.status(error.status || 500).json({
      success: false,
      message: "Failed to create shift.",
      error: error.message,
    });
  }
};

exports.getShifts = async (req, res) => {
  try {
    const pagination = getPagination(req);

    const options = {
      where: {},
      order: [["Sm_shift_id", "DESC"]],
      distinct: true,
    };

    if (pagination.isPaginated) {
      options.limit = pagination.limit;
      options.offset = pagination.offset;
    }

    const result = await ShiftMaster.findAndCountAll(options);
    const records = await attachAuditDetails(result.rows);

    return res.status(200).json({
      success: true,
      ...buildPaginationResponse(records, result.count, pagination),
    });
  } catch (error) {
    console.error("getShifts error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch shifts.",
      error: error.message,
    });
  }
};

exports.getShiftById = async (req, res) => {
  try {
    const { id } = req.params;

    if (!id) throw httpError(400, "Shift ID is required.");

    const shift = await ShiftMaster.findByPk(id);
    if (!shift) throw httpError(404, "Shift not found.");

    const days = await ShiftMasterDays.findAll({
      where: { Smd_shift_id: id },
      include: [{ model: AttendanceStatus, as: "attendanceStatus", required: false }],
      order: [["Smd_shift_day_id", "DESC"]],
    });

    const breaks = await ShiftMasterBreaks.findAll({
      where: { Smb_shift_id: id, Smb_IsActive: true },
      order: [["Smb_shift_break_id", "DESC"]],
    });

    const shiftDetails = await attachAuditDetails(shift.toJSON());
    const dayDetails = await attachAuditDetails(days);
    const breakDetails = await attachAuditDetails(breaks);

    return res.status(200).json({
      success: true,
      data: {
        ...shiftDetails,
        days: dayDetails,
        breaks: breakDetails,
      },
    });
  } catch (error) {
    console.error("getShiftById error:", error);

    return res.status(error.status || 500).json({
      success: false,
      message: "Failed to fetch shift.",
      error: error.message,
    });
  }
};

exports.updateShift = async (req, res) => {
  const transaction = await sequelize.transaction();

  try {
    const userId = getUserId(req);
    const { shift_id } = req.params;
    const body = req.body || {};

    const shift = await ShiftMaster.findByPk(shift_id, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!shift) throw httpError(404, "Shift not found.");

    if (body.Sm_IsActive !== undefined && typeof body.Sm_IsActive !== "boolean") {
      throw httpError(400, "Sm_IsActive must be true or false.");
    }

    if (body.Sm_shift_code !== undefined && body.Sm_shift_code !== shift.Sm_shift_code) {
      const duplicate = await ShiftMaster.findOne({
        where: { Sm_shift_code: body.Sm_shift_code },
        transaction,
      });
      if (duplicate && Number(duplicate.Sm_shift_id) !== Number(shift_id)) {
        throw httpError(409, "Shift code already exists.");
      }
    }

    const { start, end, overnight, expected, halfDay } = validateShiftInput(body, shift);

    // Timing changes are blocked if this shift already drove a past day, or today after the start
    const timingChanged = TIMING_KEYS.some(
      (key) => body[key] !== undefined && !sameValue(body[key], shift[key])
    );

    if (timingChanged) {
      const today = getISTToday();
      const todayStarted = today.minutes >= timeToMinutes(shift.Sm_start_time);

      const lockedDays = await EmployeeShiftRosterDays.count({
        where: {
          esrd_shift_id: shift_id,
          [Op.or]: [
            { esrd_date: { [Op.lt]: today.date } },
            ...(todayStarted ? [{ esrd_date: today.date }] : []),
          ],
        },
        transaction,
      });

      if (lockedDays > 0) {
        throw httpError(
          409,
          "This shift already has roster days on or before today. Create a new shift for the new timings instead."
        );
      }
    }

    if (body.breaks !== undefined) {
      validateBreaks(body.breaks, { start, end });
    } else if (timingChanged) {
      const existingBreaks = await ShiftMasterBreaks.findAll({
        where: { Smb_shift_id: shift_id, Smb_IsActive: true },
        raw: true,
        transaction,
      });
      validateBreaks(existingBreaks, { start, end });
    }

    if (body.days !== undefined) {
      validateDays(body.days);
    }

    const updateData = { Sm_UpdatedBy: userId };

    if (body.Sm_shift_code !== undefined) updateData.Sm_shift_code = body.Sm_shift_code;
    if (body.Sm_shift_name !== undefined) updateData.Sm_shift_name = body.Sm_shift_name;
    if (body.Sm_start_time !== undefined) updateData.Sm_start_time = start;
    if (body.Sm_end_time !== undefined) updateData.Sm_end_time = end;
    if (body.Sm_is_overnight !== undefined) updateData.Sm_is_overnight = overnight;
    if (body.Sm_expected_hours !== undefined) updateData.Sm_expected_hours = expected;
    if (body.Sm_half_day_hours !== undefined) updateData.Sm_half_day_hours = halfDay;
    if (body.Sm_grace_in_minutes !== undefined) updateData.Sm_grace_in_minutes = Number(body.Sm_grace_in_minutes);
    if (body.Sm_grace_out_minutes !== undefined) updateData.Sm_grace_out_minutes = Number(body.Sm_grace_out_minutes);
    if (body.Sm_half_day_after_minutes !== undefined) updateData.Sm_half_day_after_minutes = body.Sm_half_day_after_minutes;
    if (body.Sm_early_go_minutes !== undefined) updateData.Sm_early_go_minutes = body.Sm_early_go_minutes;
    if (body.Sm_IsActive !== undefined) updateData.Sm_IsActive = body.Sm_IsActive;

    await shift.update(updateData, { transaction });

    if (Array.isArray(body.days)) {
      await ShiftMasterDays.destroy({
        where: { Smd_shift_id: shift_id },
        transaction,
      });

      if (body.days.length) {
        await ShiftMasterDays.bulkCreate(
          body.days.map((day) => ({
            Smd_shift_id: shift_id,
            Smd_day_of_week: Number(day.Smd_day_of_week),
            Smd_day_name: day.Smd_day_name,
            Smd_attendance_status_id: Number(day.Smd_attendance_status_id),
            Smd_CreatedBy: userId,
            Smd_IsActive: day.Smd_IsActive === undefined ? true : day.Smd_IsActive,
          })),
          { transaction }
        );
      }
    }

    if (Array.isArray(body.breaks)) {
      await ShiftMasterBreaks.destroy({
        where: { Smb_shift_id: shift_id },
        transaction,
      });

      if (body.breaks.length) {
        await ShiftMasterBreaks.bulkCreate(
          body.breaks.map((item) => ({
            Smb_shift_id: shift_id,
            Smb_break_name: item.Smb_break_name,
            Smb_start_time: item.Smb_start_time,
            Smb_end_time: item.Smb_end_time,
            Smb_is_paid: item.Smb_is_paid === undefined ? true : item.Smb_is_paid,
            Smb_CreatedBy: userId,
            Smb_IsActive: item.Smb_IsActive === undefined ? true : item.Smb_IsActive,
          })),
          { transaction }
        );
      }
    }

    await transaction.commit();

    const updatedShift = await ShiftMaster.findByPk(shift_id);
    const updatedDays = await ShiftMasterDays.findAll({
      where: { Smd_shift_id: shift_id },
      include: [{ model: AttendanceStatus, as: "attendanceStatus", required: false }],
      order: [["Smd_shift_day_id", "DESC"]],
    });
    const updatedBreaks = await ShiftMasterBreaks.findAll({
      where: { Smb_shift_id: shift_id },
      order: [["Smb_shift_break_id", "DESC"]],
    });

    const shiftDetails = await attachAuditDetails(updatedShift.toJSON());
    const dayDetails = await attachAuditDetails(updatedDays);
    const breakDetails = await attachAuditDetails(updatedBreaks);

    return res.status(200).json({
      success: true,
      message: "Shift updated successfully.",
      data: {
        ...shiftDetails,
        days: dayDetails,
        breaks: breakDetails,
      },
    });
  } catch (error) {
    if (!transaction.finished) await transaction.rollback();

    console.error("updateShift error:", error);

    return res.status(error.status || 500).json({
      success: false,
      message: "Failed to update shift.",
      error: error.message,
    });
  }
};

exports.deleteShift = async (req, res) => {
  try {
    const userId = getUserId(req);
    const { shift_id } = req.params;

    if (!shift_id) throw httpError(400, "Shift ID is required.");

    const shift = await ShiftMaster.findByPk(shift_id);
    if (!shift) throw httpError(404, "Shift not found.");

    const newStatus = !shift.Sm_IsActive;

    if (!newStatus) {
      const today = getISTToday().date;

      const activeUses = await EmployeeShiftRoster.count({
        where: {
          Esr_shift_id: shift.Sm_shift_id,
          Esr_IsActive: true,
          [Op.or]: [{ Esr_to_date: null }, { Esr_to_date: { [Op.gte]: today } }],
        },
      });

      if (activeUses > 0) {
        throw httpError(
          409,
          "Shift is still assigned to active employees. Reassign them before deactivating."
        );
      }
    }

    await shift.update({
      Sm_IsActive: newStatus,
      Sm_UpdatedBy: userId,
    });

    return res.status(200).json({
      success: true,
      message: newStatus
        ? "Shift activated successfully."
        : "Shift deactivated successfully.",
      data: {
        Sm_shift_id: shift.Sm_shift_id,
        Sm_IsActive: newStatus,
      },
    });
  } catch (error) {
    console.error("deleteShift error:", error);

    return res.status(error.status || 500).json({
      success: false,
      message: "Failed to update shift status.",
      error: error.message,
    });
  }
};

// =====================================================
// EMPLOYEE SHIFT DAYS (reads materialized roster days, the single source of truth)
// =====================================================

exports.getShiftDays = async (req, res) => {
  try {
    const { shift_id } = req.params;
    const { pr_id, fromDate, toDate } = req.query;

    if (!shift_id) throw httpError(400, "Shift ID is required.");
    if (!pr_id) throw httpError(400, "Employee ID (pr_id) is required.");

    if ((fromDate && !isValidDateString(fromDate)) || (toDate && !isValidDateString(toDate))) {
      throw httpError(400, "Date format must be YYYY-MM-DD.");
    }
    if (fromDate && toDate && fromDate > toDate) {
      throw httpError(400, "fromDate cannot be greater than toDate.");
    }

    const shift = await ShiftMaster.findByPk(shift_id);
    if (!shift) throw httpError(404, "Shift not found.");

    const where = {
      esrd_pr_id: pr_id,
      esrd_shift_id: shift_id,
    };

    if (fromDate || toDate) {
      where.esrd_date = {};
      if (fromDate) where.esrd_date[Op.gte] = fromDate;
      if (toDate) where.esrd_date[Op.lte] = toDate;
    }

    const pagination = getPagination(req);

    const options = {
      where,
      order: [["esrd_date", "ASC"], ["esrd_id", "ASC"]],
    };

    if (pagination.isPaginated) {
      options.limit = pagination.limit;
      options.offset = pagination.offset;
    }

    const result = await EmployeeShiftRosterDays.findAndCountAll(options);

    const records = result.rows.map((row) => {
      const day = row.toJSON();
      const dayOfMonth = Number(String(day.esrd_date).slice(8, 10));

      return {
        ...day,
        date: formatDDMMYYYY(day.esrd_date),
        dayName: day.esrd_day_name,
        week: `${Math.ceil(dayOfMonth / 7)} Week`,
        ...getMonthWeekInfo(day.esrd_date),
        Sm_shift_id: shift.Sm_shift_id,
        Sm_shift_code: shift.Sm_shift_code,
        Sm_shift_name: shift.Sm_shift_name,
        Sm_start_time: shift.Sm_start_time,
        Sm_end_time: shift.Sm_end_time,
      };
    });

    return res.status(200).json({
      success: true,
      message: "Assigned shift days fetched successfully.",
      ...buildPaginationResponse(records, result.count, pagination),
    });
  } catch (error) {
    console.error("getShiftDays error:", error);

    return res.status(error.status || 500).json({
      success: false,
      message: "Failed to fetch assigned shift days.",
      error: error.message,
    });
  }
};

exports.updateShiftDays = async (req, res) => {
  const transaction = await sequelize.transaction();

  try {
    const userId = getUserId(req);
    const { shiftId } = req.params;
    const { days } = req.body;

    validateDays(days);

    const shift = await ShiftMaster.findByPk(shiftId, { transaction });
    if (!shift) throw httpError(404, "Shift not found.");

    for (const day of days) {
      const existing = await ShiftMasterDays.findOne({
        where: {
          Smd_shift_id: shiftId,
          Smd_day_of_week: Number(day.Smd_day_of_week),
        },
        transaction,
      });

      const values = {
        Smd_day_name: day.Smd_day_name,
        Smd_attendance_status_id: Number(day.Smd_attendance_status_id),
        Smd_IsActive: day.Smd_IsActive === undefined ? true : day.Smd_IsActive,
      };

      if (existing) {
        await existing.update({ ...values, Smd_UpdatedBy: userId }, { transaction });
      } else {
        await ShiftMasterDays.create(
          {
            ...values,
            Smd_shift_id: shiftId,
            Smd_day_of_week: Number(day.Smd_day_of_week),
            Smd_CreatedBy: userId,
          },
          { transaction }
        );
      }
    }

    await transaction.commit();

    const updatedDays = await ShiftMasterDays.findAll({
      where: { Smd_shift_id: shiftId },
      order: [["Smd_shift_day_id", "DESC"]],
    });

    const result = await attachAuditDetails(updatedDays);

    return res.status(200).json({
      success: true,
      message: "Shift days updated successfully.",
      data: result,
    });
  } catch (error) {
    if (!transaction.finished) await transaction.rollback();

    console.error("updateShiftDays error:", error);

    return res.status(error.status || 500).json({
      success: false,
      message: "Failed to update shift days.",
      error: error.message,
    });
  }
};

exports.deleteShiftDay = async (req, res) => {
  try {
    const userId = getUserId(req);
    const shift_id = req.params.shift_id || req.params.shiftId;
    const { dayId } = req.params;

    if (!shift_id || !dayId) {
      throw httpError(400, "Shift ID and Shift Day ID are required.");
    }

    const shift = await ShiftMaster.findByPk(shift_id);
    if (!shift) throw httpError(404, "Shift not found.");

    const shiftDay = await ShiftMasterDays.findOne({
      where: {
        Smd_shift_day_id: dayId,
        Smd_shift_id: shift_id,
      },
    });
    if (!shiftDay) throw httpError(404, "Shift day record not found.");

    if (!shiftDay.Smd_IsActive) {
      throw httpError(400, "Shift day is already inactive.");
    }

    await shiftDay.update({
      Smd_IsActive: false,
      Smd_UpdatedBy: userId,
    });

    return res.status(200).json({
      success: true,
      message: "Shift day deleted successfully.",
      data: {
        Smd_shift_day_id: shiftDay.Smd_shift_day_id,
        Smd_shift_id: shiftDay.Smd_shift_id,
        Smd_IsActive: false,
      },
    });
  } catch (error) {
    console.error("deleteShiftDay error:", error);

    return res.status(error.status || 500).json({
      success: false,
      message: "Failed to delete shift day.",
      error: error.message,
    });
  }
};



exports.updateEmployeeShiftForDate = async (req, res) => {
  try {
    const { pr_id, date, shift_id } = req.body;

    const result = await applyShiftRange({
      pr_id,
      shift_id: shift_id ?? null,
      from: date,
      to: date,
      userId: getUserId(req),
    });

    return res.status(200).json({
      success: true,
      message: "Employee shift updated for the selected date.",
      data: result,
    });
  } catch (error) {
    console.error("updateEmployeeShiftForDate error:", error);

    return res.status(error.status || 500).json({
      success: false,
      message: "Failed to update employee shift.",
      error: error.message,
    });
  }
};

// =====================================================
// BREAKS
// =====================================================

exports.createBreak = async (req, res) => {
  const transaction = await sequelize.transaction();

  try {
    const userId = getUserId(req);
    const { shiftId } = req.params;
    const {
      Smb_break_name,
      Smb_start_time,
      Smb_end_time,
      Smb_is_paid = true,
    } = req.body;

    const shift = await ShiftMaster.findByPk(shiftId, { transaction });
    if (!shift) throw httpError(404, "Shift not found.");

    const existing = await ShiftMasterBreaks.findAll({
      where: { Smb_shift_id: shiftId, Smb_IsActive: true },
      raw: true,
      transaction,
    });

    validateBreaks(
      [...existing, { Smb_break_name, Smb_start_time, Smb_end_time }],
      shiftWindow(shift)
    );

    const breakRecord = await ShiftMasterBreaks.create(
      {
        Smb_shift_id: shiftId,
        Smb_break_name,
        Smb_start_time,
        Smb_end_time,
        Smb_is_paid,
        Smb_CreatedBy: userId,
        Smb_IsActive: true,
      },
      { transaction }
    );

    await transaction.commit();

    const result = await attachAuditDetails(breakRecord);

    return res.status(201).json({
      success: true,
      message: "Break created successfully.",
      data: result,
    });
  } catch (error) {
    if (!transaction.finished) await transaction.rollback();

    console.error("createBreak error:", error);

    return res.status(error.status || 500).json({
      success: false,
      message: "Failed to create break.",
      error: error.message,
    });
  }
};

exports.getBreaks = async (req, res) => {
  try {
    const { shiftId } = req.params;
    const pagination = getPagination(req);

    const options = {
      where: { Smb_shift_id: shiftId, Smb_IsActive: true },
      order: [["Smb_shift_break_id", "DESC"]],
    };

    if (pagination.isPaginated) {
      options.limit = pagination.limit;
      options.offset = pagination.offset;
    }

    const result = await ShiftMasterBreaks.findAndCountAll(options);
    const records = await attachAuditDetails(result.rows);

    return res.status(200).json({
      success: true,
      ...buildPaginationResponse(records, result.count, pagination),
    });
  } catch (error) {
    console.error("getBreaks error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch breaks.",
      error: error.message,
    });
  }
};

exports.updateBreak = async (req, res) => {
  const transaction = await sequelize.transaction();

  try {
    const userId = getUserId(req);
    const { id } = req.params;

    const breakRecord = await ShiftMasterBreaks.findByPk(id, { transaction });
    if (!breakRecord) throw httpError(404, "Break not found.");

    const shift = await ShiftMaster.findByPk(breakRecord.Smb_shift_id, { transaction });
    if (!shift) throw httpError(404, "Shift not found.");

    const { Smb_break_name, Smb_start_time, Smb_end_time, Smb_is_paid } = req.body;

    const merged = {
      Smb_break_name: Smb_break_name ?? breakRecord.Smb_break_name,
      Smb_start_time: Smb_start_time ?? breakRecord.Smb_start_time,
      Smb_end_time: Smb_end_time ?? breakRecord.Smb_end_time,
    };

    const others = await ShiftMasterBreaks.findAll({
      where: {
        Smb_shift_id: breakRecord.Smb_shift_id,
        Smb_IsActive: true,
        Smb_shift_break_id: { [Op.ne]: id },
      },
      raw: true,
      transaction,
    });

    validateBreaks([...others, merged], shiftWindow(shift));

    const updateData = { Smb_UpdatedBy: userId };
    if (Smb_break_name !== undefined) updateData.Smb_break_name = Smb_break_name;
    if (Smb_start_time !== undefined) updateData.Smb_start_time = Smb_start_time;
    if (Smb_end_time !== undefined) updateData.Smb_end_time = Smb_end_time;
    if (Smb_is_paid !== undefined) updateData.Smb_is_paid = Smb_is_paid;

    await breakRecord.update(updateData, { transaction });
    await transaction.commit();

    const updatedBreak = await ShiftMasterBreaks.findByPk(id);
    const result = await attachAuditDetails(updatedBreak);

    return res.status(200).json({
      success: true,
      message: "Break updated successfully.",
      data: result,
    });
  } catch (error) {
    if (!transaction.finished) await transaction.rollback();

    console.error("updateBreak error:", error);

    return res.status(error.status || 500).json({
      success: false,
      message: "Failed to update break.",
      error: error.message,
    });
  }
};

exports.deleteBreak = async (req, res) => {
  try {
    const userId = getUserId(req);
    const { id } = req.params;

    const breakRecord = await ShiftMasterBreaks.findByPk(id);
    if (!breakRecord) throw httpError(404, "Break not found.");

    await breakRecord.update({
      Smb_IsActive: false,
      Smb_UpdatedBy: userId,
    });

    return res.status(200).json({
      success: true,
      message: "Break deleted successfully.",
    });
  } catch (error) {
    console.error("deleteBreak error:", error);

    return res.status(error.status || 500).json({
      success: false,
      message: "Failed to delete break.",
      error: error.message,
    });
  }
};