const db = require("../models");
const { Op } = require("sequelize");
const {
  ShiftMaster,
  ShiftMasterDays,
  ShiftMasterBreaks,
  EmployeeShiftRoster,
  Personal,
  AttendanceStatus,
} = db;

const getUserId = (req) => {
  return req.user?.pr_id || req.user?.user_id || req.user?.id || null;
};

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
    return {
      isPaginated: false,
      page: null,
      perPage: null,
      offset: null,
      limit: null,
    };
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

const attachAuditDetails = async (records) => {
  const rows = Array.isArray(records) ? records : [records];

  if (!rows.length) {
    return Array.isArray(records) ? [] : records;
  }

  const userIds = [
    ...new Set(
      rows
        .flatMap((item) => [
          item.Sm_CreatedBy,
          item.Sm_UpdatedBy,
          item.Smd_CreatedBy,
          item.Smd_UpdatedBy,
          item.Smb_CreatedBy,
          item.Smb_UpdatedBy,
        ])
        .filter((id) => id !== null && id !== undefined),
    ),
  ];

  if (!userIds.length) {
    return Array.isArray(records)
      ? rows.map((item) => ({
          ...item,
          CreatedByDetails: null,
          UpdatedByDetails: null,
        }))
      : {
          ...rows[0],
          CreatedByDetails: null,
          UpdatedByDetails: null,
        };
  }

  const users = await Personal.findAll({
    where: {
      pr_id: userIds,
    },
    attributes: ["pr_id", "pr_first_name", "pr_last_name", "pr_email"],
    raw: true,
  });

  const userMap = new Map(users.map((user) => [Number(user.pr_id), user]));

  const result = rows.map((item) => {
    const plain = item.toJSON ? item.toJSON() : item;

    const createdBy =
      plain.Sm_CreatedBy ?? plain.Smd_CreatedBy ?? plain.Smb_CreatedBy ?? null;

    const updatedBy =
      plain.Sm_UpdatedBy ?? plain.Smd_UpdatedBy ?? plain.Smb_UpdatedBy ?? null;

    return {
      ...plain,
      CreatedByDetails: createdBy
        ? userMap.get(Number(createdBy)) || null
        : null,
      UpdatedByDetails: updatedBy
        ? userMap.get(Number(updatedBy)) || null
        : null,
    };
  });

  return Array.isArray(records) ? result : result[0];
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
    totalPages: Math.ceil(count / pagination.perPage),
  };
};

const validateShiftHours = (expectedHours, halfDayHours) => {
  const expected = Number(expectedHours);
  const halfDay = Number(halfDayHours);

  if (!Number.isFinite(expected) || expected <= 0) {
    return {
      valid: false,
      message: "Sm_expected_hours must be greater than 0.",
    };
  }

  if (!Number.isFinite(halfDay) || halfDay < 0) {
    return {
      valid: false,
      message: "Sm_half_day_hours cannot be negative.",
    };
  }

  if (halfDay > expected) {
    return {
      valid: false,
      message: "Sm_half_day_hours cannot be greater than Sm_expected_hours.",
    };
  }

  return {
    valid: true,
    expected,
    halfDay,
  };
};

