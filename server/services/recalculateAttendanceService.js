const db = require("../models");
const { supersedeAndInsert } = require("./attendanceVersioning");

const STATUS_NAME = {
  PRESENT: "present",
  WORKING: "working",
  HALF_DAY: "half day",
  HOLIDAY: "holiday",
  WEEKLY_OFF: "weekly off",
  ABSENT: "absent",
  LEAVE: "leave",
  IRREGULAR_PUNCH: "irregular punch",
  UNPAID_LEAVE: "unpaid leave",
};

// First punch this many minutes BEFORE shift start, or last punch this many
// minutes AFTER shift end, makes the day's status "Irregular Punch".
const IRREGULAR_PUNCH_MINUTES = 100;

function createError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function normalizeTimestampString(value) {
  if (!value) {
    return null;
  }

  const str = String(value).trim();
  const match = str.match(
    /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/
  );

  if (!match) {
    throw createError(`Invalid timestamp value: ${str}`);
  }

  const [, y, mo, d, h, mi, s = "00"] = match;

  return `${y}-${mo}-${d} ${h}:${mi}:${s}`;
}

function timeStringToMinutes(value) {
  if (!value) {
    return null;
  }

  const parts = String(value).split(":").map(Number);

  return parts[0] * 60 + (parts[1] || 0);
}

function getMinutesFromTimestamp(value) {
  if (!value) {
    return null;
  }

  const normalized = normalizeTimestampString(value);
  const timePart = normalized.split(" ")[1];

  return timeStringToMinutes(timePart);
}

function createTimestampString(attendanceDate, hours, minutes, seconds = 0) {
  return (
    `${attendanceDate} ` +
    `${String(hours).padStart(2, "0")}:` +
    `${String(minutes).padStart(2, "0")}:` +
    `${String(seconds).padStart(2, "0")}`
  );
}

function secondsToTime(totalSeconds) {
  const safeSeconds = Math.max(0, Math.floor(totalSeconds));

  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const seconds = safeSeconds % 60;

  return [
    String(hours).padStart(2, "0"),
    String(minutes).padStart(2, "0"),
    String(seconds).padStart(2, "0"),
  ].join(":");
}

function timestampStringToEpochSeconds(value) {
  const normalized = normalizeTimestampString(value);
  const [datePart, timePart] = normalized.split(" ");
  const [y, mo, d] = datePart.split("-").map(Number);
  const [h, mi, s] = timePart.split(":").map(Number);

  return Date.UTC(y, mo - 1, d, h, mi, s) / 1000;
}

function calculateTotalHours(punchIn, punchOut) {
  if (!punchIn || !punchOut) {
    return "00:00:00";
  }

  const diff =
    timestampStringToEpochSeconds(punchOut) -
    timestampStringToEpochSeconds(punchIn);

  if (diff <= 0) {
    return "00:00:00";
  }

  return secondsToTime(diff);
}

function serializeAttendance(row) {
  if (!row) {
    return null;
  }

  return row.toJSON ? row.toJSON() : { ...row };
}

/**
 * Loads (and locks) the CURRENT daily / weekly / monthly row of the day.
 * The models' defaultScope ({ where: { is_current: true } }) makes findOne
 * return the current version only, never a superseded one.
 */
async function getBaseAttendance(empId, attendanceDate, transaction) {
  // sequential on purpose: one transaction = one connection, and pg does not
  // allow several queries in flight on the same connection (Promise.all here
  // triggers a deprecation warning)
  const daily = await db.DailyAttendance.findOne({
    where: { emp_id: empId, attendance_date: attendanceDate },
    transaction,
    lock: transaction.LOCK.UPDATE,
  });

  const weekly = await db.WeeklyAttendance.findOne({
    where: { emp_id: empId, attendance_date: attendanceDate },
    transaction,
    lock: transaction.LOCK.UPDATE,
  });

  const monthly = await db.MonthlyAttendance.findOne({
    where: { emp_id: empId, attendance_date: attendanceDate },
    transaction,
    lock: transaction.LOCK.UPDATE,
  });

  const base =
    serializeAttendance(daily) ||
    serializeAttendance(weekly) ||
    serializeAttendance(monthly) ||
    {};

  return { base, daily, weekly, monthly };
}

