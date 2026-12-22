const { Op, fn, col, where: sqlWhere } = require('sequelize');
const db = require('../models');

const MAX_LIMIT = 500;

const isDate = (v) =>
    /^\d{4}-\d{2}-\d{2}$/.test(v) &&
    !Number.isNaN(Date.parse(v)) &&
    new Date(v).toISOString().startsWith(v);

const isPositiveInt = (v) => /^[1-9]\d*$/.test(v);

const include = () => [
    {
        model: db.ActionStatus,
        as: 'actionStatus',
        attributes: [
            'action_status_record_id',
            'action_status_name'
        ],
        required: false
    },
    {
        model: db.Personal,
        as: 'employee',
        attributes: [
            'pr_id',
            'pr_first_name',
            'pr_last_name',
            'pr_email',
            'pr_contact',
            'pr_profile_image'
        ],
        required: false
    },
    {
        model: db.Organizations,
        as: 'organization',
        attributes: [
            'or_id',
            'pr_id',
            'or_emp_id',
            'or_official_email',
            'or_official_contact',
            'or_department_id',
            'or_designation_id',
            'or_reporting_to_id',
            'or_joining_date'
        ],
        required: false
    },
    {
        model: db.LeaveRequests,
        as: 'leaveRequest',
        required: false,
        include: [
            {
                model: db.LeaveStatus,
                as: 'status',
                required: false
            },
            {
                model: db.LeaveTypes,
                as: 'leaveType',
                required: false
            },
            {
                model: db.Personal,
                as: 'approver',
                attributes: [
                    'pr_id',
                    'pr_first_name',
                    'pr_last_name'
                ],
                required: false
            }
        ]
    }
];

// Search by employee ID, first name, last name or full name.
const buildSearchCondition = async (search) => {
    const term = `%${search}%`;

    const [people, orgs] = await Promise.all([
        db.Personal.findAll({
            attributes: ['pr_id'],
            where: {
                [Op.or]: [
                    {
                        pr_first_name: {
                            [Op.iLike]: term
                        }
                    },
                    {
                        pr_last_name: {
                            [Op.iLike]: term
                        }
                    },
                    sqlWhere(
                        fn(
                            'concat',
                            col('pr_first_name'),
                            ' ',
                            col('pr_last_name')
                        ),
                        {
                            [Op.iLike]: term
                        }
                    )
                ]
            },
            raw: true
        }),

        db.Organizations.findAll({
            attributes: ['pr_id'],
            where: {
                or_emp_id: {
                    [Op.iLike]: term
                }
            },
            raw: true
        })
    ]);

    const prIds = [
        ...new Set(
            [...people, ...orgs]
                .map((p) => p.pr_id)
                .filter(Boolean)
        )
    ];

    return {
        [Op.or]: [
            {
                unpaid_leave_attendance_emp_id: {
                    [Op.iLike]: term
                }
            },
            {
                unpaid_leave_attendance_pr_id: {
                    [Op.in]: prIds.length ? prIds : [0]
                }
            }
        ]
    };
};

// GET /api/unpaid-leave-attendance
const getUnpaidLeaveAttendance = async (req, res) => {
    try {
        const {
            page,
            limit,
            fromDate,
            toDate,
            search,
            unpaid_leave_attendance_pr_id: prId,
            action_status
        } = req.query;

        // Validate numeric query parameters.
        for (const [name, value] of Object.entries({
            page,
            limit,
            unpaid_leave_attendance_pr_id: prId,
            action_status
        })) {
            if (value && !isPositiveInt(value)) {
                return res.status(400).json({
                    success: false,
                    message: `${name} must be a positive number`
                });
            }
        }

        // Validate date filters.
        for (const [name, value] of Object.entries({
            fromDate,
            toDate
        })) {
            if (value && !isDate(value)) {
                return res.status(400).json({
                    success: false,
                    message: `${name} must be YYYY-MM-DD`
                });
            }
        }

        if (fromDate && toDate && fromDate > toDate) {
            return res.status(400).json({
                success: false,
                message: 'fromDate cannot be after toDate'
            });
        }

        const searchText =
            typeof search === 'string' ? search.trim() : '';

        if (searchText.length > 100) {
            return res.status(400).json({
                success: false,
                message: 'Search is too long'
            });
        }

        const where = {
            unpaid_leave_attendance_is_active: true
        };

        if (prId) {
            where.unpaid_leave_attendance_pr_id = Number(prId);
        }

        if (action_status) {
            where.unpaid_leave_attendance_action_status =
                Number(action_status);
        }

        if (fromDate || toDate) {
            where.unpaid_leave_attendance_date = {
                ...(fromDate && {
                    [Op.gte]: fromDate
                }),
                ...(toDate && {
                    [Op.lte]: toDate
                })
            };
        }

        if (searchText) {
            where[Op.and] = [
                await buildSearchCondition(searchText)
            ];
        }

        const pageSize = limit
            ? Math.min(Number(limit), MAX_LIMIT)
            : null;

        const currentPage =
            pageSize && page ? Number(page) : 1;

        const [count, rows] = await Promise.all([
            db.UnpaidLeaveAttendance.count({
                where
            }),

            db.UnpaidLeaveAttendance.findAll({
                where,
                include: include(),

                order: [
                    [
                        'unpaid_leave_attendance_date',
                        'DESC'
                    ],
                    [
                        'unpaid_leave_attendance_record_id',
                        'DESC'
                    ]
                ],

                ...(pageSize && {
                    limit: pageSize,
                    offset: (currentPage - 1) * pageSize
                })
            })
        ]);

        return res.status(200).json({
            success: true,
            message: 'Unpaid leave attendance fetched successfully',

            data: rows,

            pagination: {
                page: currentPage,
                limit: pageSize,
                total: count,
                totalRecords: count,
                totalPages: pageSize
                    ? Math.ceil(count / pageSize)
                    : (count ? 1 : 0)
            }
        });

    } catch (error) {
        console.error(
            'getUnpaidLeaveAttendance failed:',
            error
        );

        return res.status(500).json({
            success: false,
            message: 'Failed to fetch unpaid leave attendance'
        });
    }
};

module.exports = {
    getUnpaidLeaveAttendance
};