exports.createShift = async (req, res) => {
  try {
    const userId = getUserId(req);

    const {
      Sm_shift_code,
      Sm_shift_name,
      Sm_start_time,
      Sm_end_time,
      Sm_CreatedBy,
      Sm_expected_hours = 9.0,
      Sm_half_day_hours = 5.0,
      Sm_grace_in_minutes = 0,
      Sm_grace_out_minutes = 0,
      Sm_half_day_after_minutes = null,
      Sm_early_go_minutes = null,
      Sm_is_overnight = false,
      days = [],
      breaks = [],
    } = req.body;

    if (!Sm_shift_code || !Sm_shift_name || !Sm_start_time || !Sm_end_time) {
      return res.status(400).json({
        success: false,
        message:
          "Sm_shift_code, Sm_shift_name, Sm_start_time and Sm_end_time are required.",
      });
    }

    const hourValidation = validateShiftHours(
      Sm_expected_hours,
      Sm_half_day_hours,
    );

    if (!hourValidation.valid) {
      return res.status(400).json({
        success: false,
        message: hourValidation.message,
      });
    }

    const existingShift = await ShiftMaster.findOne({
      where: {
        Sm_shift_code,
      },
    });

    if (existingShift) {
      return res.status(409).json({
        success: false,
        message: "Shift code already exists.",
      });
    }

    const shift = await ShiftMaster.create({
      Sm_shift_code,
      Sm_shift_name,
      Sm_start_time,
      Sm_end_time,
      Sm_expected_hours: hourValidation.expected,
      Sm_half_day_hours: hourValidation.halfDay,
      Sm_grace_in_minutes,
      Sm_grace_out_minutes,
      Sm_half_day_after_minutes,
      Sm_early_go_minutes,
      Sm_is_overnight,
      Sm_CreatedBy,
      Sm_IsActive: true,
    });

    if (Array.isArray(days) && days.length) {
      const dayRecords = days.map((day) => ({
        Smd_shift_id: shift.Sm_shift_id,
        Smd_day_of_week: day.Smd_day_of_week,
        Smd_day_name: day.Smd_day_name,
        Smd_attendance_status_id: day.Smd_attendance_status_id,
        Smd_CreatedBy: Sm_CreatedBy,
        Smd_IsActive: true,
      }));

      await ShiftMasterDays.bulkCreate(dayRecords);
    }

    if (Array.isArray(breaks) && breaks.length) {
      const breakRecords = breaks.map((item) => ({
        Smb_shift_id: shift.Sm_shift_id,
        Smb_break_name: item.Smb_break_name,
        Smb_start_time: item.Smb_start_time,
        Smb_end_time: item.Smb_end_time,
        Smb_is_paid: item.Smb_is_paid === undefined ? true : item.Smb_is_paid,
        Smb_CreatedBy: Sm_CreatedBy,
        Smb_IsActive: true,
      }));

      await ShiftMasterBreaks.bulkCreate(breakRecords);
    }

    const createdShift = await ShiftMaster.findByPk(shift.Sm_shift_id);

    const result = await attachAuditDetails(createdShift);

    return res.status(201).json({
      success: true,
      message: "Shift created successfully.",
      data: result,
    });
  } catch (error) {
    console.error(error);

    return res.status(500).json({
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
    console.error(error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch shifts.",
      error: error.message,
    });
  }
};

exports.getShiftById = async (req, res) => {
  const { id } = req.params;

  console.log("--------------------by id---------", id);

  if (!id) {
    return res.status(400).json({
      success: false,
      message: "Shift ID is required.",
    });
  }

  try {
    const shift = await ShiftMaster.findByPk(id);

    if (!shift) {
      return res.status(404).json({
        success: false,
        message: "Shift not found.",
      });
    }

    const days = await ShiftMasterDays.findAll({
      where: {
        Smd_shift_id: id,
      },
      include: [
        {
          model: AttendanceStatus,
          as: "attendanceStatus",
          required: false,
        },
      ],
      order: [["Smd_shift_day_id", "DESC"]],
    });

    const breaks = await ShiftMasterBreaks.findAll({
      where: {
        Smb_shift_id: id,
      },
      order: [["Smb_shift_break_id", "DESC"]],
    });

    // Convert Sequelize instances to plain objects
    const shiftData = shift.toJSON();
    const daysData = days.map((day) => day.toJSON());
    const breaksData = breaks.map((item) => item.toJSON());

    const shiftDetails = await attachAuditDetails(shiftData);
    const dayDetails = await attachAuditDetails(daysData);
    const breakDetails = await attachAuditDetails(breaksData);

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

    return res.status(500).json({
      success: false,
      message: "Failed to fetch shift.",
      error: error.message,
    });
  }
};

exports.updateShift = async (req, res) => {
  const transaction = await ShiftMaster.sequelize.transaction();

  try {
    const userId = getUserId(req);
    const { shift_id } = req.params;

    if (!shift_id) {
      await transaction.rollback();

      return res.status(400).json({
        success: false,
        message: "Shift ID is required.",
      });
    }

    const shift = await ShiftMaster.findByPk(shift_id, {
      transaction,
    });

    if (!shift) {
      await transaction.rollback();

      return res.status(404).json({
        success: false,
        message: "Shift not found.",
      });
    }

    const {
      Sm_shift_code,
      Sm_shift_name,
      Sm_start_time,
      Sm_end_time,
      Sm_expected_hours,
      Sm_half_day_hours,
      Sm_grace_in_minutes,
      Sm_grace_out_minutes,
      Sm_half_day_after_minutes,
      Sm_early_go_minutes,
      Sm_is_overnight,
      Sm_IsActive,
      days,
      breaks,
      Sm_UpdatedBy
    } = req.body;

    // Reject strings like "false", since they are truthy in JavaScript and SQL
    if (Sm_IsActive !== undefined && typeof Sm_IsActive !== "boolean") {
      await transaction.rollback();

      return res.status(400).json({
        success: false,
        message: "Sm_IsActive must be true or false.",
      });
    }

    if (Sm_shift_code !== undefined && Sm_shift_code !== shift.Sm_shift_code) {
      const existingShift = await ShiftMaster.findOne({
        where: {
          Sm_shift_code,
        },
        transaction,
      });

      if (
        existingShift &&
        Number(existingShift.Sm_shift_id) !== Number(shift_id)
      ) {
        await transaction.rollback();

        return res.status(409).json({
          success: false,
          message: "Shift code already exists.",
        });
      }
    }

    const finalExpectedHours =
      Sm_expected_hours !== undefined
        ? Sm_expected_hours
        : shift.Sm_expected_hours;

    const finalHalfDayHours =
      Sm_half_day_hours !== undefined
        ? Sm_half_day_hours
        : shift.Sm_half_day_hours;

    const hourValidation = validateShiftHours(
      finalExpectedHours,
      finalHalfDayHours,
    );

    if (!hourValidation.valid) {
      await transaction.rollback();

      return res.status(400).json({
        success: false,
        message: hourValidation.message,
      });
    }

    const updateData = {};

    if (Sm_shift_code !== undefined) {
      updateData.Sm_shift_code = Sm_shift_code;
    }

    if (Sm_shift_name !== undefined) {
      updateData.Sm_shift_name = Sm_shift_name;
    }

    if (Sm_start_time !== undefined) {
      updateData.Sm_start_time = Sm_start_time;
    }

    if (Sm_end_time !== undefined) {
      updateData.Sm_end_time = Sm_end_time;
    }

    if (Sm_expected_hours !== undefined) {
      updateData.Sm_expected_hours = hourValidation.expected;
    }

    if (Sm_half_day_hours !== undefined) {
      updateData.Sm_half_day_hours = hourValidation.halfDay;
    }

    if (Sm_grace_in_minutes !== undefined) {
      updateData.Sm_grace_in_minutes = Sm_grace_in_minutes;
    }

    if (Sm_grace_out_minutes !== undefined) {
      updateData.Sm_grace_out_minutes = Sm_grace_out_minutes;
    }

    if (Sm_half_day_after_minutes !== undefined) {
      updateData.Sm_half_day_after_minutes = Sm_half_day_after_minutes;
    }

    if (Sm_early_go_minutes !== undefined) {
      updateData.Sm_early_go_minutes = Sm_early_go_minutes;
    }

    if (Sm_is_overnight !== undefined) {
      updateData.Sm_is_overnight = Sm_is_overnight;
    }

    if (Sm_IsActive !== undefined) {
      updateData.Sm_IsActive = Sm_IsActive;
    }

    updateData.Sm_UpdatedBy = Sm_UpdatedBy !== undefined ? Sm_UpdatedBy : userId;

    await shift.update(updateData, {
      transaction,
    });

    if (Array.isArray(days)) {
      await ShiftMasterDays.destroy({
        where: {
          Smd_shift_id: shift_id,
        },
        transaction,
      });

      if (days.length > 0) {
        const dayRecords = days.map((day) => ({
          Smd_shift_id: shift_id,
          Smd_day_of_week: day.Smd_day_of_week,
          Smd_day_name: day.Smd_day_name,
          Smd_attendance_status_id: day.Smd_attendance_status_id,
          Smd_CreatedBy: day.Smd_CreatedBy !== undefined ? day.Smd_CreatedBy : userId,
          Smd_IsActive:
            day.Smd_IsActive === undefined ? true : day.Smd_IsActive,
        }));

        await ShiftMasterDays.bulkCreate(dayRecords, {
          transaction,
        });
      }
    }

    if (Array.isArray(breaks)) {
      await ShiftMasterBreaks.destroy({
        where: {
          Smb_shift_id: shift_id,
        },
        transaction,
      });

      if (breaks.length > 0) {
        const breakRecords = breaks.map((item) => ({
          Smb_shift_id: shift_id,
          Smb_break_name: item.Smb_break_name,
          Smb_start_time: item.Smb_start_time,
          Smb_end_time: item.Smb_end_time,
          Smb_is_paid: item.Smb_is_paid === undefined ? true : item.Smb_is_paid,
          Smb_CreatedBy: item.Smb_CreatedBy !== undefined ? item.Smb_CreatedBy : userId,
          Smb_IsActive:
            item.Smb_IsActive === undefined ? true : item.Smb_IsActive,
        }));

        await ShiftMasterBreaks.bulkCreate(breakRecords, {
          transaction,
        });
      }
    }

    await transaction.commit();

    const updatedShift = await ShiftMaster.findByPk(shift_id);

    const updatedDays = await ShiftMasterDays.findAll({
      where: {
        Smd_shift_id: shift_id,
      },
      include: [
        {
          model: AttendanceStatus,
          as: "attendanceStatus",
          required: false,
        },
      ],
      order: [["Smd_shift_day_id", "DESC"]],
    });

    const updatedBreaks = await ShiftMasterBreaks.findAll({
      where: {
        Smb_shift_id: shift_id,
      },
      order: [["Smb_shift_break_id", "DESC"]],
    });

    const shiftPlain = updatedShift ? updatedShift.get({ plain: true }) : null;
    const daysPlain = updatedDays.map((item) => item.get({ plain: true }));
    const breaksPlain = updatedBreaks.map((item) => item.get({ plain: true }));

    const shiftDetails = await attachAuditDetails(shiftPlain);
    const dayDetails = await attachAuditDetails(daysPlain);
    const breakDetails = await attachAuditDetails(breaksPlain);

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
    try {
      await transaction.rollback();
    } catch (rollbackError) {}

    console.error("updateShift error:", error);

    return res.status(500).json({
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

    if (!shift_id) {
      return res.status(400).json({
        success: false,
        message: "Shift ID is required.",
      });
    }

    const shift = await ShiftMaster.findByPk(shift_id);

    if (!shift) {
      return res.status(404).json({
        success: false,
        message: "Shift not found.",
      });
    }

    const newStatus = !shift.Sm_IsActive;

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

    return res.status(500).json({
      success: false,
      message: "Failed to update shift status.",
      error: error.message,
    });
  }
};


exports.getShiftDays = async (req, res) => {
  try {
    const { shift_id } = req.params;
    const { pr_id, fromDate, toDate } = req.query;

    // Validate shift ID
    if (!shift_id) {
      return res.status(400).json({
        success: false,
        message: "Shift ID is required.",
      });
    }

    // Validate employee ID
    if (!pr_id) {
      return res.status(400).json({
        success: false,
        message: "Employee ID (pr_id) is required.",
      });
    }

    // Validate date format
    const isValidDate = (value) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        return false;
      }

      const date = new Date(`${value}T00:00:00.000Z`);

      return (
        !Number.isNaN(date.getTime()) &&
        date.toISOString().slice(0, 10) === value
      );
    };

    if (
      (fromDate && !isValidDate(fromDate)) ||
      (toDate && !isValidDate(toDate))
    ) {
      return res.status(400).json({
        success: false,
        message: "Date format must be YYYY-MM-DD.",
      });
    }

    if (fromDate && toDate && fromDate > toDate) {
      return res.status(400).json({
        success: false,
        message: "fromDate cannot be greater than toDate.",
      });
    }

    // Get shift details
    const shift = await ShiftMaster.findByPk(shift_id);

    if (!shift) {
      return res.status(404).json({
        success: false,
        message: "Shift not found.",
      });
    }

    // Get employee's active shift assignments
    const assignments = await EmployeeShiftRoster.findAll({
      where: {
        Esr_pr_id: pr_id,
        Esr_shift_id: shift_id,
        Esr_IsActive: true,
      },
      order: [["Esr_from_date", "ASC"]],
    });

    if (!assignments.length) {
      return res.status(200).json({
        success: true,
        message: "No active shift assignment found for this employee.",
        records: [],
        totalRecords: 0,
        page: 1,
        perPage: 0,
        totalPages: 1,
      });
    }

    // Get configured shift weekdays
    const shiftDays = await ShiftMasterDays.findAll({
      where: {
        Smd_shift_id: shift_id,
        Smd_IsActive: true,
      },
      order: [["Smd_shift_day_id", "ASC"]],
    });

    const configuredDays = await attachAuditDetails(shiftDays);

    // Monday = 1, Tuesday = 2 ... Sunday = 7
    const weekdayMap = {
      1: "Monday",
      2: "Tuesday",
      3: "Wednesday",
      4: "Thursday",
      5: "Friday",
      6: "Saturday",
      7: "Sunday",
    };

    // Group configured shift days
    const dayMap = new Map();

    configuredDays.forEach((day) => {
      const dayNumber = Number(day.Smd_day_of_week);

      if (dayNumber < 1 || dayNumber > 7) {
        return;
      }

      if (!dayMap.has(dayNumber)) {
        dayMap.set(dayNumber, []);
      }

      dayMap.get(dayNumber).push(day);
    });

    // Format date as dd-mm-yyyy
    const formatDate = (date) => {
      const day = String(date.getUTCDate()).padStart(2, "0");
      const month = String(date.getUTCMonth() + 1).padStart(2, "0");
      const year = date.getUTCFullYear();

      return `${day}-${month}-${year}`;
    };

    // Convert database date into UTC date
    const toUTCDate = (value) => {
      const dateString = String(value).slice(0, 10);

      return new Date(`${dateString}T00:00:00.000Z`);
    };

    const records = [];

    // Generate dates based on employee assignment period
    assignments.forEach((assignment) => {
      const roster = assignment.toJSON();

      let startDate = toUTCDate(roster.Esr_from_date);
      let endDate = toUTCDate(roster.Esr_to_date);

      // Apply optional fromDate filter
      if (fromDate) {
        const filterStart = toUTCDate(fromDate);

        if (filterStart > startDate) {
          startDate = filterStart;
        }
      }

      // Apply optional toDate filter
      if (toDate) {
        const filterEnd = toUTCDate(toDate);

        if (filterEnd < endDate) {
          endDate = filterEnd;
        }
      }

      // Validate assignment date range
      if (
        Number.isNaN(startDate.getTime()) ||
        Number.isNaN(endDate.getTime()) ||
        startDate > endDate
      ) {
        return;
      }

      // Check whether this assignment covers only one date
      const isSingleDateAssignment =
        String(roster.Esr_from_date).slice(0, 10) ===
        String(roster.Esr_to_date).slice(0, 10);

      const currentDate = new Date(startDate);

      while (currentDate <= endDate) {
        const jsDay = currentDate.getUTCDay();

        // Convert Sunday=0 to Sunday=7
        // Monday=1 ... Sunday=7
        const dayNumber = jsDay === 0 ? 7 : jsDay;

        const matchingDays = dayMap.get(dayNumber) || [];

        /*
         * IMPORTANT:
         * If the assignment is for a single date,
         * include that date even if its weekday
         * is not configured in ShiftMasterDays.
         */
        const daysToReturn =
          matchingDays.length > 0
            ? matchingDays
            : isSingleDateAssignment
              ? [null]
              : [];

        daysToReturn.forEach((day) => {
          const formattedDate = formatDate(currentDate);

          // Actual calendar day name
          const actualDayName = weekdayMap[dayNumber];

          // Week number within the month
          const weekNumber = Math.ceil(
            currentDate.getUTCDate() / 7
          );

          records.push({
            ...(day
              ? day.toJSON
                ? day.toJSON()
                : day
              : {}),

            // Generated date and day name
            date: formattedDate,
            dayName: actualDayName,

            // Employee assignment details
            Esr_pr_id: roster.Esr_pr_id,
            Esr_from_date: roster.Esr_from_date,
            Esr_to_date: roster.Esr_to_date,

            // Shift details
            Sm_shift_id: shift.Sm_shift_id,
            Sm_shift_code: shift.Sm_shift_code,
            Sm_shift_name: shift.Sm_shift_name,
            Sm_start_time: shift.Sm_start_time,
            Sm_end_time: shift.Sm_end_time,

            week: `${weekNumber} Week`,
          });
        });

        // Move to next date
        currentDate.setUTCDate(
          currentDate.getUTCDate() + 1
        );
      }
    });

    // Sort records by actual date
    records.sort((a, b) => {
      const dateA = a.date.split("-").reverse().join("-");
      const dateB = b.date.split("-").reverse().join("-");

      return dateA.localeCompare(dateB);
    });

    // Pagination
    const pagination = getPagination(req);

    const totalRecords = records.length;

    const paginatedRecords = pagination.isPaginated
      ? records.slice(
          pagination.offset,
          pagination.offset + pagination.limit
        )
      : records;

    return res.status(200).json({
      success: true,
      message: "Assigned shift days fetched successfully.",
      records: paginatedRecords,
      totalRecords,
      page: pagination.page,
      perPage: pagination.perPage,
      totalPages: pagination.isPaginated
        ? Math.ceil(totalRecords / pagination.perPage)
        : 1,
    });

  } catch (error) {
    console.error("getShiftDays error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch assigned shift days.",
      error: error.message,
    });
  }
};

