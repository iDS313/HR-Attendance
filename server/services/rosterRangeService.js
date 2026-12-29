const { Op } = require("sequelize");
const db = require("../models");

const {
  sequelize,
  EmployeeShiftRoster,
  EmployeeShiftRosterDays,
  ShiftMaster,
  Personal,
} = db;

const {
  FAR_FUTURE,
  OPEN_ENDED_DAYS,
  httpError,
  toDateString,
  isValidDateString,
  addDays,
  getISTToday,
  timeToMinutes,
  assertDateEditable,
  findOverlappingRosters,
  removeRosterDays,
  generateRosterSchedule,
} = require("./rosterService");

// =====================================================
// APPLY A SHIFT TO A DATE RANGE
// shift_id = null  -> clear the shift for the range
// to = null        -> open-ended (replaces everything from `from` onward)
// =====================================================

const applyShiftRange = async ({
  pr_id,
  shift_id = null,
  from,
  to = null,
  userId,
  assignmentType = "MANUAL",
}) => {
  if (!pr_id) throw httpError(400, "Employee ID (pr_id) is required.");
  if (!isValidDateString(from)) throw httpError(400, "from_date must be YYYY-MM-DD.");
  if (to !== null && !isValidDateString(to)) throw httpError(400, "to_date must be YYYY-MM-DD.");
  if (to !== null && to < from) throw httpError(400, "to_date cannot be earlier than from_date.");
  if (!["MASTER", "MANUAL"].includes(assignmentType)) {
    throw httpError(400, "assignment_type must be MASTER or MANUAL.");
  }

  const today = getISTToday().date;

  if (from < today) {
    throw httpError(400, "Past dates cannot be changed.");
  }

  const employee = await Personal.findOne({ where: { pr_id }, raw: true });
  if (!employee) throw httpError(404, "Employee not found.");

  const transaction = await sequelize.transaction();

  try {
    let newShift = null;

    if (shift_id !== null) {
      newShift = await ShiftMaster.findOne({
        where: { Sm_shift_id: shift_id, Sm_IsActive: true },
        transaction,
      });
      if (!newShift) throw httpError(404, "Active shift not found.");
    }

    // Every active roster that touches the range (locked for update)
    const overlapping = await findOverlappingRosters({ pr_id, from, to, transaction });

    // If the range starts today, today's shift must not have started yet
    if (from === today) {
      const running = overlapping.find((roster) => {
        const start = toDateString(roster.Esr_from_date);
        const end = toDateString(roster.Esr_to_date);
        return start <= today && (!end || end >= today);
      });

      const runningShift = running
        ? await ShiftMaster.findByPk(running.Esr_shift_id, { transaction })
        : null;

      assertDateEditable(
        today,
        runningShift?.Sm_start_time ?? newShift?.Sm_start_time ?? "00:00:00"
      );
    }

    for (const roster of overlapping) {
      const rosterFrom = toDateString(roster.Esr_from_date);
      const rosterTo = toDateString(roster.Esr_to_date);

      const keepLeft = rosterFrom < from;
      const keepRight = to !== null && (rosterTo === null || rosterTo > to);

      // Remove this roster's day rows from the range start onward
      await removeRosterDays({
        rosterId: roster.Esr_roster_id,
        from,
        to: FAR_FUTURE,
        transaction,
      });

      if (keepLeft) {
        await roster.update(
          { Esr_to_date: addDays(from, -1), Esr_UpdatedBy: userId },
          { transaction }
        );
      } else {
        await roster.update(
          { Esr_IsActive: false, Esr_UpdatedBy: userId },
          { transaction }
        );
      }

      // Part of the roster after the range keeps its shift in a new roster
      if (keepRight) {
        const rightFrom = addDays(to, 1);

        const right = await EmployeeShiftRoster.create(
          {
            Esr_pr_id: roster.Esr_pr_id,
            Esr_shift_id: roster.Esr_shift_id,
            Esr_from_date: rightFrom,
            Esr_to_date: rosterTo,
            Esr_assignment_type: roster.Esr_assignment_type,
            Esr_IsActive: true,
            Esr_CreatedBy: userId,
          },
          { transaction }
        );

        await generateRosterSchedule({
          rosterId: right.Esr_roster_id,
          employeeId: roster.Esr_pr_id,
          shiftId: roster.Esr_shift_id,
          fromDate: rightFrom,
          generationEndDate: rosterTo || addDays(rightFrom, OPEN_ENDED_DAYS),
          userId,
          transaction,
        });
      }
    }

    let created = null;

    if (newShift) {
      created = await EmployeeShiftRoster.create(
        {
          Esr_pr_id: pr_id,
          Esr_shift_id: newShift.Sm_shift_id,
          Esr_from_date: from,
          Esr_to_date: to,
          Esr_assignment_type: assignmentType,
          Esr_IsActive: true,
          Esr_CreatedBy: userId,
        },
        { transaction }
      );

      await generateRosterSchedule({
        rosterId: created.Esr_roster_id,
        employeeId: pr_id,
        shiftId: newShift.Sm_shift_id,
        fromDate: from,
        generationEndDate: to || addDays(from, OPEN_ENDED_DAYS),
        userId,
        transaction,
      });
    }

    await transaction.commit();

    return {
      roster_id: created?.Esr_roster_id ?? null,
      cleared: !newShift,
      replaced_rosters: overlapping.length,
      effective_from: from,
      effective_to: to,
    };
  } catch (error) {
    if (!transaction.finished) await transaction.rollback();
    throw error;
  }
};

// =====================================================
// CALENDAR (day rows with lock state, for the UI)
// =====================================================

const getEmployeeCalendar = async ({ pr_id, from, to }) => {
  const now = getISTToday();

  const days = await EmployeeShiftRosterDays.findAll({
    where: {
      esrd_pr_id: pr_id,
      esrd_date: { [Op.between]: [from, to] },
    },
    order: [
      ["esrd_date", "ASC"],
      ["esrd_id", "ASC"],
    ],
    raw: true,
  });

  const shiftIds = [
    ...new Set(days.map((day) => day.esrd_shift_id).filter((id) => id != null)),
  ];

  const shifts = shiftIds.length
    ? await ShiftMaster.findAll({
        where: { Sm_shift_id: { [Op.in]: shiftIds } },
        raw: true,
      })
    : [];

  const shiftMap = new Map(shifts.map((shift) => [Number(shift.Sm_shift_id), shift]));

  return days.map((day) => {
    const date = toDateString(day.esrd_date);
    const shift = shiftMap.get(Number(day.esrd_shift_id)) || null;

    let lockReason = null;
    if (date < now.date) {
      lockReason = "PAST";
    } else if (
      date === now.date &&
      shift &&
      now.minutes >= timeToMinutes(shift.Sm_start_time)
    ) {
      lockReason = "STARTED";
    }

    return {
      esrd_id: day.esrd_id,
      roster_id: day.esrd_roster_id,
      date,
      day_type: day.esrd_day_type,
      shift_id: shift ? shift.Sm_shift_id : null,
      shift_code: shift?.Sm_shift_code ?? null,
      shift_name: shift?.Sm_shift_name ?? null,
      start_time: shift?.Sm_start_time ?? null,
      end_time: shift?.Sm_end_time ?? null,
      is_overnight: !!shift?.Sm_is_overnight,
      is_locked: !!lockReason,
      lock_reason: lockReason,
    };
  });
};

module.exports = { applyShiftRange, getEmployeeCalendar };