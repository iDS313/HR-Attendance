const { Op, fn, col, where: sqlWhere } = require('sequelize');
const db = require('../models');

const MAX_LIMIT = 500;

const isDate = (v) =>
    /^\d{4}-\d{2}-\d{2}$/.test(v) &&
    !Number.isNaN(Date.parse(v)) &&
    new Date(v).toISOString().startsWith(v);

const isPositiveInt = (v) => /^[1-9]\d*$/.test(v);

const personName = ['pr_id', 'pr_first_name', 'pr_last_name'];

// The missing side is derived from the linked daily attendance row.
const MISSING_TYPE_FILTERS = {
    punch_in: {
        punch_in: { [Op.is]: null },
        punch_out: { [Op.not]: null }
    },
    punch_out: {
        punch_in: { [Op.not]: null },
        punch_out: { [Op.is]: null }
    }
};

const dailyAttendanceInclude = (type) => ({
    model: db.DailyAttendance,
    as: 'dailyAttendance',
    attributes: ['punch_in', 'punch_out'],
    required: Boolean(type),
    ...(type && { where: MISSING_TYPE_FILTERS[type] })
});

const include = (type) => [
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
    },
    dailyAttendanceInclude(type)
];

// Search by employee ID, first name, last name, or full name.
// Resolves matching pr_ids first, so employee search adds no report-query joins.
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
        missing_punch_attendance_pr_id: { [Op.in]: prIds.length ? prIds : [0] }
    };
};

// GET /api/missing-punch-attendance
// Query: page, limit, fromDate, toDate, search, type (punch_in | punch_out), missing_punch_attendance_pr_id, actionStatusId
const getMissingPunchAttendance = async (req, res) => {
    try {
        const {
            page, limit, fromDate, toDate, search, type,
            missing_punch_attendance_pr_id: prId,
            actionStatusId
        } = req.query;

        for (const [name, value] of Object.entries({
            page, limit, missing_punch_attendance_pr_id: prId, actionStatusId
        })) {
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

        if (type && !MISSING_TYPE_FILTERS[type]) {
            return res.status(400).json({ success: false, message: "type must be 'punch_in' or 'punch_out'" });
        }

        const searchText = typeof search === 'string' ? search.trim() : '';
        if (searchText.length > 100) {
            return res.status(400).json({ success: false, message: 'search is too long' });
        }

        const where = {  missing_punch_attendance_is_active: true, missing_punch_attendance_is_visible: true};

        if (prId) where.missing_punch_attendance_pr_id = Number(prId);
        if (actionStatusId) where.missing_punch_attendance_action_status = Number(actionStatusId);

        if (fromDate || toDate) {
            where.missing_punch_attendance_attendance_date = {
                ...(fromDate && { [Op.gte]: fromDate }),
                ...(toDate && { [Op.lte]: toDate })
            };
        }

        // Op.and keeps the search from overwriting the pr_id filter
        if (searchText) {
            where[Op.and] = [await buildSearchCondition(searchText)];
        }

        // No limit means "return everything" (kept for existing callers)
        const pageSize = limit ? Math.min(Number(limit), MAX_LIMIT) : null;
        const currentPage = pageSize && page ? Number(page) : 1;

        // The type filter uses the one-to-one daily-attendance relation.
        const [count, rows] = await Promise.all([
            db.MissingPunchAttendance.count({
                where,
                ...(type && { include: [dailyAttendanceInclude(type)] })
            }),
            db.MissingPunchAttendance.findAll({
                where,
                include: include(type),
                order: [
                    ['missing_punch_attendance_attendance_date', 'DESC'],
                    ['missing_punch_attendance_record_id', 'DESC']
                ],
                ...(pageSize && {
                    limit: pageSize,
                    offset: (currentPage - 1) * pageSize
                })
            })
        ]);

        return res.status(200).json({
            success: true,
            data: rows.map((row) => {
                const data = row.toJSON();
                const attendance = data.dailyAttendance;
                if (attendance?.punch_in == null && attendance?.punch_out != null) {
                    data.missing_punch_attendance_type = 'PUNCH_IN';
                } else if (attendance?.punch_in != null && attendance?.punch_out == null) {
                    data.missing_punch_attendance_type = 'PUNCH_OUT';
                } else {
                    data.missing_punch_attendance_type = null;
                }
                delete data.dailyAttendance;
                return data;
            }),
            pagination: {
                page: currentPage,
                limit: pageSize,
                total: count,
                totalRecords: count,
                totalPages: pageSize ? Math.ceil(count / pageSize) : (count ? 1 : 0)
            }
        });
    } catch (error) {
        console.error('getMissingPunchAttendance failed:', error);
        return res.status(500).json({ success: false, message: 'Failed to fetch missing punch attendance' });
    }
};

module.exports = { getMissingPunchAttendance };