exports.updateShiftDays = async (req, res) => {
  try {
    const userId = getUserId(req);
    const { shiftId } = req.params;
    const { days } = req.body;

    if (!Array.isArray(days)) {
      return res.status(400).json({
        success: false,
        message: "days must be an array.",
      });
    }

    const shift = await ShiftMaster.findByPk(shiftId);

    if (!shift) {
      return res.status(404).json({
        success: false,
        message: "Shift not found.",
      });
    }

    for (const day of days) {
      if (
        day.Smd_day_of_week === undefined ||
        day.Smd_day_of_week === null ||
        !day.Smd_day_name ||
        !day.Smd_attendance_status_id
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Smd_day_of_week, Smd_day_name and Smd_attendance_status_id are required.",
        });
      }

      const existing = await ShiftMasterDays.findOne({
        where: {
          Smd_shift_id: shiftId,
          Smd_day_of_week: day.Smd_day_of_week,
        },
      });

      if (existing) {
        await existing.update({
          Smd_day_name: day.Smd_day_name,
          Smd_attendance_status_id: day.Smd_attendance_status_id,
          Smd_UpdatedBy: userId,
          Smd_IsActive:
            day.Smd_IsActive === undefined ? true : day.Smd_IsActive,
        });
      } else {
        await ShiftMasterDays.create({
          Smd_shift_id: shiftId,
          Smd_day_of_week: day.Smd_day_of_week,
          Smd_day_name: day.Smd_day_name,
          Smd_attendance_status_id: day.Smd_attendance_status_id,
          Smd_CreatedBy: userId,
          Smd_IsActive:
            day.Smd_IsActive === undefined ? true : day.Smd_IsActive,
        });
      }
    }

    const updatedDays = await ShiftMasterDays.findAll({
      where: {
        Smd_shift_id: shiftId,
      },
      order: [["Smd_shift_day_id", "DESC"]],
    });

    const result = await attachAuditDetails(updatedDays);

    return res.status(200).json({
      success: true,
      message: "Shift days updated successfully.",
      data: result,
    });
  } catch (error) {
    console.error(error);

    return res.status(500).json({
      success: false,
      message: "Failed to update shift days.",
      error: error.message,
    });
  }
};