function applyItemsToPunches(items, base) {
  let punchIn = base && base.punch_in ? normalizeTimestampString(base.punch_in) : null;
  let punchOut = base && base.punch_out ? normalizeTimestampString(base.punch_out) : null;
  let onDuty = false;

  for (const item of items) {
    const typeCode = String(item.ari_type_code || item.typeCode || "")
      .trim()
      .toUpperCase();

    const punchTime = item.ari_punch_time || item.punchTime || null;
    const parsedTime = punchTime ? normalizeTimestampString(punchTime) : null;

    if (typeCode === "PUNCH_IN") {
      if (!parsedTime) {
        throw createError("punchTime is required for PUNCH_IN");
      }

      punchIn = parsedTime;
    }

    if (typeCode === "PUNCH_OUT") {
      if (!parsedTime) {
        throw createError("punchTime is required for PUNCH_OUT");
      }

      punchOut = parsedTime;
    }

    if (typeCode === "ON_DUTY") {
      onDuty = true;

      if (parsedTime) {
        if (!punchIn) {
          punchIn = parsedTime;
        } else if (!punchOut) {
          punchOut = parsedTime;
        }
      }
    }
  }

  return { punchIn, punchOut, onDuty };
}

async function getActiveSetting(transaction) {
  const [rows] = await db.sequelize.query(
    `SELECT id, office_start_time, office_end_time, grace_period_minutes,
            half_day_after_minutes, early_go_minutes
     FROM public.attendance_settings
     WHERE is_active = TRUE
     ORDER BY id DESC
     LIMIT 1`,
    { transaction }
  );

  if (!rows || !rows.length) {
    throw createError("No active attendance settings configured");
  }

  return rows[0];
}

async function getDayRule(attendanceDate, setting, transaction) {
  const [y, mo, d] = attendanceDate.split("-").map(Number);
  const jsDow = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
  const isoDow = jsDow === 0 ? 7 : jsDow;

  const [rows] = await db.sequelize.query(
    `SELECT is_working_day, start_time, end_time, half_day_hours, full_day_hours
     FROM public.attendance_weekly_rules
     WHERE attendance_setting_id = :settingId
       AND day_of_week = :dayOfWeek
     LIMIT 1`,
    {
      replacements: { settingId: setting.id, dayOfWeek: isoDow },
      transaction,
    }
  );

  const rule = rows && rows.length ? rows[0] : null;

  return {
    is_working_day: rule ? Boolean(rule.is_working_day) : true,
    start_time: rule && rule.start_time ? rule.start_time : setting.office_start_time,
    end_time: rule && rule.end_time ? rule.end_time : setting.office_end_time,
    half_day_hours: rule ? rule.half_day_hours : null,
    full_day_hours: rule ? rule.full_day_hours : null,
    grace_period_minutes: setting.grace_period_minutes,
    half_day_after_minutes: setting.half_day_after_minutes,
    early_go_minutes: setting.early_go_minutes,
  };
}

async function getHoliday(attendanceDate, transaction) {
  return db.Holiday.findOne({
    where: {
      holiday_date: attendanceDate,
      is_active: true,
    },
    transaction,
  });
}

