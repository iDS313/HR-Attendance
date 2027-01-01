/*
 * Leave workflow notifier
 *
 * notifyLeaveEvent(queryable, { event, requestId, stepId?, nextStepId? })
 *   queryable : the pool (db) or a client. Call it AFTER the transaction commits,
 *               so an email failure can never roll back workflow state.
 *
 * Every event uses email_templates/leave_workflow.html. Each recipient gets
 * their own email, greeted by name. Failures are logged, never thrown.
 */

const sendEmail = require("../utils/mailer");
const { STEP } = require("./leaveWorkflowService");

const TEMPLATE_NAME = "leave_workflow";

const STEP_LABEL = {
    [STEP.NOT_STARTED]: "Not Started",
    [STEP.PENDING]: "Pending",
    [STEP.APPROVED]: "Approved",
    [STEP.AUTO_APPROVED]: "Auto-Approved by System",
    [STEP.REJECTED]: "Rejected",
    [STEP.SKIPPED]: "Skipped",
    [STEP.CANCELLED]: "Cancelled",
};

// Statuses that count as "took part in the chain"
const ACTED = [STEP.APPROVED, STEP.AUTO_APPROVED, STEP.REJECTED];
const CANCEL_SCOPE = [STEP.APPROVED, STEP.AUTO_APPROVED, STEP.REJECTED, STEP.PENDING, STEP.CANCELLED];

/* ============================================================
   Formatting helpers
============================================================ */

// "$" is escaped too, because sendEmail's String.replace treats "$&" etc. specially
const escapeHtml = (value) =>
    String(value ?? "-").replace(/[&<>"'$]/g, (ch) => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
        "$": "&#36;",
    }[ch]));

const fmtDate = (value) => {
    if (!value) return "-";
    const [y, m, d] = String(value).slice(0, 10).split("-");
    return `${d}-${m}-${y}`;
};

const fmtDateTime = (value) => {
    if (!value) return "-";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "-";
    return new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Kolkata",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: true,
    })
        .format(date)
        .replace(/\//g, "-")
        .replace(",", "")
        .toUpperCase();
};

/* ============================================================
   Data loaders
============================================================ */

async function getPerson(q, prId) {
    if (!prId) return null;

    const { rows } = await q.query(
        `SELECT
       TRIM(COALESCE(p.pr_first_name, '') || ' ' || COALESCE(p.pr_last_name, '')) AS name,
       o.or_emp_id AS emp_id,
       COALESCE(o.or_official_email, p.pr_email) AS email
     FROM public.personal p
     LEFT JOIN LATERAL (
       SELECT or_emp_id, or_official_email
       FROM public.organizations
       WHERE pr_id = p.pr_id AND or_is_active = TRUE
       ORDER BY or_id DESC
       LIMIT 1
     ) o ON TRUE
     WHERE p.pr_id = $1`,
        [prId]
    );

    if (!rows.length) return null;

    return {
        pr_id: Number(prId),
        name: rows[0].name || rows[0].emp_id || "Employee",
        emp_id: rows[0].emp_id,
        email: rows[0].email || null,
    };
}

async function getRoleName(q, roleId) {
    const { rows } = await q.query(
        `SELECT rm_role_name FROM public.usr_role_master WHERE rm_role_id = $1`,
        [roleId]
    );
    return rows[0]?.rm_role_name || `Role ${roleId}`;
}

async function getRoleHolderIds(q, roleId) {
    const { rows } = await q.query(
        `SELECT DISTINCT urr.pr_id
     FROM public.user_role_relation urr
     INNER JOIN public.organizations o
       ON o.pr_id = urr.pr_id AND o.or_is_active = TRUE
     WHERE urr.rl_role_id = $1`,
        [roleId]
    );
    return rows.map((r) => Number(r.pr_id));
}

async function loadContext(q, requestId) {
    const { rows } = await q.query(
        `SELECT
       lr.lr_leave_request_id,
       lr.request_id,
       lr.lr_pr_id,
       lr.lr_total_days,
       lr.lr_reason,
       lr.lr_applied_at,
       lr.lr_approver_remark,
       lr.lr_cancellation_reason,
       lr.lr_updated_by,
       TO_CHAR(lr.lr_from_date, 'YYYY-MM-DD') AS from_date,
       TO_CHAR(lr.lr_to_date, 'YYYY-MM-DD') AS to_date,
       lt.lt_leave_type_name
     FROM public.leave_requests lr
     INNER JOIN public.leave_types lt ON lt.lt_leave_type_id = lr.lr_leave_type_id
     WHERE lr.lr_leave_request_id = $1`,
        [requestId]
    );

    if (!rows.length) return null;

    const { rows: steps } = await q.query(
        `SELECT *
     FROM public.leave_request_steps
     WHERE lrs_leave_request_id = $1
     ORDER BY lrs_step_order`,
        [requestId]
    );

    return {
        r: rows[0],
        steps,
        requester: await getPerson(q, rows[0].lr_pr_id),
    };
}

/* ============================================================
   Step helpers
============================================================ */

