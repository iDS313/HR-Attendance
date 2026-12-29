const { Op } = require("sequelize");
const db = require("../models");

const {
  sequelize,
  EmployeeShiftRoster,
  EmployeeShiftRosterWeek,
  EmployeeShiftRosterDays,
  ShiftMaster,
  ShiftMasterDays,
  Holiday,
} = db;

const FAR_FUTURE = "9999-12-31";
const IST_OFFSET_MS = 330 * 60 * 1000; // Asia/Kolkata has no DST
const WEEK_OFF_STATUS_ID = 7;
const MAX_ROSTER_DAYS = 365;
const OPEN_ENDED_DAYS = 89; // open-ended rosters generate from start + 89 days (90 days total)

// =====================================================
// ERRORS AND USER
// =====================================================

const httpError = (status, message) =>
  Object.assign(new Error(message), { status });

const getUserId = (req) =>
  req.user?.pr_id || req.user?.user_id || req.user?.id || null;

// =====================================================
// DATES (all calendar logic is UTC-based date strings YYYY-MM-DD)
// =====================================================

const formatDate = (date) => date.toISOString().slice(0, 10);

const normalizeDate = (value) => {
  if (value === undefined || value === null || value === "") return null;

  if (typeof value === "string") {
    const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (match) {
      const year = Number(match[1]);
      const month = Number(match[2]);
      const day = Number(match[3]);
      const date = new Date(Date.UTC(year, month - 1, day));

      if (
        date.getUTCFullYear() !== year ||
        date.getUTCMonth() !== month - 1 ||
        date.getUTCDate() !== day
      ) {
        return null;
      }
      return value;
    }
  }

  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : formatDate(date);
};

const toDateString = normalizeDate;

const isValidDateString = (value) =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  normalizeDate(value) === value;

const addDays = (date, days) => {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return formatDate(d);
};

const getMonday = (date) => {
  const d = new Date(`${date}T00:00:00.000Z`);
  const day = d.getUTCDay();
  d.setUTCDate(d.getUTCDate() - (day === 0 ? 6 : day - 1));
  return formatDate(d);
};

// Monday = 1 ... Sunday = 7, matching Smd_day_of_week
const isoWeekday = (date) => {
  const day = new Date(`${date}T00:00:00.000Z`).getUTCDay();
  return day === 0 ? 7 : day;
};

const getISOWeekInfo = (date) => {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));

  const year = d.getUTCFullYear();
  const yearStart = new Date(Date.UTC(year, 0, 1));
  const weekNumber = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);

  return { weekNumber, weekYear: year };
};

const getDayName = (date) =>
  new Date(`${date}T00:00:00.000Z`).toLocaleDateString("en-US", {
    weekday: "long",
    timeZone: "UTC",
  });

const getMonthWeekInfo = (dateValue) => {
  const date = normalizeDate(dateValue);
  const [year, month, day] = date.split("-").map(Number);
  const firstOfMonth = new Date(Date.UTC(year, month - 1, 1));
  const mondayOffset = (firstOfMonth.getUTCDay() + 6) % 7;
  const weekOfMonth = Math.floor((day - 1 + mondayOffset) / 7) + 1;
  const weekStartDate = getMonday(date);

  return {
    week_of_month: weekOfMonth,
    week_of_month_label: `${weekOfMonth} of ${month}-${year}`,
    week_start_date: weekStartDate,
    week_end_date: addDays(weekStartDate, 6),
  };
};

// "Today" and "now" in India time, independent of the server timezone
const getISTToday = () => {
  const ist = new Date(Date.now() + IST_OFFSET_MS);
  return {
    date: formatDate(ist),
    minutes: ist.getUTCHours() * 60 + ist.getUTCMinutes(),
  };
};

// =====================================================
// TIMES
// =====================================================

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;

const isValidTime = (value) => typeof value === "string" && TIME_RE.test(value);

const timeToMinutes = (value) => {
  const [h, m] = String(value).split(":").map(Number);
  return h * 60 + m;
};

// Past dates are locked. Today is locked once its shift has started.
const assertDateEditable = (date, shiftStartTime = "00:00:00") => {
  const today = getISTToday();

  if (date < today.date) {
    throw httpError(400, `${date} is in the past and cannot be changed.`);
  }

  if (date === today.date && today.minutes >= timeToMinutes(shiftStartTime)) {
    throw httpError(400, "Today's shift has already started and cannot be changed.");
  }
};

// =====================================================
// PAGINATION
// =====================================================