// Approved leave of the day, with its leave type code (LWP = unpaid leave).
async function getLeave(prId, attendanceDate, transaction) {
  const [rows] = await db.sequelize.query(
    `SELECT lr.lr_leave_request_id, lt.lt_leave_type_code
     FROM public.leave_requests lr
     LEFT JOIN public.leave_types lt
       ON lt.lt_leave_type_id = lr.lr_leave_type_id
     WHERE lr.lr_pr_id = :prId
       AND lr.lr_status_id = 2
       AND CAST(:day AS date) BETWEEN lr.lr_from_date AND lr.lr_to_date
     ORDER BY (UPPER(TRIM(lt.lt_leave_type_code)) = 'LWP') ASC,
              lr.lr_leave_request_id DESC
     LIMIT 1`,
    { replacements: { prId: Number(prId), day: attendanceDate }, transaction }
  );

  return rows && rows.length ? rows[0] : null;
}

async function getStatusIds(transaction) {
  const rows = await db.AttendanceStatus.findAll({
    where: { is_active: true },
    transaction,
  });

  const map = {};

  for (const row of rows) {
    const name = String(row.status_name || "").trim().toLowerCase();
    map[name] = row.id;
  }

  return {
    present: map[STATUS_NAME.PRESENT],
    working: map[STATUS_NAME.WORKING],
    half_day: map[STATUS_NAME.HALF_DAY],
    holiday: map[STATUS_NAME.HOLIDAY],
    weekly_off: map[STATUS_NAME.WEEKLY_OFF],
    absent: map[STATUS_NAME.ABSENT],
    leave: map[STATUS_NAME.LEAVE],
    irregular_punch: map[STATUS_NAME.IRREGULAR_PUNCH],
    unpaid_leave: map[STATUS_NAME.UNPAID_LEAVE],
  };
}

/**
 * Punch in / punch out / worked time of a regularized day, calculated the same
 * way as the attendance cron: the day's active punches plus the HR times,
 * double scans dropped, first punch = IN, last punch = OUT, unpaid shift
 * breaks deducted.
 * Keep in sync with the attendance engine.
 */
const PUNCH_DEBOUNCE_SECONDS = 60;