// Who must act on an open step: one person, or every holder of a role queue
async function openStepRecipients(q, step) {
    if (!step) return [];
    if (step.lrs_approver_pr_id) return [Number(step.lrs_approver_pr_id)];
    if (step.lrs_approver_role_id) return getRoleHolderIds(q, step.lrs_approver_role_id);
    return [];
}

// Everyone who took part in the chain with one of the given statuses
function chainApproverIds(steps, statuses) {
    const ids = new Set();
    for (const s of steps) {
        if (!statuses.includes(s.lrs_status)) continue;
        const prId = s.lrs_acted_by ?? s.lrs_approver_pr_id;
        if (prId) ids.add(Number(prId));
    }
    return [...ids];
}

// Display name for a step: the person who acted or is assigned, else the role queue
async function stepApproverLabel(q, step) {
    const prId = step.lrs_acted_by ?? step.lrs_approver_pr_id;
    if (prId) {
        const person = await getPerson(q, prId);
        if (person) return person.name;
    }
    if (step.lrs_approver_role_id) {
        return `${await getRoleName(q, step.lrs_approver_role_id)} (any member)`;
    }
    return "-";
}

async function buildProgressRows(q, steps) {
    const html = [];
    for (const s of steps) {
        const approver = await stepApproverLabel(q, s);
        html.push(
            `<tr>
         <td>${s.lrs_step_order}</td>
         <td>${escapeHtml(approver)}</td>
         <td><strong>${escapeHtml(STEP_LABEL[s.lrs_status] || s.lrs_status)}</strong></td>
         <td>${escapeHtml(fmtDateTime(s.lrs_acted_at))}</td>
       </tr>`
        );
    }
    return html.join("\n");
}

/* ============================================================
   Message content per event
============================================================ */

function compose(event, ctx, d) {
    const id = ctx.r.request_id || ctx.r.lr_leave_request_id;
    const n = d.stepNo;

    const messages = {
        submitted: {
            subject: `Leave Request Submitted - ${id}`,
            label: "Pending",
            cls: "status-pending",
            heading: "Leave Request Submitted",
            intro: "Your leave request has been submitted and is waiting for approval.",
            action: "No action is required from you. We will notify you at every step.",
        },

        step_assigned: {
            subject: `Leave Request - ${id}`,
            label: "Pending Your Approval",
            cls: "status-pending",
            heading: "Leave Request",
            intro: "A leave request has reached your approval step and is waiting for your action.",
            action: "Please review this request and approve or reject it within 48 working hours.",
        },

        step_approved: {
            subject: `Leave Step Approved - ${id}`,
            label: "Step Approved",
            cls: "status-approved",
            heading: "Leave Step Approved",
            intro: `Your leave request has been approved at step ${n} by ${d.actorName} and has moved to the next approver.`,
            action: "No action is required from you. We will notify you when the request is finalised.",
        },

        step_auto_approved: {
            subject: `Leave Step Auto-Approved - ${id}`,
            label: "Auto-Approved by System",
            cls: "status-system",
            heading: "Leave Step Auto-Approved",
            intro: `Step ${n} (${d.approverName}) did not act within 48 working hours, so the system has approved this step and moved the request forward.`,
            action: "No action is required from you.",
        },

        reminder: {
            subject: `Reminder: Leave Request - ${id}`,
            label: "Reminder: SLA Ending Soon",
            cls: "status-reminder",
            heading: "Leave Request Reminder",
            intro: "This leave request is still waiting for your action.",
            action: "Please act on this request within the next 24 working hours. After that, the system will approve it automatically and move it to the next step.",
        },

        rejected: {
            subject: `Leave Request Rejected - ${id}`,
            label: "Rejected",
            cls: "status-rejected",
            heading: "Leave Request Rejected",
            intro: `Your leave request was rejected at step ${n} by ${d.actorName}.`,
            action: `Remark: ${d.remark}`,
        },

        rejected_by_system: {
            subject: `Leave Request Rejected - ${id}`,
            label: "Rejected by System",
            cls: "status-rejected",
            heading: "Leave Request Rejected",
            intro: "Your leave request was rejected by the system because the attendance records do not support the requested leave.",
            action: `Reason: ${d.remark}. Please contact HR if you believe this is incorrect.`,
        },

        final_approved: {
            subject: `Leave Request Approved - ${id}`,
            label: "Approved",
            cls: "status-approved",
            heading: "Leave Request Approved",
            intro: `Your leave request has been approved by ${d.actorName} and is now final.`,
            action: "Your leave balance has been updated.",
        },

        final_approved_by_system: {
            subject: `Leave Request Approved - ${id}`,
            label: "Approved by System",
            cls: "status-system",
            heading: "Leave Request Approved",
            intro: "Your leave request has been approved by the system because the final approver did not act within 48 working hours.",
            action: "Your leave balance has been updated.",
        },

        cancelled: {
            subject: `Leave Request Cancelled - ${id}`,
            label: "Cancelled",
            cls: "status-cancelled",
            heading: "Leave Request Cancelled",
            intro: `This leave request has been cancelled by ${d.actorName}.`,
            action: `Reason: ${d.cancellationReason}`,
        },
        edited: {
            subject: `Leave Request Updated - ${id}`,
            label: "Pending",
            cls: "status-pending",
            heading: "Leave Request Updated",
            intro: "Your leave request has been updated and sent for approval again. The approval chain has restarted.",
            action: "No action is required from you. We will notify you at every step.",
        },
    };

    const msg = messages[event];
    if (!msg) throw new Error(`Unknown leave event: ${event}`);
    return msg;
}