exports.deleteShiftDay = async (req, res) => {
  try {
    console.log("DELETE URL:", req.originalUrl);
    console.log("DELETE PARAMS:", req.params);

    const userId = getUserId(req);

    // Support both parameter naming conventions
    const shift_id = req.params.shift_id || req.params.shiftId;
    const dayId = req.params.dayId;

    if (!shift_id || !dayId) {
      return res.status(400).json({
        success: false,
        message: "Shift ID and Shift Day ID are required.",
        receivedParams: req.params,
      });
    }

    const shift = await ShiftMaster.findByPk(shift_id);

    if (!shift) {
      return res.status(404).json({
        success: false,
        message: "Shift not found.",
      });
    }

    const shiftDay = await ShiftMasterDays.findOne({
      where: {
        Smd_shift_day_id: dayId,
        Smd_shift_id: shift_id,
      },
    });

    if (!shiftDay) {
      return res.status(404).json({
        success: false,
        message: "Shift day record not found.",
      });
    }

    if (!shiftDay.Smd_IsActive) {
      return res.status(400).json({
        success: false,
        message: "Shift day is already inactive.",
      });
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

    return res.status(500).json({
      success: false,
      message: "Failed to delete shift day.",
      error: error.message,
    });
  }
};

exports.updateEmployeeShiftForDate = async (req, res) => {
  let transaction;

  try {
    const userId = getUserId(req);
    const { pr_id, date, shift_id } = req.body;

    // 1. Validate employee ID
    if (!pr_id) {
      return res.status(400).json({
        success: false,
        message: "Employee ID (pr_id) is required.",
      });
    }

    // 2. Validate shift ID
    if (!shift_id) {
      return res.status(400).json({
        success: false,
        message: "Shift ID is required.",
      });
    }

    // 3. Validate date
    if (!date) {
      return res.status(400).json({
        success: false,
        message: "Date is required.",
      });
    }

    // 4. Validate date format (YYYY-MM-DD)
    const isValidDate = (value) => {
      if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        return false;
      }

      const parsedDate = new Date(`${value}T00:00:00.000Z`);

      return (
        !Number.isNaN(parsedDate.getTime()) &&
        parsedDate.toISOString().slice(0, 10) === value
      );
    };

    if (!isValidDate(date)) {
      return res.status(400).json({
        success: false,
        message: "Date format must be YYYY-MM-DD.",
      });
    }

    // 5. Check whether selected shift exists
    const shift = await ShiftMaster.findByPk(shift_id);

    if (!shift) {
      return res.status(404).json({
        success: false,
        message: "Shift not found.",
      });
    }

    // 6. Start transaction
    transaction = await ShiftMaster.sequelize.transaction();

    // 7. Find active employee assignment covering selected date
    const assignments = await EmployeeShiftRoster.findAll({
      where: {
        Esr_pr_id: pr_id,
        Esr_IsActive: true,
        Esr_from_date: {
          [Op.lte]: date,
        },
        Esr_to_date: {
          [Op.gte]: date,
        },
      },
      order: [["Esr_from_date", "ASC"]],
      transaction,
      lock: transaction.LOCK.UPDATE,
    });

    // 8. Check assignment availability
    if (!assignments.length) {
      await transaction.rollback();

      return res.status(404).json({
        success: false,
        message:
          "No active shift assignment found for this employee on this date.",
      });
    }

    if (assignments.length > 1) {
      await transaction.rollback();

      return res.status(409).json({
        success: false,
        message:
          "Multiple active shift assignments found for this date.",
      });
    }

    const assignment = assignments[0];

    // 9. Get original assignment details
    const originalFrom = String(assignment.Esr_from_date).slice(0, 10);
    const originalTo = String(assignment.Esr_to_date).slice(0, 10);

    // FIX: Correct variable name
    const originalShiftId = assignment.Esr_shift_id;

    // 10. Check whether the selected shift is already assigned
    if (Number(originalShiftId) === Number(shift_id)) {
      await transaction.rollback();

      return res.status(200).json({
        success: true,
        message: "Selected shift is already assigned for this date.",
      });
    }

    // 11. Date helper
    const addDays = (value, days) => {
      const d = new Date(`${value}T00:00:00.000Z`);
      d.setUTCDate(d.getUTCDate() + days);

      return d.toISOString().slice(0, 10);
    };

    const previousDate = addDays(date, -1);
    const nextDate = addDays(date, 1);

    // 12. Create new employee shift assignment
    const createAssignment = async (fromDate, toDate, newShiftId) => {
      return EmployeeShiftRoster.create(
        {
          Esr_pr_id: pr_id,
          Esr_shift_id: newShiftId,
          Esr_from_date: fromDate,
          Esr_to_date: toDate,
          Esr_IsActive: true,
          Esr_CreatedBy: userId,
        },
        { transaction }
      );
    };

    // 13. Determine whether selected date is in the middle,
    // first date, last date, or the only date.
    const hasPrevious = originalFrom < date;
    const hasNext = originalTo > date;

    // CASE 1: Selected date is in the middle
    if (hasPrevious && hasNext) {
      // Original shift before selected date
      await assignment.update(
        {
          Esr_to_date: previousDate,
          Esr_UpdatedBy: userId,
        },
        { transaction }
      );

      // Original shift after selected date
      await createAssignment(
        nextDate,
        originalTo,
        originalShiftId
      );

      // New shift only on selected date
      await createAssignment(
        date,
        date,
        shift_id
      );
    }

    // CASE 2: Selected date is the last date
    else if (hasPrevious) {
      await assignment.update(
        {
          Esr_to_date: previousDate,
          Esr_UpdatedBy: userId,
        },
        { transaction }
      );

      await createAssignment(
        date,
        date,
        shift_id
      );
    }

    // CASE 3: Selected date is the first date
    else if (hasNext) {
      await assignment.update(
        {
          Esr_from_date: nextDate,
          Esr_UpdatedBy: userId,
        },
        { transaction }
      );

      await createAssignment(
        date,
        date,
        shift_id
      );
    }

    // CASE 4: Assignment contains only selected date
    else {
      await assignment.update(
        {
          Esr_shift_id: shift_id,
          Esr_UpdatedBy: userId,
        },
        { transaction }
      );
    }

    // 14. Commit transaction
    await transaction.commit();

    // 15. Fetch updated employee assignments
    const updatedAssignments = await EmployeeShiftRoster.findAll({
      where: {
        Esr_pr_id: pr_id,
        Esr_IsActive: true,
      },
      order: [["Esr_from_date", "ASC"]],
    });

    // 16. Attach audit details
    const records = await attachAuditDetails(updatedAssignments);

    // 17. Success response
    return res.status(200).json({
      success: true,
      message: "Employee shift updated successfully.",
      records,
      totalRecords: records.length,
    });
  } catch (error) {
    // Rollback if transaction is still active
    if (transaction && !transaction.finished) {
      await transaction.rollback();
    }

    console.error("updateEmployeeShiftForDate error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to update employee shift.",
      error: error.message,
    });
  }
};