const getPagination = (req) => {
  const pageValue =
    req.query.page !== undefined ? req.query.page : req.query.Page;

  const perPageValue =
    req.query.perPage !== undefined
      ? req.query.perPage
      : req.query.per_page !== undefined
        ? req.query.per_page
        : req.query.pagePerRecords !== undefined
          ? req.query.pagePerRecords
          : req.query.page_per_records;

  if (
    pageValue === undefined ||
    pageValue === null ||
    pageValue === "" ||
    perPageValue === undefined ||
    perPageValue === null ||
    perPageValue === ""
  ) {
    return { isPaginated: false, page: null, perPage: null, offset: null, limit: null };
  }

  const page = Math.max(parseInt(pageValue, 10) || 1, 1);
  const perPage = Math.max(parseInt(perPageValue, 10) || 10, 1);

  return {
    isPaginated: true,
    page,
    perPage,
    offset: (page - 1) * perPage,
    limit: perPage,
  };
};

const buildPaginationResponse = (rows, count, pagination) => {
  if (!pagination.isPaginated) {
    return {
      records: rows,
      totalRecords: count,
      page: null,
      perPage: null,
      totalPages: 1,
    };
  }

  return {
    records: rows,
    totalRecords: count,
    page: pagination.page,
    perPage: pagination.perPage,
    totalPages: count === 0 ? 0 : Math.ceil(count / pagination.perPage),
  };
};

// =====================================================
// ROSTER DAY CLEANUP
// =====================================================

// Deletes a week row if no day rows point to it anymore
const deleteWeekIfEmpty = async (weekId, transaction) => {
  if (!weekId) return;

  const remaining = await EmployeeShiftRosterDays.count({
    where: { esrd_week_id: weekId },
    transaction,
  });

  if (remaining === 0) {
    await EmployeeShiftRosterWeek.destroy({
      where: { esrw_id: weekId },
      transaction,
    });
  }
};

// Deletes day rows of one roster in a date range, then cleans up empty weeks
const removeRosterDays = async ({ rosterId, from, to, transaction }) => {
  const days = await EmployeeShiftRosterDays.findAll({
    where: {
      esrd_roster_id: rosterId,
      esrd_date: { [Op.between]: [from, to] },
    },
    attributes: ["esrd_id", "esrd_week_id"],
    transaction,
  });

  if (!days.length) return;

  const weekIds = [...new Set(days.map((day) => day.esrd_week_id))];

  await EmployeeShiftRosterDays.destroy({
    where: { esrd_id: days.map((day) => day.esrd_id) },
    transaction,
  });

  for (const weekId of weekIds) {
    await deleteWeekIfEmpty(weekId, transaction);
  }
};

// =====================================================
// DAY TYPES AND SCHEDULE GENERATION
// =====================================================

const getRosterDayTypes = async ({ shiftId, fromDate, toDate, transaction }) => {
  const [configuredDays, holidays] = await Promise.all([
    ShiftMasterDays.findAll({
      where: { Smd_shift_id: shiftId, Smd_IsActive: true },
      attributes: ["Smd_day_of_week", "Smd_attendance_status_id"],
      transaction,
    }),
    Holiday.findAll({
      where: {
        holiday_date: { [Op.between]: [fromDate, toDate] },
        is_active: true,
      },
      attributes: ["holiday_date"],
      transaction,
    }),
  ]);

  const statusByWeekday = new Map(
    configuredDays.map((day) => [
      Number(day.Smd_day_of_week),
      Number(day.Smd_attendance_status_id),
    ])
  );

  if (!statusByWeekday.size) {
    throw httpError(400, "No active working days are configured for this shift.");
  }

  const holidayDates = new Set(
    holidays.map((holiday) => normalizeDate(holiday.holiday_date))
  );

  return (date) => {
    if (holidayDates.has(date)) return "HOLIDAY";

    const statusId = statusByWeekday.get(isoWeekday(date));

    if (statusId === undefined || statusId === WEEK_OFF_STATUS_ID) {
      return "WEEK_OFF";
    }

    return "WORKING";
  };
};