async function calculateSessions({
  prId, empId, attendanceDate, items, base, punchIn, punchOut, transaction,
}) {
  const has = (type) =>
    (items || []).some(
      (i) => String(i.ari_type_code || i.typeCode || "").trim().toUpperCase() === type
    );

  const hrIn = has("PUNCH_IN") ? punchIn : null;
  const hrOut = has("PUNCH_OUT") ? punchOut : null;
  const baseIn = base.punch_in ? normalizeTimestampString(base.punch_in) : null;
  const baseOut = base.punch_out ? normalizeTimestampString(base.punch_out) : null;

  // punches that HR replaced. A lone punch (no punch out yet) is NOT replaced
  // by a punch in: it is usually the real punch out.
  const replacedIn = hrIn && baseOut && baseIn !== hrIn ? baseIn : null;
  const replacedOut = hrOut && baseOut && baseOut !== hrOut ? baseOut : null;

  const [rows] = await db.sequelize.query(
    `
    WITH existing AS (
      SELECT punch_time AT TIME ZONE 'Asia/Kolkata' AS t
      FROM public.attendance_logs
      WHERE TRIM(emp_id) = :empId
        AND COALESCE(is_active, TRUE) = TRUE
        AND (punch_time AT TIME ZONE 'Asia/Kolkata')::date = CAST(:day AS date)
    ),
    raw AS (
      SELECT t FROM existing
      UNION SELECT CAST(:hrIn AS timestamp)
      UNION SELECT CAST(:hrOut AS timestamp)
    ),
    kept AS (
      SELECT t FROM raw
      WHERE t IS NOT NULL
        AND (CAST(:hrIn AS timestamp) IS NULL OR t >= CAST(:hrIn AS timestamp))
        AND (CAST(:hrOut AS timestamp) IS NULL OR t <= CAST(:hrOut AS timestamp))
    ),
    debounced AS (
      SELECT t FROM (SELECT t, LAG(t) OVER (ORDER BY t) AS prev FROM kept) x
      WHERE prev IS NULL OR t - prev >= :debounce * INTERVAL '1 second'
    ),
    /* first punch = IN, last punch = OUT (one punch only: no OUT).
       The old IN/OUT pairing is disabled:
           numbered AS (
             SELECT t, ROW_NUMBER() OVER (ORDER BY t) AS rn FROM debounced
           ),
           sessions AS (
             SELECT i.t AS s_in, o.t AS s_out
             FROM numbered i LEFT JOIN numbered o ON o.rn = i.rn + 1
             WHERE i.rn % 2 = 1
           ),
    */
    sessions AS (
      SELECT MIN(t) AS s_in, CASE WHEN COUNT(*) > 1 THEN MAX(t) END AS s_out
      FROM debounced
    ),
    shift AS (
      SELECT sm.sm_shift_id AS id
      FROM (
        SELECT esr_shift_id
        FROM public.employee_shift_roster
        WHERE esr_pr_id = :prId
          AND esr_isactive = TRUE
          AND esr_effective_from <= CAST(:day AS date)
          AND (esr_effective_to IS NULL OR esr_effective_to >= CAST(:day AS date))
        ORDER BY esr_effective_from DESC, esr_roster_id DESC
        LIMIT 1
      ) r
      JOIN public.shift_master sm
        ON sm.sm_shift_id = r.esr_shift_id AND sm.sm_isactive = TRUE
    )
    SELECT
      CAST(MIN(s_in) AS text) AS punch_in,
      CAST(MAX(s_out) AS text) AS punch_out,
      COALESCE(SUM(
        CASE WHEN s_out IS NULL THEN 0 ELSE GREATEST(0,
          EXTRACT(EPOCH FROM (s_out - s_in)) - COALESCE((
            SELECT SUM(GREATEST(0, EXTRACT(EPOCH FROM (
              LEAST(s_out, CAST(:day AS date) + b.smb_end_time)
              - GREATEST(s_in, CAST(:day AS date) + b.smb_start_time)))))
            FROM public.shift_master_breaks b
            JOIN shift ON shift.id = b.smb_shift_id
            WHERE COALESCE(b.smb_isactive, TRUE) = TRUE
              AND COALESCE(b.smb_is_paid, TRUE) = FALSE
          ), 0))
        END
      ), 0)::int AS worked_seconds
    FROM sessions
    `,
    {
      replacements: {
        prId: Number(prId), empId: String(empId).trim(), day: attendanceDate,
        hrIn, hrOut, replacedIn, replacedOut, debounce: PUNCH_DEBOUNCE_SECONDS,
      },
      transaction,
    }
  );

  return {
    punchIn: rows[0].punch_in || punchIn,
    punchOut: hrOut || rows[0].punch_out,
    workedSeconds: Number(rows[0].worked_seconds),
  };
}

// Shift start / end (minutes from midnight) of the employee on that day:
// roster -> active shift_master, else the office rule (dayRule).
async function getShiftWindow(prId, attendanceDate, dayRule, transaction) {
  const [rows] = await db.sequelize.query(
    `SELECT sm.sm_start_time AS start_time, sm.sm_end_time AS end_time
     FROM public.employee_shift_roster r
     JOIN public.shift_master sm
       ON sm.sm_shift_id = r.esr_shift_id AND sm.sm_isactive = TRUE
     WHERE r.esr_pr_id = :prId
       AND r.esr_isactive = TRUE
       AND r.esr_effective_from <= CAST(:day AS date)
       AND (r.esr_effective_to IS NULL OR r.esr_effective_to >= CAST(:day AS date))
     ORDER BY r.esr_effective_from DESC, r.esr_roster_id DESC
     LIMIT 1`,
    { replacements: { prId: Number(prId), day: attendanceDate }, transaction }
  );

  const row = rows && rows.length ? rows[0] : null;

  return {
    startMinutes: timeStringToMinutes(row && row.start_time ? row.start_time : dayRule.start_time),
    endMinutes: timeStringToMinutes(row && row.end_time ? row.end_time : dayRule.end_time),
  };
}