/* ============================================================
   Recipients per event
============================================================ */

async function resolveSends(q, event, ctx, step, nextStep) {
    const requesterId = ctx.requester?.pr_id ?? null;
    const sends = [];

    switch (event) {
        case "submitted":
            sends.push({ event, prIds: [requesterId] });
            break;

        case "edited":
            sends.push({ event, prIds: [requesterId] });
            break;

        case "step_assigned":
        case "reminder":
            sends.push({ event, prIds: await openStepRecipients(q, step) });
            break;

        case "step_approved":
        case "step_auto_approved":
            sends.push({ event, prIds: [requesterId] });
            // The next approver is told their step has started
            if (nextStep) {
                sends.push({ event: "step_assigned", prIds: await openStepRecipients(q, nextStep) });
            }
            break;

        case "rejected":
        case "rejected_by_system":
        case "final_approved":
        case "final_approved_by_system":
            sends.push({
                event,
                prIds: [requesterId, ...chainApproverIds(ctx.steps, ACTED)],
            });
            break;

        case "cancelled":
            sends.push({
                event,
                prIds: [requesterId, ...chainApproverIds(ctx.steps, CANCEL_SCOPE)],
            });
            break;

        default:
            throw new Error(`Unknown leave event: ${event}`);
    }

    return sends;
}

/* ============================================================
   Template data
============================================================ */

function buildTemplateData(ctx, person, msg, progressRowsHtml) {
    const { r, requester } = ctx;

    return {
        email_title: escapeHtml(msg.heading),
        email_heading: escapeHtml(msg.heading),
        recipient_name: escapeHtml(person.name),
        intro_message: escapeHtml(msg.intro),
        status_class: msg.cls,
        status_label: escapeHtml(msg.label),
        employee_name: escapeHtml(requester?.name),
        employee_id: escapeHtml(requester?.emp_id || "-"),
        employee_email: escapeHtml(requester?.email || "-"),
        request_id: escapeHtml(r.request_id || r.lr_leave_request_id),
        applied_at: escapeHtml(fmtDateTime(r.lr_applied_at)),
        leave_type: escapeHtml(r.lt_leave_type_name),
        from_date: escapeHtml(fmtDate(r.from_date)),
        to_date: escapeHtml(fmtDate(r.to_date)),
        total_days: escapeHtml(Number(r.lr_total_days)),
        reason: escapeHtml(r.lr_reason || "No reason provided"),
        step_progress_rows: progressRowsHtml, // already escaped per cell
        action_message: escapeHtml(msg.action),
    };
}

/* ============================================================
   Entry point
============================================================ */

async function notifyLeaveEvent(q, { event, requestId, stepId = null, nextStepId = null }) {
    const ctx = await loadContext(q, requestId);
    if (!ctx || !ctx.requester) {
        console.error(`[LEAVE NOTIFY] Request ${requestId} or requester not found (${event})`);
        return;
    }

    const step = stepId
        ? ctx.steps.find((s) => String(s.lrs_id) === String(stepId))
        : null;
    const nextStep = nextStepId
        ? ctx.steps.find((s) => String(s.lrs_id) === String(nextStepId))
        : null;

    // Actor: the cancelling user for cancellations, otherwise the person who acted on the step
    const actorPrId = event === "cancelled" ? ctx.r.lr_updated_by : step?.lrs_acted_by;
    const actor = actorPrId ? await getPerson(q, actorPrId) : null;

    const msgData = {
        stepNo: step?.lrs_step_order ?? "-",
        approverName: step ? await stepApproverLabel(q, step) : "-",
        actorName: actor?.name || "the approver",
        remark: step?.lrs_remark || ctx.r.lr_approver_remark || "No remark provided",
        cancellationReason: ctx.r.lr_cancellation_reason || "No cancellation reason provided",
    };

    const progressRowsHtml = await buildProgressRows(q, ctx.steps);
    const sends = await resolveSends(q, event, ctx, step, nextStep);

    for (const send of sends) {
        const recipientIds = [...new Set(send.prIds.filter(Boolean).map(Number))];

        for (const prId of recipientIds) {
            const person = await getPerson(q, prId);

            if (!person?.email) {
                console.warn(`[LEAVE NOTIFY] No email for pr_id=${prId} (${send.event}, request ${requestId})`);
                continue;
            }

            const msg = compose(send.event, ctx, msgData);

            try {
                await sendEmail(
                    person.email,
                    msg.subject,
                    TEMPLATE_NAME,
                    buildTemplateData(ctx, person, msg, progressRowsHtml)
                );
            } catch (error) {
                console.error(
                    `[LEAVE NOTIFY] ${send.event} request=${requestId} to=${person.email}:`,
                    error.message
                );
            }
        }
    }
}

module.exports = { notifyLeaveEvent };