const generateRosterSchedule = async ({
  rosterId,
  employeeId,
  shiftId,
  fromDate,
  generationEndDate,
  userId,
  transaction,
}) => {
  const totalDays =
    Math.round(
      (new Date(`${generationEndDate}T00:00:00.000Z`) -
        new Date(`${fromDate}T00:00:00.000Z`)) /
        86400000
    ) + 1;

  if (totalDays > MAX_ROSTER_DAYS) {
    throw httpError(400, `Maximum ${MAX_ROSTER_DAYS} days of roster can be generated at a time.`);
  }

  // One week row per Monday
  const weekMap = new Map();
  let cursor = fromDate;

  while (cursor <= generationEndDate) {
    const weekStart = getMonday(cursor);

    if (!weekMap.has(weekStart)) {
      const info = getISOWeekInfo(weekStart);
      weekMap.set(weekStart, {
        esrw_roster_id: rosterId,
        esrw_week_number: info.weekNumber,
        esrw_week_year: info.weekYear,
        esrw_week_start_date: weekStart,
        esrw_week_end_date: addDays(weekStart, 6),
        esrw_createdat: new Date(),
        esrw_createdby: userId,
      });
    }

    cursor = addDays(cursor, 1);
  }

  const createdWeeks = await EmployeeShiftRosterWeek.bulkCreate(
    [...weekMap.values()],
    { transaction, returning: true }
  );

  const weekIdMap = new Map(
    createdWeeks.map((week) => [
      normalizeDate(week.esrw_week_start_date),
      week.esrw_id,
    ])
  );

  const getDayType = await getRosterDayTypes({
    shiftId,
    fromDate,
    toDate: generationEndDate,
    transaction,
  });

  const dailyRecords = [];
  cursor = fromDate;

  while (cursor <= generationEndDate) {
    const weekId = weekIdMap.get(getMonday(cursor));

    if (!weekId) {
      throw new Error(`Week record not found for date ${cursor}.`);
    }

    dailyRecords.push({
      esrd_roster_id: rosterId,
      esrd_week_id: weekId,
      esrd_pr_id: employeeId,
      esrd_shift_id: shiftId,
      esrd_date: cursor,
      esrd_day_name: getDayName(cursor),
      esrd_day_type: getDayType(cursor),
      esrd_isact: true,
      esrd_createdat: new Date(),
      esrd_createdby: userId,
    });

    cursor = addDays(cursor, 1);
  }

  const createdDays = await EmployeeShiftRosterDays.bulkCreate(dailyRecords, {
    transaction,
    returning: true,
  });

  return { createdWeeks, createdDays };
};

// =====================================================
// OVERLAP AND LOOKUP
// =====================================================

// Active rosters of one employee that touch [from, to]. to = null means open-ended.
const findOverlappingRosters = ({
  pr_id,
  from,
  to,
  excludeRosterId = null,
  transaction,
}) =>
  EmployeeShiftRoster.findAll({
    where: {
      Esr_pr_id: pr_id,
      Esr_IsActive: true,
      Esr_from_date: { [Op.lte]: to || FAR_FUTURE },
      [Op.or]: [{ Esr_to_date: null }, { Esr_to_date: { [Op.gte]: from } }],
      ...(excludeRosterId
        ? { Esr_roster_id: { [Op.ne]: excludeRosterId } }
        : {}),
    },
    transaction,
    lock: transaction.LOCK.UPDATE,
  });

// Returns the one active roster covering a date. Two is a data error, so throw 409.
const findRosterOnDate = async (pr_id, date) => {
  const rows = await EmployeeShiftRoster.findAll({
    where: {
      Esr_pr_id: pr_id,
      Esr_IsActive: true,
      Esr_from_date: { [Op.lte]: date },
      [Op.or]: [{ Esr_to_date: null }, { Esr_to_date: { [Op.gte]: date } }],
    },
    order: [["Esr_roster_id", "DESC"]],
    limit: 2,
  });

  if (rows.length > 1) {
    throw httpError(
      409,
      `Overlapping shift rosters found for this employee on ${date}. Data needs cleanup.`
    );
  }

  return rows[0] || null;
};

// =====================================================
// SINGLE-DAY OVERRIDE (splits the covering roster around the date)
// =====================================================