function computeAttendance({
  shiftWindow = null,
  workedSeconds = null,
  attendanceDate,
  punchIn,
  punchOut,
  onDuty,
  dayRule,
  holiday,
  leave,
  statusIds,
}) {
  const startMinutes = timeStringToMinutes(dayRule.start_time);
  const endMinutes = timeStringToMinutes(dayRule.end_time);

  const isNonWorking = Boolean(holiday) || !dayRule.is_working_day;

  const totalHours =
    workedSeconds === null
      ? calculateTotalHours(punchIn, punchOut)
      : secondsToTime(workedSeconds);

  const expectedHours = isNonWorking
    ? "00:00:00"
    : secondsToTime((endMinutes - startMinutes) * 60);

  let lateArrival = 0;
  let isLateArrived = false;

  if (punchIn && !isNonWorking) {
    const punchInMinutes = getMinutesFromTimestamp(punchIn);

    if (punchInMinutes > startMinutes) {
      lateArrival = punchInMinutes - startMinutes;
    }

    if (punchInMinutes > startMinutes + Number(dayRule.grace_period_minutes || 0)) {
      isLateArrived = true;
    }
  }

  let earlyGo = 0;
  let isEarlyGone = false;

  if (punchOut && !isNonWorking) {
    const punchOutMinutes = getMinutesFromTimestamp(punchOut);

    if (punchOutMinutes < endMinutes) {
      earlyGo = endMinutes - punchOutMinutes;
    }

    if (punchOutMinutes < endMinutes - Number(dayRule.early_go_minutes || 0)) {
      isEarlyGone = true;
    }
  }

  let statusId;

  if (holiday) {
    statusId = statusIds.holiday;
  } else if (!dayRule.is_working_day) {
    statusId = statusIds.weekly_off;
  } else if (leave) {
    // leave type code LWP = Unpaid Leave, any other leave = Leave
    const isLwp =
      String(leave.lt_leave_type_code || "").trim().toUpperCase() === "LWP";

    statusId = isLwp
      ? statusIds.unpaid_leave || statusIds.leave
      : statusIds.leave;
  } else if (onDuty) {
    statusId = statusIds.present;
  } else if (!punchIn) {
    statusId = statusIds.absent;
  } else if (
    // irregular punch: first punch > 100 min before shift start, or last punch
    // > 100 min after shift end (also with only a punch in)
    statusIds.irregular_punch &&
    shiftWindow &&
    (getMinutesFromTimestamp(punchIn) <
      shiftWindow.startMinutes - IRREGULAR_PUNCH_MINUTES ||
      (punchOut &&
        getMinutesFromTimestamp(punchOut) >
          shiftWindow.endMinutes + IRREGULAR_PUNCH_MINUTES))
  ) {
    statusId = statusIds.irregular_punch;
  } else if (
    getMinutesFromTimestamp(punchIn) >=
    startMinutes + Number(dayRule.half_day_after_minutes || 0)
  ) {
    statusId = statusIds.half_day;
  } else if (!punchOut) {
    statusId = statusIds.working;
  } else if (
    dayRule.half_day_hours &&
    (workedSeconds ??
      timestampStringToEpochSeconds(punchOut) -
        timestampStringToEpochSeconds(punchIn)) <
      Number(dayRule.half_day_hours) * 3600
  ) {
    statusId = statusIds.half_day;
  } else {
    statusId = statusIds.present;
  }

  return {
    punch_in: punchIn,
    punch_out: punchOut,
    total_hours: totalHours,
    expected_hours: expectedHours,
    late_arrival: lateArrival,
    is_late_arrived: isLateArrived,
    early_go: earlyGo,
    is_early_gone: isEarlyGone,
    status_id: statusId,
  };
}

