const { Op } = require('sequelize');
const db = require('../models');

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

// GET /api/late-early-attendance  (all query params optional)
const getLateEarlyAttendance = async (req, res) => {
    try {
        const {
            page, limit, fromDate, toDate,
            late_early_attendance_pr_id: prId, actionStatusId, type
        } = req.query;

        for (const [name, value] of Object.entries({
            page, limit, late_early_attendance_pr_id: prId, actionStatusId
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
        if (type && !['late', 'early'].includes(type)) {
            return res.status(400).json({ success: false, message: "type must be 'late' or 'early'" });
        }

        const where = { late_early_attendance_is_active: true };
        if (prId) where.late_early_attendance_pr_id = Number(prId);
        if (actionStatusId) where.late_early_attendance_action_status = Number(actionStatusId);
        if (type === 'late') where.late_early_attendance_is_late_come = true;
        if (type === 'early') where.late_early_attendance_is_early_go = true;
        if (fromDate || toDate) {
            where.late_early_attendance_attendance_date = {
                ...(fromDate && { [Op.gte]: fromDate }),
                ...(toDate && { [Op.lte]: toDate })
            };
        }

        const pageSize = limit ? Number(limit) : null;
        const currentPage = pageSize && page ? Number(page) : 1;

        const [count, rows] = await Promise.all([
            db.LateEarlyAttendance.count({ where }),
            db.LateEarlyAttendance.findAll({
                where,
                include: include(),
                order: [
                    ['late_early_attendance_attendance_date', 'DESC'],
                    ['late_early_attendance_record_id', 'DESC']
                ],
                ...(pageSize && { limit: pageSize, offset: (currentPage - 1) * pageSize })
            })
        ]);

        return res.status(200).json({
            success: true,
            data: rows,
            pagination: {
                totalRecords: count,
                page: currentPage,
                limit: pageSize,
                totalPages: pageSize ? Math.ceil(count / pageSize) : (count ? 1 : 0)
            }
        });
    } catch (error) {
        console.error('getLateEarlyAttendance failed:', error);
        return res.status(500).json({ success: false, message: 'Failed to fetch late/early attendance' });
    }
};

module.exports = { getLateEarlyAttendance };