exports.createBreak = async (req, res) => {
  try {
    const userId = getUserId(req);
    const { shiftId } = req.params;

    const {
      Smb_break_name,
      Smb_start_time,
      Smb_end_time,
      Smb_is_paid = true,
    } = req.body;

    const shift = await ShiftMaster.findByPk(shiftId);

    if (!shift) {
      return res.status(404).json({
        success: false,
        message: "Shift not found.",
      });
    }

    if (!Smb_break_name || !Smb_start_time || !Smb_end_time) {
      return res.status(400).json({
        success: false,
        message:
          "Smb_break_name, Smb_start_time and Smb_end_time are required.",
      });
    }

    const breakRecord = await ShiftMasterBreaks.create({
      Smb_shift_id: shiftId,
      Smb_break_name,
      Smb_start_time,
      Smb_end_time,
      Smb_is_paid,
      Smb_CreatedBy: userId,
      Smb_IsActive: true,
    });

    const result = await attachAuditDetails(breakRecord);

    return res.status(201).json({
      success: true,
      message: "Break created successfully.",
      data: result,
    });
  } catch (error) {
    console.error(error);

    return res.status(500).json({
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
      where: {
        Smb_shift_id: shiftId,
      },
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
    console.error(error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch breaks.",
      error: error.message,
    });
  }
};

exports.updateBreak = async (req, res) => {
  try {
    const userId = getUserId(req);
    const { id } = req.params;

    const breakRecord = await ShiftMasterBreaks.findByPk(id);

    if (!breakRecord) {
      return res.status(404).json({
        success: false,
        message: "Break not found.",
      });
    }

    const { Smb_break_name, Smb_start_time, Smb_end_time, Smb_is_paid } =
      req.body;

    const updateData = {};

    if (Smb_break_name !== undefined)
      updateData.Smb_break_name = Smb_break_name;

    if (Smb_start_time !== undefined)
      updateData.Smb_start_time = Smb_start_time;

    if (Smb_end_time !== undefined) updateData.Smb_end_time = Smb_end_time;

    if (Smb_is_paid !== undefined) updateData.Smb_is_paid = Smb_is_paid;

    updateData.Smb_UpdatedBy = userId;

    await breakRecord.update(updateData);

    const updatedBreak = await ShiftMasterBreaks.findByPk(id);

    const result = await attachAuditDetails(updatedBreak);

    return res.status(200).json({
      success: true,
      message: "Break updated successfully.",
      data: result,
    });
  } catch (error) {
    console.error(error);

    return res.status(500).json({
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

    if (!breakRecord) {
      return res.status(404).json({
        success: false,
        message: "Break not found.",
      });
    }

    await breakRecord.update({
      Smb_IsActive: false,
      Smb_UpdatedBy: userId,
    });

    return res.status(200).json({
      success: true,
      message: "Break deleted successfully.",
    });
  } catch (error) {
    console.error(error);

    return res.status(500).json({
      success: false,
      message: "Failed to delete break.",
      error: error.message,
    });
  }
};