/**
 * IN-PLACE upsert. Only used by applyPunchOnRaise() below.
 *
 * Approving a regularization does NOT use this any more: it inserts a new
 * version of the row instead (see recalculateAttendanceForRegularization and
 * services/attendanceVersioning.js).
 */
async function upsertAttendanceRow(Model, empId, attendanceDate, values, transaction) {
  const now = new Date();

  const existing = await Model.findOne({
    where: {
      emp_id: empId,
      attendance_date: attendanceDate,
    },
    transaction,
    lock: transaction.LOCK.UPDATE,
  });

  const payload = {
    emp_id: empId,
    attendance_date: attendanceDate,
    punch_in: values.punch_in || null,
    punch_out: values.punch_out || null,
    total_hours: values.total_hours,
    expected_hours: values.expected_hours,
    late_arrival: values.late_arrival,
    is_late_arrived: values.is_late_arrived,
    early_go: values.early_go,
    is_early_gone: values.is_early_gone,
    status_id: values.status_id,
    is_regularized: true,
    updated_at: now,
  };

  if (existing) {
    await existing.update(payload, { transaction });
    return existing;
  }

  return Model.create(
    {
      ...payload,
      created_at: now,
    },
    { transaction }
  );
}

/**
 * HR approved a regularization: for the daily, weekly and monthly tables the
 * current row is marked superseded (kept as history) and a NEW current row is
 * inserted with is_regularized = TRUE. The attendance cron never overwrites it.
 *
 * Reverting is done by revertVersionedRow() in attendanceVersioning.js plus
 * deactivateRegularizationLogs() below.
 */
async function recalculateAttendanceForRegularization({
  transaction,
  prId,
  empId,
  attendanceDate,
  requestId,
  hrPrId,
  items,
}) {
  if (!empId) {
    throw createError("empId is required");
  }

  if (!attendanceDate) {
    throw createError("attendanceDate is required");
  }

  if (!requestId) {
    throw createError("requestId is required");
  }

  const setting = await getActiveSetting(transaction);
  const dayRule = await getDayRule(attendanceDate, setting, transaction);
  const holiday = await getHoliday(attendanceDate, transaction);
  const leave = await getLeave(prId, attendanceDate, transaction);
  const statusIds = await getStatusIds(transaction);

  // the CURRENT rows (locked): they are the base for the new punches and the
  // rows that get superseded
  const {
    base,
    daily: currentDaily,
    weekly: currentWeekly,
    monthly: currentMonthly,
  } = await getBaseAttendance(empId, attendanceDate, transaction);

  const { punchIn, punchOut, onDuty } = applyItemsToPunches(items || [], base);

  let finalPunchIn = punchIn;
  let finalPunchOut = punchOut;

  if (onDuty) {
    if (!finalPunchIn) {
      const startMinutes = timeStringToMinutes(dayRule.start_time);

      finalPunchIn = createTimestampString(
        attendanceDate,
        Math.floor(startMinutes / 60),
        startMinutes % 60
      );
    }

    if (!finalPunchOut) {
      const endMinutes = timeStringToMinutes(dayRule.end_time);

      finalPunchOut = createTimestampString(
        attendanceDate,
        Math.floor(endMinutes / 60),
        endMinutes % 60
      );
    }
  }

  // same first-punch / last-punch rule as the cron (ON_DUTY keeps the full span)
  let workedSeconds = null;

  if (!onDuty) {
    const sessions = await calculateSessions({
      prId, empId, attendanceDate, items, base,
      punchIn: finalPunchIn, punchOut: finalPunchOut, transaction,
    });

    finalPunchIn = sessions.punchIn;
    finalPunchOut = sessions.punchOut;
    workedSeconds = sessions.workedSeconds;
  }

  const shiftWindow = await getShiftWindow(prId, attendanceDate, dayRule, transaction);

  const values = computeAttendance({
    shiftWindow,
    attendanceDate,
    punchIn: finalPunchIn,
    punchOut: finalPunchOut,
    workedSeconds,
    onDuty,
    dayRule,
    holiday,
    leave,
    statusIds,
  });

  const newRowValues = {
    emp_id: empId,
    attendance_date: attendanceDate,
    punch_in: values.punch_in || null,
    punch_out: values.punch_out || null,
    total_hours: values.total_hours,
    expected_hours: values.expected_hours,
    late_arrival: values.late_arrival,
    is_late_arrived: values.is_late_arrived,
    early_go: values.early_go,
    is_early_gone: values.is_early_gone,
    status_id: values.status_id,
  };

  const daily = await supersedeAndInsert({
    Model: db.DailyAttendance,
    current: currentDaily,
    values: newRowValues,
    requestId,
    hrPrId,
    transaction,
  });

  const weekly = await supersedeAndInsert({
    Model: db.WeeklyAttendance,
    current: currentWeekly,
    values: newRowValues,
    requestId,
    hrPrId,
    transaction,
  });

  const monthly = await supersedeAndInsert({
    Model: db.MonthlyAttendance,
    current: currentMonthly,
    values: newRowValues,
    requestId,
    hrPrId,
    transaction,
  });

  await insertAttendanceLogs({
    transaction,
    empId,
    attendanceDate,
    items,
    requestId,
  });

  return {
    daily: daily.toJSON ? daily.toJSON() : daily,
    weekly: weekly.toJSON ? weekly.toJSON() : weekly,
    monthly: monthly.toJSON ? monthly.toJSON() : monthly,
  };
}

