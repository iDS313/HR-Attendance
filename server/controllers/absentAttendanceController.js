const { Op, fn, col, where: sqlWhere } = require('sequelize');
const db = require('../models');

const MAX_LIMIT = 500;

const isDate = (v) =>
    /^\d{4}-\d{2}-\d{2}$/.test(v) &&
    !Number.isNaN(Date.parse(v)) &&
    new Date(v).toISOString().startsWith(v);

const isPositiveInt = (v) => /^[1-9]\d*$/.test(v);

const personName = ['pr_id', 'pr_first_name', 'pr_last_name'];

const include = () => [
    {
        model: db.ActionStatus,
        as: 'actionStatus',
        attributes: ['action_status_record_id', 'action_status_name'],
        required: false
    },
    {
        model: db.Personal,
        as: 'employee',
        attributes: ['pr_id', 'pr_first_name', 'pr_last_name', 'pr_email', 'pr_contact', 'pr_profile_image'],
        required: false
    },
    {
        model: db.Organizations,
        as: 'organization',
        attributes: [
            'or_id', 'pr_id', 'or_emp_id', 'or_official_email', 'or_official_contact',
            'or_department_id', 'or_designation_id', 'or_reporting_to_id', 'or_joining_date'
        ],
        required: false
    },
    {
        model: db.LeaveRequests,
        as: 'leaveRequest',
        required: false,
        include: [
            { model: db.LeaveStatus, as: 'status', required: false },
            { model: db.LeaveTypes, as: 'leaveType', required: false },
            { model: db.Personal, as: 'approver', attributes: personName, required: false }
        ]
    },
    {
        model: db.AttendanceRegularization,
        as: 'regularization',
        required: false,
        include: [
            { model: db.ApprovalStatus, as: 'statusMaster', required: false },
            { model: db.AttendanceRegularizationItem, as: 'items', required: false },
            { model: db.Personal, as: 'manager', attributes: personName, required: false },
            { model: db.Personal, as: 'hr', attributes: personName, required: false }
        ]
    }
];

// Builds a WHERE condition that matches the search text against
// employee id, first name, last name, or full name.
// Runs as separate lookups so the main query and count stay simple
// and pagination is not broken by joins.
const buildSearchCondition = async (search) => {
    const term = `%${search}%`;

    const [people, orgs] = await Promise.all([
        db.Personal.findAll({
            attributes: ['pr_id'],
            where: {
                [Op.or]: [
                    { pr_first_name: { [Op.iLike]: term } },
                    { pr_last_name: { [Op.iLike]: term } },
                    sqlWhere(
                        fn('concat', col('pr_first_name'), ' ', col('pr_last_name')),
                        { [Op.iLike]: term }
                    )
                ]
            },
            raw: true
        }),
        db.Organizations.findAll({
            attributes: ['pr_id'],
            where: { or_emp_id: { [Op.iLike]: term } },
            raw: true
        })
    ]);

    const prIds = [...new Set([...people, ...orgs].map((p) => p.pr_id).filter(Boolean))];

    return {
        [Op.or]: [
            { absent_attendance_emp_id: { [Op.iLike]: term } },
            { absent_attendance_pr_id: { [Op.in]: prIds.length ? prIds : [0] } }
        ]
    };
};

