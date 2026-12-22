const { Op } = require('sequelize');
const db = require('../models');

const MAX_LIMIT = 500;
const DEFAULT_LIMIT = 20;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

// Report type -> model and column prefix (same names the admin reports use)
const REPORTS = {
    'late-early': { model: 'LateEarlyAttendance', prefix: 'late_early_attendance' },
    'half-day': { model: 'HalfDayAttendance', prefix: 'half_day_attendance' },
    'missing-punch': { model: 'MissingPunchAttendance', prefix: 'missing_punch_attendance' },
    absent: { model: 'AbsentAttendance', prefix: 'absent_attendance' }
};

const TYPE_LABELS = { PUNCH_IN: 'Punch In', PUNCH_OUT: 'Punch Out' };
const PERIODS = ['daily', 'weekly', 'monthly'];

const isPositiveInt = (v) => /^[1-9]\d*$/.test(v);

const isValidYmd = (v) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
    const d = new Date(`${v}T00:00:00Z`);
    return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};

const toYMD = (d) => d.toISOString().slice(0, 10);

const todayIST = () => toYMD(new Date(Date.now() + IST_OFFSET_MS));

const addDays = (ymd, n) => {
    const d = new Date(`${ymd}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return toYMD(d);
};

// Same range rules as the frontend: daily = the day, weekly = Mon to Sun, monthly = whole month
const resolveRange = (period, anchor) => {
    if (period === 'daily') return { from: anchor, to: anchor };

    const d = new Date(`${anchor}T00:00:00Z`);
    if (period === 'weekly') {
        const offset = (d.getUTCDay() + 6) % 7;
        const from = addDays(anchor, -offset);
        return { from, to: addDays(from, 6) };
    }

    const first = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
    return { from: toYMD(first), to: toYMD(last) };
};

// DATEONLY columns come back as strings, TIMESTAMP columns as Date objects
const ymd = (v) => {
    if (!v) return null;
    if (v instanceof Date) return toYMD(new Date(v.getTime() + IST_OFFSET_MS));
    return String(v).slice(0, 10);
};

// Punch time as 12-hour IST, e.g. "7:43 PM"
const fmtTime = (v) => {
    if (!v) return null;

    let h;
    let m;

    if (v instanceof Date) {
        const ist = new Date(v.getTime() + IST_OFFSET_MS);
        h = ist.getUTCHours();
        m = ist.getUTCMinutes();
    } else {
        const s = String(v).trim();

        // Plain TIME column, e.g. "19:43:00"
        const plain = s.match(/^(\d{2}):(\d{2})(:\d{2})?$/);
        if (plain) {
            h = Number(plain[1]);
            m = Number(plain[2]);
        } else {
            let x = s.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00');
            if (!/(Z|[+-]\d{2}:\d{2})$/i.test(x)) x += 'Z';
            const d = new Date(x);
            if (isNaN(d.getTime())) return null;
            const ist = new Date(d.getTime() + IST_OFFSET_MS);
            h = ist.getUTCHours();
            m = ist.getUTCMinutes();
        }
    }

    return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
};

// Expected hours as text, e.g. "9 hrs", "8 hrs 30 min"
const fmtHours = (v) => {
    if (v === null || v === undefined || v === '') return null;

    if (typeof v === 'object') {
        const h = Number(v.hours) || 0;
        const m = Number(v.minutes) || 0;
        return m ? `${h} hrs ${m} min` : `${h} hrs`;
    }

    const s = String(v).trim();
    const hm = s.match(/^(\d{1,2}):(\d{2})/);
    if (hm) {
        const h = Number(hm[1]);
        const m = Number(hm[2]);
        return m ? `${h} hrs ${m} min` : `${h} hrs`;
    }

    return `${s} hrs`;
};

// Leaves that overlap the range (cancelled ones are skipped)
const fetchLeaves = async (prId, from, to) => {
    const rows = await db.LeaveRequests.findAll({
        where: {
            lr_pr_id: prId,
            lr_cancelled_at: null,
            lr_from_date: { [Op.lte]: to },
            lr_to_date: { [Op.gte]: from }
        },
        include: [
            { model: db.LeaveStatus, as: 'status', required: false },
            { model: db.LeaveTypes, as: 'leaveType', required: false }
        ],
        order: [['lr_leave_request_id', 'ASC']]
    });

    return rows.map((row) => {
        const l = row.get({ plain: true });
        return {
            leave_id: l.lr_leave_request_id,
            leave_type: l.leaveType?.lt_leave_type_name ?? 'Leave',
            status: l.status?.ls_leave_status_name ?? 'Pending',
            request_date: ymd(l.lr_created_at),
            from_date: ymd(l.lr_from_date),
            to_date: ymd(l.lr_to_date)
        };
    });
};

// Regularizations by attendance date. The newest request for a date wins.
const fetchRegularizations = async (prId, from, to) => {
    const rows = await db.AttendanceRegularization.findAll({
        where: {
            ar_pr_id: prId,
            ar_attendance_date: { [Op.between]: [from, to] }
        },
        include: [
            { model: db.ApprovalStatus, as: 'statusMaster', required: false },
            { model: db.AttendanceRegularizationItem, as: 'items', required: false }
        ],
        order: [['ar_id', 'ASC']]
    });

    const map = new Map();
    rows.forEach((row) => {
        const r = row.get({ plain: true });
        const codes = [...new Set((r.items ?? []).map((i) => i.ari_type_code).filter(Boolean))];

        map.set(ymd(r.ar_attendance_date), {
            reg_id: r.ar_id,
            request_type: codes.length
                ? codes.map((c) => TYPE_LABELS[c] ?? c.replace(/_/g, ' ')).join(' & ')
                : 'Regularization',
            request_date: ymd(r.ar_created_at),
            status: r.statusMaster?.as_name ?? r.ar_status ?? 'Pending'
        });
    });

    return map;
};

// Converts one attendance row into the shape the frontend expects
const mapRow = (row, type, cfg, leaves, regMap) => {
    const r = row.get({ plain: true });
    const p = cfg.prefix;
    const f = (key) => r[`${p}_${key}`] ?? null;

    const date = ymd(f('attendance_date'));
    const missingType = String(f('type') ?? '').toUpperCase();
    const leave = leaves.find((l) => l.from_date <= date && date <= l.to_date) ?? null;

    return {
        date,
        expected_hours: fmtHours(f('expected_hours')),
        punch_in: fmtTime(f('punch_in')),
        punch_out: fmtTime(f('punch_out')),
        status: r.actionStatus?.action_status_name ?? 'Pending',
        background_color: r.actionStatus?.action_status_background_color ?? null,
        font_color: r.actionStatus?.action_status_font_color ?? null,
        late: {
            flagged: Boolean(f('is_late_come')),
            minutes: Number(f('late_minutes')) || 0
        },
        early_go: {
            flagged: Boolean(f('is_early_go')),
            minutes: Number(f('early_minutes')) || 0
        },
        missing: {
            in: type === 'missing-punch' && missingType === 'PUNCH_IN',
            out: type === 'missing-punch' && missingType === 'PUNCH_OUT'
        },
        regularization: regMap.get(date) ?? null,
        leave
    };
};

// GET /api/employee/attendance/my-reports/:type
// type: late-early | half-day | missing-punch | absent
// Query: period (daily|weekly|monthly), date (YYYY-MM-DD), fromDate + toDate, page, limit
const getMyAttendanceReport = async (req, res) => {
    try {
        const { type } = req.params;
        const cfg = REPORTS[type];
        if (!cfg) {
            return res.status(404).json({ success: false, message: 'Unknown report type' });
        }

        // Auth middleware sets req.user.emp_id (same as the admin attendance controller)
        const empId = req.user?.emp_id;
        if (!empId) {
            return res.status(401).json({ success: false, message: 'Not authenticated' });
        }

        // Leave, regularization and attendance tables are keyed by pr_id,
        // so look up the employee's pr_id from the employee ID
        const org = await db.Organizations.findOne({
            where: { or_emp_id: String(empId).trim() },
            attributes: ['pr_id'],
            raw: true
        });
        const prId = org?.pr_id;
        if (!prId) {
            return res.status(404).json({ success: false, message: 'Employee not found' });
        }

        const period = String(req.query.period || 'monthly').toLowerCase();
        const date = req.query.date?.trim() || '';
        const fromDate = req.query.fromDate?.trim() || '';
        const toDate = req.query.toDate?.trim() || '';
        const page = req.query.page?.toString().trim() || '';
        const limit = req.query.limit?.toString().trim() || '';

        if (!PERIODS.includes(period)) {
            return res.status(400).json({ success: false, message: 'period must be daily, weekly or monthly' });
        }
        if (date && !isValidYmd(date)) {
            return res.status(400).json({ success: false, message: 'Invalid date. Use YYYY-MM-DD.' });
        }
        if (Boolean(fromDate) !== Boolean(toDate)) {
            return res.status(400).json({ success: false, message: 'fromDate and toDate must be sent together.' });
        }
        if (fromDate && toDate) {
            if (!isValidYmd(fromDate) || !isValidYmd(toDate)) {
                return res.status(400).json({ success: false, message: 'Invalid fromDate or toDate. Use YYYY-MM-DD.' });
            }
            if (fromDate > toDate) {
                return res.status(400).json({ success: false, message: 'fromDate cannot be after toDate.' });
            }
        }
        if (page && !isPositiveInt(page)) {
            return res.status(400).json({ success: false, message: 'page must be a positive number' });
        }
        if (limit && !isPositiveInt(limit)) {
            return res.status(400).json({ success: false, message: 'limit must be a positive number' });
        }

        const today = todayIST();
        // A future date has no attendance yet, so use today instead of failing
        const anchor = date && date <= today ? date : today;

        const range = fromDate && toDate
            ? { from: fromDate, to: toDate }
            : resolveRange(period, anchor);

        const pageSize = Math.min(Number(limit) || DEFAULT_LIMIT, MAX_LIMIT);
        const currentPage = Number(page) || 1;

        const model = db[cfg.model];
        const where = {
            [`${cfg.prefix}_is_active`]: true,
            [`${cfg.prefix}_pr_id`]: prId,
            [`${cfg.prefix}_attendance_date`]: { [Op.between]: [range.from, range.to] }
        };

        const [count, rows, leaves, regMap] = await Promise.all([
            model.count({ where }),
            model.findAll({
                where,
                include: [
                    { model: db.ActionStatus, as: 'actionStatus', attributes: ['action_status_name'], required: false }
                ],
                order: [
                    [`${cfg.prefix}_attendance_date`, 'DESC'],
                    [`${cfg.prefix}_record_id`, 'DESC']
                ],
                limit: pageSize,
                offset: (currentPage - 1) * pageSize
            }),
            fetchLeaves(prId, range.from, range.to),
            fetchRegularizations(prId, range.from, range.to)
        ]);

        const data = rows.map((row) => mapRow(row, type, cfg, leaves, regMap));

        return res.status(200).json({
            success: true,
            data,
            range,
            pagination: {
                page: currentPage,
                limit: pageSize,
                total: count,
                totalRecords: count,
                totalPages: Math.max(1, Math.ceil(count / pageSize))
            }
        });
    } catch (error) {
        console.error('getMyAttendanceReport failed:', error);
        return res.status(500).json({ success: false, message: 'Failed to fetch attendance report' });
    }
};

module.exports = { getMyAttendanceReport };