async function applyPunchOnRaise({ transaction, prId, empId, attendanceDate, items }) {
  if (!empId) {
    throw createError("empId is required");
  }

  if (!attendanceDate) {
    throw createError("attendanceDate is required");
  }

  const setting = await getActiveSetting(transaction);
  const dayRule = await getDayRule(attendanceDate, setting, transaction);
  const holiday = await getHoliday(attendanceDate, transaction);
  const leave = await getLeave(prId, attendanceDate, transaction);
  const statusIds = await getStatusIds(transaction);

  const { base } = await getBaseAttendance(empId, attendanceDate, transaction);

  const { punchIn, punchOut, onDuty } = applyItemsToPunches(items || [], base);

  let finalPunchIn = punchIn;
  let finalPunchOut = punchOut;

  if (onDuty) {
    if (!finalPunchIn) {
      finalPunchIn = createTimestampString(
        attendanceDate,
        Math.floor(timeStringToMinutes(dayRule.start_time) / 60),
        timeStringToMinutes(dayRule.start_time) % 60
      );
    }

    if (!finalPunchOut) {
      finalPunchOut = createTimestampString(
        attendanceDate,
        Math.floor(timeStringToMinutes(dayRule.end_time) / 60),
        timeStringToMinutes(dayRule.end_time) % 60
      );
    }
  }

  const shiftWindow = await getShiftWindow(prId, attendanceDate, dayRule, transaction);

  const values = computeAttendance({
    shiftWindow,
    attendanceDate,
    punchIn: finalPunchIn,
    punchOut: finalPunchOut,
    onDuty,
    dayRule,
    holiday,
    leave,
    statusIds,
  });

  const daily = await upsertAttendanceRow(
    db.DailyAttendance,
    empId,
    attendanceDate,
    values,
    transaction
  );

  const weekly = await upsertAttendanceRow(
    db.WeeklyAttendance,
    empId,
    attendanceDate,
    values,
    transaction
  );

  const monthly = await upsertAttendanceRow(
    db.MonthlyAttendance,
    empId,
    attendanceDate,
    values,
    transaction
  );

  return {
    daily: daily.toJSON ? daily.toJSON() : daily,
    weekly: weekly.toJSON ? weekly.toJSON() : weekly,
    monthly: monthly.toJSON ? monthly.toJSON() : monthly,
  };
}

