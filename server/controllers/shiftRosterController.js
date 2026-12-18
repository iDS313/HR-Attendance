
const db = require("../models");
const { Op, QueryTypes } = require("sequelize");
const sequelize = db.sequelize;
const {
  EmployeeShiftRoster,
  EmployeeShiftRosterWeek,
  EmployeeShiftRosterDays,
  ShiftMaster,
  ShiftMasterDays,
  Holiday,
  Personal,
} = db;

// =====================================================
// MODEL VALIDATION
// =====================================================

const validateModels = () => {
  const requiredModels = {
    EmployeeShiftRoster,
    EmployeeShiftRosterWeek,
    EmployeeShiftRosterDays,
    ShiftMaster,
    ShiftMasterDays,
    Holiday,
    Personal,
  };

  const missingModels = Object.entries(requiredModels)
    .filter(([, model]) => !model || typeof model.findOne !== "function")
    .map(([name]) => name);

  if (missingModels.length) {
    throw new Error(
      `Missing or incorrectly registered Sequelize models: ${missingModels.join(", ")}. Check models/index.js.`
    );
  }
};

const getRosterDayTypes = async ({
  shiftId,
  fromDate,
  toDate,
  transaction,
}) => {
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

  const attendanceStatusByWeekday = new Map(
    configuredDays.map((day) => [
      Number(day.Smd_day_of_week),
      Number(day.Smd_attendance_status_id),
    ])
  );
  const holidayDates = new Set(
    holidays.map((holiday) => normalizeDate(holiday.holiday_date))
  );

  if (!attendanceStatusByWeekday.size) {
    throw new Error("No active working days are configured for this shift.");
  }

  return (date) => {
    if (holidayDates.has(date)) return "HOLIDAY";

    const weekday = new Date(`${date}T00:00:00.000Z`).getUTCDay();
    const attendanceStatusId = attendanceStatusByWeekday.get(weekday);
    if (attendanceStatusId === 7 || attendanceStatusId === undefined) {
      return "WEEK_OFF";
    }

    return "WORKING";
  };
};

// =====================================================
// COMMON HELPERS
// =====================================================

const getUserId = (req) => {
  return (
    req.user?.pr_id ||
    req.user?.user_id ||
    req.user?.id ||
    null
  );
};

const formatDate = (date) => {
  return date.toISOString().slice(0, 10);
};

const normalizeDate = (value) => {
  if (
    value === undefined ||
    value === null ||
    value === ""
  ) {
    return null;
  }

  if (typeof value === "string") {
    const dateOnly = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);

    if (dateOnly) {
      const year = Number(dateOnly[1]);
      const month = Number(dateOnly[2]);
      const day = Number(dateOnly[3]);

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

  const date =
    value instanceof Date
      ? value
      : new Date(value);

  if (Number.isNaN(date.getTime())) {
    return null;
  }

  return formatDate(date);
};

const isValidDateString = (value) => {
  return normalizeDate(value) !== null;
};

const addDays = (date, days) => {
  const result = new Date(`${date}T00:00:00.000Z`);
  result.setUTCDate(result.getUTCDate() + days);
  return formatDate(result);
};

const getMonday = (date) => {
  const d = new Date(`${date}T00:00:00.000Z`);
  const day = d.getUTCDay();

  d.setUTCDate(
    d.getUTCDate() - (day === 0 ? 6 : day - 1)
  );

  return formatDate(d);
};

const getISOWeekInfo = (date) => {
  const d = new Date(`${date}T00:00:00.000Z`);

  d.setUTCDate(
    d.getUTCDate() + 4 - (d.getUTCDay() || 7)
  );

  const year = d.getUTCFullYear();
  const yearStart = new Date(Date.UTC(year, 0, 1));

  const weekNumber = Math.ceil(
    (((d - yearStart) / 86400000) + 1) / 7
  );

  return {
    weekNumber,
    weekYear: year,
  };
};

const getDayName = (date) => {
  return new Date(`${date}T00:00:00.000Z`)
    .toLocaleDateString("en-US", {
      weekday: "long",
      timeZone: "UTC",
    });
};

const getMonthWeekInfo = (dateValue) => {
  const date = normalizeDate(dateValue);
  const [year, month, day] = date.split("-").map(Number);
  const firstOfMonth = new Date(Date.UTC(year, month - 1, 1));
  const mondayOffset = (firstOfMonth.getUTCDay() + 6) % 7;
  const weekOfMonth = Math.floor((day - 1 + mondayOffset) / 7) + 1;
  const weekStartDate = getMonday(date);
  const weekEndDate = addDays(weekStartDate, 6);
  return {
    week_of_month: weekOfMonth,
    week_of_month_label: `${weekOfMonth} of ${month}-${year}`,
    week_start_date: weekStartDate,
    week_end_date: weekEndDate,
  };
};

const getPreviousDate = (dateString) => {
  return addDays(dateString, -1);
};

// =====================================================
// PAGINATION
// =====================================================

const getPagination = (req) => {
  const pageValue =
    req.query.page !== undefined
      ? req.query.page
      : req.query.Page;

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
    return {
      isPaginated: false,
      page: null,
      perPage: null,
      offset: null,
      limit: null,
    };
  }

  const page = Math.max(
    parseInt(pageValue, 10) || 1,
    1
  );

  const perPage = Math.max(
    parseInt(perPageValue, 10) || 10,
    1
  );

  return {
    isPaginated: true,
    page,
    perPage,
    offset: (page - 1) * perPage,
    limit: perPage,
  };
};