// Looks up the shift stored on weekly_attendance for each (employee, date) pair
const getShiftMap = async (rows) => {
    const map = new Map();

    const empIds = [
        ...new Set(rows.map((r) => String(r.absent_attendance_emp_id ?? "").trim()).filter(Boolean)),
    ];
    const dates = [
        ...new Set(rows.map((r) => r.absent_attendance_attendance_date).filter(Boolean)),
    ];

    if (!empIds.length || !dates.length) return map;

    const shifts = await db.sequelize.query(
        `
        SELECT
            TRIM(wa.emp_id)                       AS emp_id,
            wa.attendance_date::TEXT              AS date,
            sm.sm_shift_id                        AS shift_id,
            sm.sm_shift_code                      AS code,
            sm.sm_shift_name                      AS name,
            TO_CHAR(sm.sm_start_time, 'HH24:MI')  AS start_time,
            TO_CHAR(sm.sm_end_time,   'HH24:MI')  AS end_time
        FROM public.weekly_attendance wa
        INNER JOIN public.shift_master sm
            ON sm.sm_shift_id = wa.shift_id
        WHERE wa.is_current = TRUE
          AND TRIM(wa.emp_id) IN (:empIds)
          AND wa.attendance_date IN (:dates)
        `,
        {
            replacements: { empIds, dates },
            type: db.sequelize.QueryTypes.SELECT,
        },
    );

    shifts.forEach((s) => {
        map.set(`${s.emp_id}|${s.date}`, {
            shift_id: s.shift_id,
            code: s.code,
            name: s.name,
            start_time: s.start_time,
            end_time: s.end_time,
        });
    });

    return map;
};
// GET /api/absent-attendance
// Query: page, limit, fromDate, toDate, search, absent_attendance_pr_id
const getAbsentAttendance = async (req, res) => {
    try {
        const { page, limit, fromDate, toDate, search, absent_attendance_pr_id: prId } = req.query;

        for (const [name, value] of Object.entries({ page, limit, absent_attendance_pr_id: prId })) {
            if (value && !isPositiveInt(value)) {
                return res.status(400).json({ success: false, message: `${name} must be a positive number` });
            }
        }

        for (const [name, value] of Object.entries({ fromDate, toDate })) {
            if (value && !isDate(value)) {
                return res.status(400).json({ success: false, message: `${name} must be YYYY-MM-DD` });
            }
        }

        if (fromDate && toDate && fromDate > toDate) {
            return res.status(400).json({ success: false, message: 'fromDate cannot be after toDate' });
        }

        const searchText = typeof search === 'string' ? search.trim() : '';
        if (searchText.length > 100) {
            return res.status(400).json({ success: false, message: 'search is too long' });
        }

        const where = {
    absent_attendance_is_active: true,
    absent_attendance_is_visible: true
};

        if (prId) where.absent_attendance_pr_id = Number(prId);

        if (fromDate || toDate) {
            where.absent_attendance_attendance_date = {
                ...(fromDate && { [Op.gte]: fromDate }),
                ...(toDate && { [Op.lte]: toDate })
            };
        }

        if (searchText) {
            where[Op.and] = [await buildSearchCondition(searchText)];
        }

        // No limit means "return everything" (kept for existing callers)
        const pageSize = limit ? Math.min(Number(limit), MAX_LIMIT) : null;
        const currentPage = pageSize && page ? Number(page) : 1;

        // Count runs without joins, so it is fast and not inflated by hasMany items
        const [count, rows] = await Promise.all([
            db.AbsentAttendance.count({ where }),
            db.AbsentAttendance.findAll({
                where,
                include: include(),
                order: [
                    ['absent_attendance_attendance_date', 'DESC'],
                    ['absent_attendance_record_id', 'DESC']
                ],
                ...(pageSize && {
                    limit: pageSize,
                    offset: (currentPage - 1) * pageSize
                })
            })
        ]);

        // Attach the shift for each row (only the current page is looked up)
        const plainRows = rows.map((r) => r.get({ plain: true }));
        const shiftMap = await getShiftMap(plainRows);

        const data = plainRows.map((r) => ({
            ...r,
            shift:
                shiftMap.get(
                    `${String(r.absent_attendance_emp_id ?? "").trim()}|${r.absent_attendance_attendance_date}`,
                ) ?? null,
        }));

        return res.status(200).json({
            success: true,
            data,
            pagination: {
                page: currentPage,
                limit: pageSize,
                total: count,
                totalRecords: count,
                totalPages: pageSize ? Math.ceil(count / pageSize) : (count ? 1 : 0)
            }
        });
    } catch (error) {
        console.error('getAbsentAttendance failed:', error);
        return res.status(500).json({ success: false, message: 'Failed to fetch absent attendance' });
    }
};

module.exports = { getAbsentAttendance };