/**
 * Writes the PUNCH_IN / PUNCH_OUT times of an approved regularization into
 * attendance_logs.
 *
 * attendance_logs has a UNIQUE index on (emp_id, punch_time), so a plain insert
 * fails ("Validation error") in two situations:
 *   1. the request is approved again after a revert: its earlier punch is still
 *      there (deactivated by the revert);
 *   2. a real device punch already exists at exactly that time.
 *
 * So per punch:
 *   - our own earlier regularization punch  -> reactivate it (is_active = TRUE)
 *   - otherwise insert it, and silently skip when a punch with the same
 *     (emp_id, punch_time) already exists (a real punch is never touched).
 */
async function insertAttendanceLogs({
  transaction,
  empId,
  attendanceDate,
  items,
  requestId = null,
}) {
  if (!empId || !attendanceDate || !items || !items.length) {
    return;
  }

  for (const item of items) {
    const typeCode = String(
      item.ari_type_code || item.typeCode || ""
    )
      .trim()
      .toUpperCase();

    if (!["PUNCH_IN", "PUNCH_OUT"].includes(typeCode)) {
      continue;
    }

    const punchTime = item.ari_punch_time || item.punchTime || null;

    if (!punchTime) {
      continue;
    }

    const normalizedPunchTime = normalizeTimestampString(punchTime);

    const replacements = {
      empId: String(empId).trim(),
      punchTime: new Date(
        `${normalizedPunchTime.replace(" ", "T")}+05:30`
      ).toISOString(),
      createdAt: new Date().toISOString(),
      rawLog: JSON.stringify({
        source: "ATTENDANCE_REGULARIZATION",
        type: typeCode,
        attendance_date: attendanceDate,
        request_id: requestId,
        regularized: true,
        punch_time: normalizedPunchTime,
      }),
    };

    // 1) our own earlier punch (deactivated by a revert): bring it back
    await db.sequelize.query(
      `UPDATE public.attendance_logs
          SET is_active = TRUE,
              raw_log = :rawLog
        WHERE emp_id = :empId
          AND punch_time = :punchTime
          AND device_sn = 'ATTENDANCE_REGULARIZATION'`,
      { replacements, transaction }
    );

    // 2) insert it; skip if a punch at this exact time already exists
    await db.sequelize.query(
      `INSERT INTO public.attendance_logs
         (emp_id, punch_time, device_ip, device_sn, created_at, raw_log)
       VALUES
         (:empId, :punchTime, 'ATTENDANCE_REGULARIZATION',
          'ATTENDANCE_REGULARIZATION', :createdAt, :rawLog)
       ON CONFLICT DO NOTHING`,
      { replacements, transaction }
    );
  }
}

/**
 * Call this when a regularization is REVERTED.
 *
 * Approving a request inserts its PUNCH_IN / PUNCH_OUT times into
 * attendance_logs. If they stayed active after a revert, the attendance cron
 * would see that the restored original row no longer matches the punches,
 * recalculate it from them, and quietly re-apply the regularization.
 *
 * At most one regularization per employee and date can be active at a time, so
 * matching on employee + date is enough; this also covers requests approved
 * before request_id was stored in raw_log.
 */
async function deactivateRegularizationLogs({
  transaction,
  empId,
  attendanceDate,
}) {
  if (!empId || !attendanceDate) {
    return;
  }

  await db.sequelize.query(
    `UPDATE public.attendance_logs
        SET is_active = FALSE
      WHERE TRIM(emp_id) = :empId
        AND device_sn = 'ATTENDANCE_REGULARIZATION'
        AND (raw_log::jsonb ->> 'attendance_date') = :attendanceDate
        AND COALESCE(is_active, TRUE) = TRUE`,
    {
      replacements: {
        empId: String(empId).trim(),
        attendanceDate: String(attendanceDate),
      },
      transaction,
    }
  );
}

module.exports = {
  recalculateAttendanceForRegularization,
  applyPunchOnRaise,
  deactivateRegularizationLogs,
};