const buildPaginationResponse = (
  rows,
  count,
  pagination
) => {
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
    totalPages:
      count === 0
        ? 0
        : Math.ceil(count / pagination.perPage),
  };
};

// =====================================================
// EMPLOYEE AND SHIFT DETAILS
// =====================================================

const getEmployeeDetails = async (records) => {
  const isArray = Array.isArray(records);

  const rows = isArray
    ? records
    : records
    ? [records]
    : [];

  if (!rows.length) {
    return isArray ? [] : null;
  }

  const plainRows = rows.map((item) =>
    item?.toJSON ? item.toJSON() : item
  );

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
        where: {
          pr_id: {
            [Op.in]: employeeIds,
          },
        },
        attributes: [
          "pr_id",
          "pr_first_name",
          "pr_last_name",
          "pr_email",
        ],
        raw: true,
      })
    : [];

  const shifts = shiftIds.length
    ? await ShiftMaster.findAll({
        where: {
          Sm_shift_id: {
            [Op.in]: shiftIds,
          },
        },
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
    employees.map((employee) => [
      Number(employee.pr_id),
      employee,
    ])
  );

  const shiftMap = new Map(
    shifts.map((shift) => [
      Number(shift.Sm_shift_id),
      shift,
    ])
  );

  const result = plainRows.map((plain) => ({
    ...plain,

    EmployeeDetails:
      employeeMap.get(Number(plain.Esr_pr_id)) || null,

    ShiftDetails:
      plain.Esr_shift_id !== null &&
      plain.Esr_shift_id !== undefined
        ? shiftMap.get(Number(plain.Esr_shift_id)) || null
        : null,
  }));

  return isArray ? result : result[0];
};

// =====================================================
// SHIFT BREAKS
// =====================================================