const overrideShiftForDate = async ({ pr_id, date, shift_id, userId }) => {
  if (!pr_id) throw httpError(400, "Employee ID (pr_id) is required.");
  if (!shift_id) throw httpError(400, "Shift ID is required.");
  if (!isValidDateString(date)) throw httpError(400, "Date must be YYYY-MM-DD.");

  const newShift = await ShiftMaster.findOne({
    where: { Sm_shift_id: shift_id, Sm_IsActive: true },
  });
  if (!newShift) throw httpError(404, "Active shift not found.");

  const transaction = await sequelize.transaction();

  try {
    const assignments = await EmployeeShiftRoster.findAll({
      where: {
        Esr_pr_id: pr_id,
        Esr_IsActive: true,
        Esr_from_date: { [Op.lte]: date },
        [Op.or]: [{ Esr_to_date: null }, { Esr_to_date: { [Op.gte]: date } }],
      },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });

    if (!assignments.length) {
      throw httpError(404, "No active shift assignment found for this employee on this date.");
    }
    if (assignments.length > 1) {
      throw httpError(409, "Multiple active shift assignments cover this date. Resolve the overlap first.");
    }

    const assignment = assignments[0];
    const currentShift = await ShiftMaster.findByPk(assignment.Esr_shift_id, {
      transaction,
    });

    assertDateEditable(date, currentShift?.Sm_start_time ?? "00:00:00");
    assertDateEditable(date, newShift.Sm_start_time);

    if (Number(assignment.Esr_shift_id) === Number(shift_id)) {
      await transaction.rollback();
      return { changed: false };
    }

    const rosterId = assignment.Esr_roster_id;
    const employeeId = assignment.Esr_pr_id;
    const from = toDateString(assignment.Esr_from_date);
    const to = toDateString(assignment.Esr_to_date); // null = open-ended
    const hasPrevious = from < date;
    const hasNext = to === null || to > date;

    if (hasPrevious) {
      // Cut the original roster just before the override date
      await removeRosterDays({ rosterId, from: date, to: FAR_FUTURE, transaction });
      await assignment.update(
        { Esr_to_date: addDays(date, -1), Esr_UpdatedBy: userId },
        { transaction }
      );

      if (hasNext) {
        // Keep the rest of the original shift as its own roster
        const tailFrom = addDays(date, 1);
        const tail = await EmployeeShiftRoster.create(
          {
            Esr_pr_id: employeeId,
            Esr_shift_id: currentShift.Sm_shift_id,
            Esr_from_date: tailFrom,
            Esr_to_date: to,
            Esr_assignment_type: assignment.Esr_assignment_type,
            Esr_IsActive: true,
            Esr_CreatedBy: userId,
          },
          { transaction }
        );

        await generateRosterSchedule({
          rosterId: tail.Esr_roster_id,
          employeeId,
          shiftId: currentShift.Sm_shift_id,
          fromDate: tailFrom,
          generationEndDate: to || addDays(tailFrom, OPEN_ENDED_DAYS),
          userId,
          transaction,
        });
      }
    } else if (hasNext) {
      // The override is the first day, so move the start forward
      await removeRosterDays({ rosterId, from, to: date, transaction });
      await assignment.update(
        { Esr_from_date: addDays(date, 1), Esr_UpdatedBy: userId },
        { transaction }
      );
    } else {
      // The roster covered only this date, so retire it
      await removeRosterDays({ rosterId, from: date, to: date, transaction });
      await assignment.update(
        { Esr_IsActive: false, Esr_UpdatedBy: userId },
        { transaction }
      );
    }

    // Single-day roster for the override
    const single = await EmployeeShiftRoster.create(
      {
        Esr_pr_id: employeeId,
        Esr_shift_id: shift_id,
        Esr_from_date: date,
        Esr_to_date: date,
        Esr_assignment_type: "MANUAL",
        Esr_IsActive: true,
        Esr_CreatedBy: userId,
      },
      { transaction }
    );

    await generateRosterSchedule({
      rosterId: single.Esr_roster_id,
      employeeId,
      shiftId: shift_id,
      fromDate: date,
      generationEndDate: date,
      userId,
      transaction,
    });

    await transaction.commit();

    return { changed: true, roster_id: single.Esr_roster_id };
  } catch (error) {
    if (!transaction.finished) await transaction.rollback();
    throw error;
  }
};

module.exports = {
  FAR_FUTURE,
  OPEN_ENDED_DAYS,
  httpError,
  getUserId,
  formatDate,
  normalizeDate,
  toDateString,
  isValidDateString,
  addDays,
  getMonday,
  getISOWeekInfo,
  getDayName,
  getMonthWeekInfo,
  getISTToday,
  isValidTime,
  timeToMinutes,
  assertDateEditable,
  getPagination,
  buildPaginationResponse,
  deleteWeekIfEmpty,
  removeRosterDays,
  getRosterDayTypes,
  generateRosterSchedule,
  findOverlappingRosters,
  findRosterOnDate,
  overrideShiftForDate,
};