const getShiftBreaks = async (
  shiftId,
  transaction = null
) => {
  const options = {
    replacements: {
      shiftId,
    },
    type: QueryTypes.SELECT,
  };

  if (transaction) {
    options.transaction = transaction;
  }

  return db.sequelize.query(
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
// GENERATE WEEKLY AND DAILY RECORDS
// =====================================================

const generateRosterSchedule = async ({
  rosterId,
  employeeId,
  shiftId,
  fromDate,
  generationEndDate,
  userId,
  transaction,
}) => {
  validateModels();

  const weeklyMap = new Map();

  let currentDate = fromDate;

  // Create unique week entries.
  while (currentDate <= generationEndDate) {
    const weekStart = getMonday(currentDate);

    if (!weeklyMap.has(weekStart)) {
      const weekEnd = addDays(weekStart, 6);
      const weekInfo = getISOWeekInfo(weekStart);

      weeklyMap.set(weekStart, {
        esrw_roster_id: rosterId,
        esrw_week_number: weekInfo.weekNumber,
        esrw_week_year: weekInfo.weekYear,
        esrw_week_start_date: weekStart,
        esrw_week_end_date: weekEnd,
        esrw_createdby: userId,
      });
    }

    currentDate = addDays(currentDate, 1);
  }

  const weeklyRecords = Array.from(weeklyMap.values());

  if (!weeklyRecords.length) {
    throw new Error("No weekly records generated.");
  }

  // Insert weeks.
  const createdWeeks =
    await EmployeeShiftRosterWeek.bulkCreate(
      weeklyRecords,
      {
        transaction,
        returning: true,
      }
    );

  // Map Monday date to generated week ID.
  const weekIdMap = new Map();

  createdWeeks.forEach((week) => {
    const weekStart = normalizeDate(
      week.esrw_week_start_date
    );

    weekIdMap.set(
      weekStart,
      week.esrw_id
    );
  });

  // Generate daily records.
  const dailyRecords = [];
  const getDayType = await getRosterDayTypes({
    shiftId,
    fromDate,
    toDate: generationEndDate,
    transaction,
  });

  currentDate = fromDate;

  while (currentDate <= generationEndDate) {
    const weekStart = getMonday(currentDate);
    const weekId = weekIdMap.get(weekStart);

    if (!weekId) {
      throw new Error(
        `Week ID not found for date ${currentDate}.`
      );
    }

    const dayType = getDayType(currentDate);

    dailyRecords.push({
      esrd_roster_id: rosterId,
      esrd_week_id: weekId,
      esrd_pr_id: employeeId,
      esrd_shift_id: shiftId,
      esrd_date: currentDate,
      esrd_day_name: getDayName(currentDate),
      esrd_day_type: dayType,
      esrd_isact: true,
      esrd_createdby: userId,
    });

    currentDate = addDays(currentDate, 1);
  }

  // Insert days.
  const createdDays =
    await EmployeeShiftRosterDays.bulkCreate(
      dailyRecords,
      {
        transaction,
        returning: true,
      }
    );

  return {
    createdWeeks,
    createdDays,
  };
};

// =====================================================
// ASSIGN SHIFT
// =====================================================


exports.assignShift = async (req, res) => {
  const transaction = await sequelize.transaction();

  try {
    const userId = getUserId(req);

    if (!userId) {
      throw new Error(
        "Logged-in user ID not found. Please check authentication middleware."
      );
    }

    const body = req.body || {};
    const pr_id =
      body.pr_id ?? body.employee_id ?? body.employeeId ?? body.Esr_pr_id;
    const shift_id = body.shift_id ?? body.shiftId ?? body.Esr_shift_id;
    const from_date =
      body.from_date ?? body.fromDate ?? body.Esr_from_date;
    const to_date = body.to_date ?? body.toDate ?? body.Esr_to_date;
    const requestedAssignmentType =
      body.assignment_type ??
      body.assignmentType ??
      body.Esr_assignment_type ??
      "MANUAL";
    const assignment_type = String(requestedAssignmentType).toUpperCase();

    // ==========================================
    // VALIDATION
    // ==========================================

    if (!pr_id || !shift_id || !from_date) {
      const error = new Error(
        "Required fields: pr_id (or employee_id/Esr_pr_id), shift_id (or Esr_shift_id), and from_date (or Esr_from_date, YYYY-MM-DD)."
      );
      error.status = 400;
      throw error;
    }

    if (!isValidDateString(from_date)) {
      throw new Error("Invalid from_date format. Use YYYY-MM-DD.");
    }

    if (to_date && !isValidDateString(to_date)) {
      throw new Error("Invalid to_date format. Use YYYY-MM-DD.");
    }

    if (to_date && to_date < from_date) {
      throw new Error("to_date cannot be before from_date.");
    }

    if (!["MASTER", "MANUAL"].includes(assignment_type)) {
      const error = new Error(
        "assignment_type must be MASTER or MANUAL."
      );
      error.status = 400;
      throw error;
    }

    // ==========================================
    // CHECK MODELS
    // ==========================================

    if (
      !EmployeeShiftRoster ||
      !EmployeeShiftRosterWeek ||
      !EmployeeShiftRosterDays ||
      !ShiftMaster ||
      !ShiftMasterDays ||
      !Holiday ||
      !Personal
    ) {
      throw new Error("Required shift roster models are not registered.");
    }

    // ==========================================
    // CHECK EMPLOYEE
    // ==========================================

    const employee = await Personal.findOne({
      where: {
        pr_id: pr_id,
      },
      transaction,
    });

    if (!employee) {
      throw new Error("Employee not found.");
    }

    // ==========================================
    // CHECK SHIFT
    // ==========================================

    const shift = await ShiftMaster.findOne({
      where: {
        Sm_shift_id: shift_id,
      },
      transaction,
    });

    if (!shift) {
      throw new Error("Shift not found.");
    }

    // ==========================================
    // PREPARE DATE RANGE
    // ==========================================

    const effectiveTo = to_date || addDays(from_date, 89);

    // ==========================================
    // CREATE PARENT ROSTER
    // ==========================================

    const roster = await EmployeeShiftRoster.create(
      {
        Esr_pr_id: pr_id,
        Esr_shift_id: shift_id,
        Esr_from_date: from_date,
        Esr_to_date: to_date || null,
        Esr_assignment_type: assignment_type,
        Esr_createdat: new Date(),
        Esr_createdby: userId,
        Esr_IsActive: true,
      },
      { transaction }
    );

    const rosterId = roster.esr_roster_id || roster.Esr_roster_id;

    if (!rosterId) {
      throw new Error("Roster ID was not generated.");
    }

    // ==========================================
    // GENERATE WEEK RECORDS
    // ==========================================

    const weekMap = new Map();
    const weekRecords = [];

    let currentDate = from_date;

    while (currentDate <= effectiveTo) {
      const weekInfo = getISOWeekInfo(currentDate);
      const weekStart = getMonday(currentDate);
      const weekEnd = addDays(weekStart, 6);

      const mapKey = weekStart;

      if (!weekMap.has(mapKey)) {
        const weekRecord = {
          esrw_roster_id: rosterId,
          esrw_week_number: weekInfo.weekNumber,
          esrw_week_year: weekInfo.weekYear,
          esrw_week_start_date: weekStart,
          esrw_week_end_date: weekEnd,
          esrw_createdat: new Date(),
          esrw_createdby: userId,
        };

        weekRecords.push(weekRecord);
        weekMap.set(mapKey, weekRecord);
      }

      currentDate = addDays(currentDate, 1);
    }

    const createdWeeks = await EmployeeShiftRosterWeek.bulkCreate(
      weekRecords,
      {
        transaction,
        returning: true,
      }
    );

    // ==========================================
    // MAP WEEK START DATE TO WEEK ID
    // ==========================================

    const weekIdMap = new Map();

    createdWeeks.forEach((week) => {
      weekIdMap.set(
        normalizeDate(week.esrw_week_start_date),
        week.esrw_id
      );
    });

    // ==========================================
    // GENERATE DAILY RECORDS
    // ==========================================

    const dayRecords = [];
    const getDayType = await getRosterDayTypes({
      shiftId: shift_id,
      fromDate: from_date,
      toDate: effectiveTo,
      transaction,
    });

    currentDate = from_date;

    while (currentDate <= effectiveTo) {
      const weekStart = getMonday(currentDate);
      const weekId = weekIdMap.get(normalizeDate(weekStart));

      if (!weekId) {
        throw new Error(
          `Week record not found for date ${currentDate}.`
        );
      }

      const dayType = getDayType(currentDate);

      dayRecords.push({
        esrd_roster_id: rosterId,
        esrd_week_id: weekId,
        esrd_pr_id: pr_id,
        esrd_shift_id: shift_id,
        esrd_date: currentDate,
        esrd_day_name: getDayName(currentDate),
        esrd_day_type: dayType,
        esrd_isact: true,
        esrd_createdat: new Date(),
        esrd_createdby: userId,
      });

      currentDate = addDays(currentDate, 1);
    }

    // ==========================================
    // INSERT DAILY RECORDS
    // ==========================================

    await EmployeeShiftRosterDays.bulkCreate(dayRecords, {
      transaction,
    });

    // ==========================================
    // COMMIT
    // ==========================================

    await transaction.commit();

    return res.status(201).json({
      success: true,
      message: "Shift assigned successfully.",
      data: {
        roster_id: rosterId,
        pr_id,
        shift_id,
        from_date,
        to_date: to_date || null,
        generated_until: effectiveTo,
        total_weeks: createdWeeks.length,
        total_days: dayRecords.length,
      },
    });
  } catch (error) {
    if (!transaction.finished) {
      await transaction.rollback();
    }

    console.error("Assign Shift Error:", error);

    return res.status(error.status || 500).json({
      success: false,
      message: "Failed to assign shift.",
      error: error.message,
    });
  }
};


// =====================================================
// GET ROSTER LIST
// =====================================================

exports.getRosterList = async (req, res) => {
  try {
    const pagination = getPagination(req);

    const {
      pr_id,
      shift_id,
      assignment_type,
      is_active,
      from_date,
      to_date,
    } = req.query;

    const where = {};

    if (pr_id) {
      where.Esr_pr_id = pr_id;
    }

    if (shift_id) {
      where.Esr_shift_id = shift_id;
    }

    if (assignment_type) {
      where.Esr_assignment_type = assignment_type;
    }

    if (is_active !== undefined && is_active !== "") {
      where.Esr_IsActive =
        is_active === "true" || is_active === "1";
    }

    if (from_date) {
      if (!isValidDateString(from_date)) {
        return res.status(400).json({
          success: false,
          message: "Invalid from_date. Use YYYY-MM-DD.",
        });
      }

      where.Esr_from_date = {
        [Op.gte]: normalizeDate(from_date),
      };
    }

    if (to_date) {
      if (!isValidDateString(to_date)) {
        return res.status(400).json({
          success: false,
          message: "Invalid to_date. Use YYYY-MM-DD.",
        });
      }

      where.Esr_to_date = {
        [Op.lte]: normalizeDate(to_date),
      };
    }

    const options = {
      where,
      order: [["Esr_roster_id", "DESC"]],
    };

    if (pagination.isPaginated) {
      options.limit = pagination.limit;
      options.offset = pagination.offset;
    }

    const result =
      await EmployeeShiftRoster.findAndCountAll(options);

    const records = await getEmployeeDetails(result.rows);

    return res.status(200).json({
      success: true,
      ...buildPaginationResponse(
        records,
        result.count,
        pagination
      ),
    });
  } catch (error) {
    console.error("getRosterList Error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch roster.",
      error: error.message,
    });
  }
};

// =====================================================
// DAY-WISE SHIFT ROSTER RECORDS
// =====================================================

exports.getRosterDays = async (req, res) => {
  try {
    const {
      pr_id,
      roster_id,
      shift_id,
      from_date,
      to_date,
      day_type,
      is_active,
    } = req.query;
    const pagination = getPagination(req);
    const where = {};

    if (pr_id) where.esrd_pr_id = pr_id;
    if (roster_id) where.esrd_roster_id = roster_id;
    if (shift_id) where.esrd_shift_id = shift_id;

    if (from_date && !isValidDateString(from_date)) {
      return res.status(400).json({
        success: false,
        message: "Invalid from_date. Use YYYY-MM-DD.",
      });
    }

    if (to_date && !isValidDateString(to_date)) {
      return res.status(400).json({
        success: false,
        message: "Invalid to_date. Use YYYY-MM-DD.",
      });
    }

    if (from_date && to_date && from_date > to_date) {
      return res.status(400).json({
        success: false,
        message: "from_date cannot be later than to_date.",
      });
    }

    if (from_date || to_date) {
      where.esrd_date = {};
      if (from_date) where.esrd_date[Op.gte] = from_date;
      if (to_date) where.esrd_date[Op.lte] = to_date;
    }

    if (day_type) {
      const normalizedDayType = String(day_type).toUpperCase();
      if (!["WORKING", "WEEK_OFF", "HOLIDAY"].includes(normalizedDayType)) {
        return res.status(400).json({
          success: false,
          message: "day_type must be WORKING, WEEK_OFF, or HOLIDAY.",
        });
      }
      where.esrd_day_type = normalizedDayType;
    }

    if (is_active !== undefined && is_active !== "") {
      if (!["true", "false", "1", "0"].includes(String(is_active).toLowerCase())) {
        return res.status(400).json({
          success: false,
          message: "is_active must be true, false, 1, or 0.",
        });
      }
      where.esrd_isact = ["true", "1"].includes(String(is_active).toLowerCase());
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
    return res.status(500).json({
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
      return res.status(400).json({
        success: false,
        message: "day_id must be a positive integer.",
      });
    }

    const body = req.body || {};
    const allowedFields = [
      "esrd_shift_id",
      "esrd_date",
      "esrd_day_type",
      "esrd_isact",
    ];
    const providedFields = allowedFields.filter((field) =>
      Object.prototype.hasOwnProperty.call(body, field)
    );

    if (!providedFields.length) {
      return res.status(400).json({
        success: false,
        message:
          "Provide at least one of esrd_shift_id, esrd_date, esrd_day_type, or esrd_isact.",
      });
    }

    transaction = await sequelize.transaction();
    const day = await EmployeeShiftRosterDays.findByPk(dayId, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });

    if (!day) {
      await transaction.rollback();
      return res.status(404).json({
        success: false,
        message: "Roster day record not found.",
      });
    }

    const updates = {};

    if (Object.prototype.hasOwnProperty.call(body, "esrd_shift_id")) {
      if (body.esrd_shift_id === null || body.esrd_shift_id === "") {
        updates.esrd_shift_id = null;
      } else {
        const shiftId = Number(body.esrd_shift_id);
        if (!Number.isInteger(shiftId) || shiftId < 1) {
          await transaction.rollback();
          return res.status(400).json({
            success: false,
            message: "esrd_shift_id must be a positive integer or null.",
          });
        }

        const shift = await ShiftMaster.findByPk(shiftId, { transaction });
        if (!shift) {
          await transaction.rollback();
          return res.status(404).json({
            success: false,
            message: "Shift not found.",
          });
        }
        updates.esrd_shift_id = shiftId;
      }
    }

    if (Object.prototype.hasOwnProperty.call(body, "esrd_day_type")) {
      const dayType = String(body.esrd_day_type).toUpperCase();
      if (!["WORKING", "WEEK_OFF", "HOLIDAY"].includes(dayType)) {
        await transaction.rollback();
        return res.status(400).json({
          success: false,
          message: "esrd_day_type must be WORKING, WEEK_OFF, or HOLIDAY.",
        });
      }
      updates.esrd_day_type = dayType;
    }

    if (Object.prototype.hasOwnProperty.call(body, "esrd_isact")) {
      const value = String(body.esrd_isact).toLowerCase();
      if (!["true", "false", "1", "0"].includes(value)) {
        await transaction.rollback();
        return res.status(400).json({
          success: false,
          message: "esrd_isact must be true, false, 1, or 0.",
        });
      }
      updates.esrd_isact = ["true", "1"].includes(value);
    }

    if (Object.prototype.hasOwnProperty.call(body, "esrd_date")) {
      if (!isValidDateString(body.esrd_date)) {
        await transaction.rollback();
        return res.status(400).json({
          success: false,
          message: "Invalid esrd_date. Use YYYY-MM-DD.",
        });
      }

      const newDate = normalizeDate(body.esrd_date);
      const roster = await EmployeeShiftRoster.findByPk(day.esrd_roster_id, {
        transaction,
      });

      if (!roster) {
        await transaction.rollback();
        return res.status(409).json({
          success: false,
          message: "The roster associated with this day record was not found.",
        });
      }

      const rosterFrom = normalizeDate(roster.Esr_from_date);
      const rosterTo = roster.Esr_to_date
        ? normalizeDate(roster.Esr_to_date)
        : null;
      if (newDate < rosterFrom || (rosterTo && newDate > rosterTo)) {
        await transaction.rollback();
        return res.status(400).json({
          success: false,
          message: "esrd_date must be within the roster date range.",
        });
      }

      const week = await EmployeeShiftRosterWeek.findOne({
        where: {
          esrw_roster_id: day.esrd_roster_id,
          esrw_week_start_date: getMonday(newDate),
        },
        transaction,
      });

      if (!week) {
        await transaction.rollback();
        return res.status(409).json({
          success: false,
          message: "No stored roster week exists for the new esrd_date.",
        });
      }

      updates.esrd_date = newDate;
      updates.esrd_day_name = getDayName(newDate);
      updates.esrd_week_id = week.esrw_id;
    }

    updates.esrd_updatedat = new Date();
    updates.esrd_updatedby = getUserId(req);
    await day.update(updates, { transaction });
    await transaction.commit();

    return res.status(200).json({
      success: true,
      message: "Roster day record updated successfully.",
      data: day.toJSON(),
    });
  } catch (error) {
    if (transaction && !transaction.finished) {
      await transaction.rollback();
    }
    console.error("updateRosterDay Error:", error);
    return res.status(500).json({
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
      return res.status(400).json({
        success: false,
        message: "day_id must be a positive integer.",
      });
    }

    transaction = await sequelize.transaction();
    const day = await EmployeeShiftRosterDays.findByPk(dayId, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });

    if (!day) {
      await transaction.rollback();
      return res.status(404).json({
        success: false,
        message: "Roster day record not found.",
      });
    }

    const deletedRecord = day.toJSON();
    await day.destroy({ transaction });
    await transaction.commit();

    return res.status(200).json({
      success: true,
      message: "Roster day record deleted successfully.",
      data: deletedRecord,
    });
  } catch (error) {
    if (transaction && !transaction.finished) {
      await transaction.rollback();
    }
    console.error("deleteRosterDay Error:", error);
    return res.status(500).json({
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

    if (!pr_id) {
      return res.status(400).json({
        success: false,
        message: "pr_id is required.",
      });
    }

    const pagination = getPagination(req);

    const options = {
      where: {
        Esr_pr_id: pr_id,
      },
      order: [["Esr_roster_id", "DESC"]],
    };

    if (pagination.isPaginated) {
      options.limit = pagination.limit;
      options.offset = pagination.offset;
    }

    const result =
      await EmployeeShiftRoster.findAndCountAll(options);

    const records = await getEmployeeDetails(result.rows);

    return res.status(200).json({
      success: true,
      ...buildPaginationResponse(
        records,
        result.count,
        pagination
      ),
    });
  } catch (error) {
    console.error("getEmployeeShiftHistory Error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch employee shift history.",
      error: error.message,
    });
  }
};

// =====================================================
// CURRENT EMPLOYEE SHIFT
// =====================================================

exports.getCurrentEmployeeShift = async (req, res) => {
  try {
    const { pr_id } = req.params;

    if (!pr_id) {
      return res.status(400).json({
        success: false,
        message: "pr_id is required.",
      });
    }

    const today = new Date().toISOString().split("T")[0];

    const roster = await EmployeeShiftRoster.findOne({
      where: {
        Esr_pr_id: pr_id,
        Esr_IsActive: true,
        Esr_from_date: {
          [Op.lte]: today,
        },
        [Op.or]: [
          { Esr_to_date: null },
          {
            Esr_to_date: {
              [Op.gte]: today,
            },
          },
        ],
      },
      order: [["Esr_roster_id", "DESC"]],
    });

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
      data: {
        ...result,
        Breaks: breaks,
      },
    });
  } catch (error) {
    console.error("getCurrentEmployeeShift Error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch current employee shift.",
      error: error.message,
    });
  }
};

// =====================================================
// EMPLOYEE SHIFT BY DATE
// =====================================================

exports.getEmployeeShiftByDate = async (req, res) => {
  try {
    const {
      pr_id,
      date,
    } = req.params;

    if (!pr_id || !date) {
      return res.status(400).json({
        success: false,
        message: "pr_id and date are required.",
      });
    }

    if (!isValidDateString(date)) {
      return res.status(400).json({
        success: false,
        message: "Invalid date. Use YYYY-MM-DD.",
      });
    }

    const selectedDate = normalizeDate(date);

    const roster = await EmployeeShiftRoster.findOne({
      where: {
        Esr_pr_id: pr_id,
        Esr_IsActive: true,
        Esr_from_date: {
          [Op.lte]: selectedDate,
        },
        [Op.or]: [
          { Esr_to_date: null },
          {
            Esr_to_date: {
              [Op.gte]: selectedDate,
            },
          },
        ],
      },
      order: [["Esr_roster_id", "DESC"]],
    });

    if (!roster) {
      return res.status(404).json({
        success: false,
        message:
          "No shift assigned to employee for selected date.",
      });
    }

    const result = await getEmployeeDetails(roster);

    const breaks = await getShiftBreaks(roster.Esr_shift_id);

    return res.status(200).json({
      success: true,
      data: {
        ...result,
        Breaks: breaks,
      },
    });
  } catch (error) {
    console.error("getEmployeeShiftByDate Error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch employee shift for date.",
      error: error.message,
    });
  }
};

// =====================================================
// CHANGE EMPLOYEE SHIFT
// =====================================================

exports.changeEmployeeShift = async (req, res) => {
  let transaction;

  try {
    validateModels();

    transaction = await db.sequelize.transaction();

    const userId = getUserId(req);
    const { roster_id } = req.params;

    const {
      Esr_shift_id,
      Esr_from_date,
      Esr_to_date = null,
      Esr_assignment_type = "MANUAL",
    } = req.body;

    if (!Esr_shift_id || !Esr_from_date) {
      await transaction.rollback();

      return res.status(400).json({
        success: false,
        message: "Esr_shift_id and Esr_from_date are required.",
      });
    }

    if (!isValidDateString(Esr_from_date)) {
      await transaction.rollback();

      return res.status(400).json({
        success: false,
        message: "Invalid Esr_from_date. Use YYYY-MM-DD.",
      });
    }

    const newFromDate = normalizeDate(Esr_from_date);

    let newToDate = null;

    if (
      Esr_to_date !== null &&
      Esr_to_date !== undefined &&
      Esr_to_date !== ""
    ) {
      if (!isValidDateString(Esr_to_date)) {
        await transaction.rollback();

        return res.status(400).json({
          success: false,
          message: "Invalid Esr_to_date. Use YYYY-MM-DD.",
        });
      }

      newToDate = normalizeDate(Esr_to_date);

      if (newToDate < newFromDate) {
        await transaction.rollback();

        return res.status(400).json({
          success: false,
          message:
            "Esr_to_date cannot be earlier than Esr_from_date.",
        });
      }
    }

    if (!["MASTER", "MANUAL"].includes(Esr_assignment_type)) {
      await transaction.rollback();

      return res.status(400).json({
        success: false,
        message: "Esr_assignment_type must be MASTER or MANUAL.",
      });
    }

    const oldRoster = await EmployeeShiftRoster.findByPk(
      roster_id,
      {
        transaction,
        lock: transaction.LOCK.UPDATE,
      }
    );

    if (!oldRoster) {
      await transaction.rollback();

      return res.status(404).json({
        success: false,
        message: "Roster record not found.",
      });
    }

    const shift = await ShiftMaster.findOne({
      where: {
        Sm_shift_id: Esr_shift_id,
        Sm_IsActive: true,
      },
      transaction,
    });

    if (!shift) {
      await transaction.rollback();

      return res.status(404).json({
        success: false,
        message: "New active shift not found.",
      });
    }

    const oldFromDate = normalizeDate(oldRoster.Esr_from_date);

    if (oldFromDate && newFromDate <= oldFromDate) {
      await transaction.rollback();

      return res.status(400).json({
        success: false,
        message:
          "New shift effective date must be after the existing roster start date.",
      });
    }

    const previousDate = getPreviousDate(newFromDate);

    if (oldFromDate && previousDate < oldFromDate) {
      await transaction.rollback();

      return res.status(400).json({
        success: false,
        message: "New shift effective date is invalid.",
      });
    }

    const otherActiveRosters =
      await EmployeeShiftRoster.findAll({
        where: {
          Esr_pr_id: oldRoster.Esr_pr_id,
          Esr_IsActive: true,
          Esr_roster_id: {
            [Op.ne]: roster_id,
          },
        },
        transaction,
      });

    const hasOverlap = otherActiveRosters.some((roster) => {
      const existingFrom = normalizeDate(roster.Esr_from_date);

      const existingTo = roster.Esr_to_date
        ? normalizeDate(roster.Esr_to_date)
        : null;

      if (!existingFrom) {
        return false;
      }

      return (
        (!existingTo || newFromDate <= existingTo) &&
        (!newToDate || newToDate >= existingFrom)
      );
    });

    if (hasOverlap) {
      await transaction.rollback();

      return res.status(409).json({
        success: false,
        message:
          "Employee already has another active shift roster for the selected date range.",
      });
    }

    // Close old roster.
    await oldRoster.update(
      {
        Esr_to_date: previousDate,
        Esr_IsActive: false,
        Esr_UpdatedBy: userId,
      },
      { transaction }
    );

    // Create new roster.
    const newRoster = await EmployeeShiftRoster.create(
      {
        Esr_pr_id: oldRoster.Esr_pr_id,
        Esr_shift_id,
        Esr_from_date: newFromDate,
        Esr_to_date: newToDate,
        Esr_assignment_type,
        Esr_CreatedBy: userId,
        Esr_IsActive: true,
      },
      { transaction }
    );

    // Generate the new roster schedule.
    const generationEndDate =
      newToDate || addDays(newFromDate, 89);

    const totalDays =
      Math.floor(
        (
          new Date(`${generationEndDate}T00:00:00.000Z`) -
          new Date(`${newFromDate}T00:00:00.000Z`)
        ) / 86400000
      ) + 1;

    if (totalDays > 365) {
      throw new Error(
        "Maximum 365 days of shift roster can be generated at a time."
      );
    }

    const {
      createdWeeks,
      createdDays,
    } = await generateRosterSchedule({
      rosterId: newRoster.Esr_roster_id,
      employeeId: oldRoster.Esr_pr_id,
      shiftId: Esr_shift_id,
      fromDate: newFromDate,
      generationEndDate,
      userId,
      transaction,
    });

    const breaks = await getShiftBreaks(
      Esr_shift_id,
      transaction
    );

    await transaction.commit();

    const result = await getEmployeeDetails(newRoster);

    return res.status(200).json({
      success: true,
      message:
        "Employee shift changed successfully.",

      data: {
        ...result,
        roster_id: newRoster.Esr_roster_id,
        total_weeks: createdWeeks.length,
        total_days: createdDays.length,
        effective_from: newFromDate,
        effective_to: newToDate,
        generated_until: generationEndDate,
        Weeks: createdWeeks,
        Days: createdDays,
        Breaks: breaks,
      },
    });
  } catch (error) {
    if (transaction && !transaction.finished) {
      await transaction.rollback();
    }

    console.error("changeEmployeeShift Error:", error);

    return res.status(500).json({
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
    transaction = await db.sequelize.transaction();

    const userId = getUserId(req);
    const { roster_id } = req.params;
    const { Esr_to_date } = req.body;

    const roster = await EmployeeShiftRoster.findByPk(
      roster_id,
      { transaction }
    );

    if (!roster) {
      await transaction.rollback();

      return res.status(404).json({
        success: false,
        message: "Roster record not found.",
      });
    }

    if (!roster.Esr_IsActive) {
      await transaction.rollback();

      return res.status(400).json({
        success: false,
        message: "Roster is already closed.",
      });
    }

    const closeDate = Esr_to_date
      ? normalizeDate(Esr_to_date)
      : new Date().toISOString().split("T")[0];

    if (!closeDate) {
      await transaction.rollback();

      return res.status(400).json({
        success: false,
        message: "Invalid Esr_to_date. Use YYYY-MM-DD.",
      });
    }

    const rosterFromDate = normalizeDate(roster.Esr_from_date);

    if (rosterFromDate && closeDate < rosterFromDate) {
      await transaction.rollback();

      return res.status(400).json({
        success: false,
        message:
          "Esr_to_date cannot be earlier than Esr_from_date.",
      });
    }

    await roster.update(
      {
        Esr_to_date: closeDate,
        Esr_IsActive: false,
        Esr_UpdatedBy: userId,
      },
      { transaction }
    );

    const updatedRoster =
      await EmployeeShiftRoster.findByPk(
        roster_id,
        { transaction }
      );

    await transaction.commit();

    const result = await getEmployeeDetails(updatedRoster);

    const breaks = await getShiftBreaks(
      updatedRoster.Esr_shift_id
    );

    return res.status(200).json({
      success: true,
      message: "Employee shift closed successfully.",
      data: {
        ...result,
        Breaks: breaks,
      },
    });
  } catch (error) {
    if (transaction && !transaction.finished) {
      await transaction.rollback();
    }

    console.error("closeEmployeeShift Error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to close employee shift.",
      error: error.message,
    });
  }
};

