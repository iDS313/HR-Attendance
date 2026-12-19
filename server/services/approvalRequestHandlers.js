const db = require("../models");
const { QueryTypes } = require("sequelize");
const approvalService = require("./approvalService");
const regularizationService = require("./attendanceRegularizationService");
const sendEmail = require("../utils/mailer");

async function getLeaveStatusId(name, transaction) {
  const rows = await db.sequelize.query(
    `SELECT ls_leave_status_id
       FROM public.leave_status
      WHERE LOWER(ls_leave_status_name) = LOWER($1)
        AND ls_is_active = TRUE
      LIMIT 1`,
    { bind: [name], transaction, type: QueryTypes.SELECT }
  );
  if (!rows.length) throw new Error(`Leave status '${name}' is not configured`);
  return rows[0].ls_leave_status_id;
}

async function lockLeave(requestId, transaction) {
  const rows = await db.sequelize.query(
    `SELECT lr.*, ls.ls_leave_status_name
       FROM public.leave_requests lr
       JOIN public.leave_status ls ON ls.ls_leave_status_id = lr.lr_status_id
      WHERE lr.lr_leave_request_id = $1
      FOR UPDATE OF lr`,
    { bind: [requestId], transaction, type: QueryTypes.SELECT }
  );
  if (!rows.length) throw Object.assign(new Error("Leave request not found"), { statusCode: 404 });
  return rows[0];
}

async function updateLeaveQuota(request, transaction, actorPrId, approve) {
  const days = Number(request.lr_total_days);
  if (!Number.isFinite(days) || days <= 0) throw new Error("Invalid leave request days");

  const rows = await db.sequelize.query(
    `SELECT lq_id, lq_pending_days, lq_used_days
       FROM public.leave_quota
      WHERE lq_pr_id = $1
        AND lq_leave_type_id = $2
        AND lq_leave_year = EXTRACT(YEAR FROM $3::date)
      FOR UPDATE`,
    {
      bind: [request.lr_pr_id, request.lr_leave_type_id, request.lr_from_date],
      transaction,
      type: QueryTypes.SELECT,
    }
  );
  if (!rows.length) throw new Error("Leave quota not found");

  const quota = rows[0];
  const pending = Number(quota.lq_pending_days || 0);
  if (pending < days) {
    throw Object.assign(new Error("Pending leave quota is insufficient"), { statusCode: 409 });
  }

  await db.sequelize.query(
    `UPDATE public.leave_quota
        SET lq_pending_days = $1,
            lq_used_days = $2,
            lq_updated_at = CURRENT_TIMESTAMP,
            lq_updated_by = $3
      WHERE lq_id = $4`,
    {
      bind: [
        pending - days,
        Number(quota.lq_used_days || 0) + (approve ? days : 0),
        actorPrId,
        quota.lq_id,
      ],
      transaction,
    }
  );
}

async function finishLeave({ requestId, actorPrId, remarks, transaction }, approved) {
  const request = await lockLeave(requestId, transaction);
  const currentStatus = String(request.ls_leave_status_name || "").toLowerCase();
  if (currentStatus !== "pending" && currentStatus !== "in review") {
    throw Object.assign(new Error(`Leave request is not pending (status: ${request.ls_leave_status_name})`), {
      statusCode: 409,
    });
  }

  await updateLeaveQuota(request, transaction, actorPrId, approved);
  const statusId = await getLeaveStatusId(approved ? "Approved" : "Rejected", transaction);
  await db.sequelize.query(
    `UPDATE public.leave_requests
        SET lr_status_id = $1,
            lr_approver_by = $2,
            lr_approver_at = CURRENT_TIMESTAMP,
            lr_approver_remark = $3,
            lr_ismailfromapprover = FALSE,
            lr_updated_at = CURRENT_TIMESTAMP,
            lr_updated_by = $2
      WHERE lr_leave_request_id = $4`,
    {
      bind: [statusId, actorPrId, remarks || null, requestId],
      transaction,
    }
  );

  const emailRows = await db.sequelize.query(
    `SELECT lr.request_id, lr.lr_from_date, lr.lr_to_date, lr.lr_total_days,
            lr.lr_reason, lr.lr_leave_request_id, lt.lt_leave_type_name,
            employee.or_emp_id, employee.or_official_email AS employee_email,
            employee_personal.pr_first_name, employee_personal.pr_last_name,
            manager.or_official_email AS manager_email
       FROM public.leave_requests lr
       JOIN public.leave_types lt ON lt.lt_leave_type_id = lr.lr_leave_type_id
       LEFT JOIN public.organizations employee ON employee.pr_id = lr.lr_pr_id
       LEFT JOIN public.personal employee_personal ON employee_personal.pr_id = lr.lr_pr_id
       LEFT JOIN public.organizations manager ON manager.or_id = employee.or_reporting_to_id
      WHERE lr.lr_leave_request_id = $1`,
    { bind: [requestId], transaction, type: QueryTypes.SELECT }
  );
  const emailData = emailRows[0];
  if (emailData) {
    approvalService.runAfterCommit(
      transaction,
      async () => {
        const status = approved ? "Approved" : "Rejected";
        const payload = {
          employee_name: [emailData.pr_first_name, emailData.pr_last_name].filter(Boolean).join(" "),
          employee_id: emailData.or_emp_id || "",
          leave_request_id: emailData.request_id || emailData.lr_leave_request_id,
          leave_type: emailData.lt_leave_type_name,
          from_date: emailData.lr_from_date,
          to_date: emailData.lr_to_date,
          total_days: emailData.lr_total_days,
          reason: emailData.lr_reason || "",
          status,
          approver_remark: remarks || "",
        };
        const recipients = [...new Set([emailData.employee_email, emailData.manager_email].filter(Boolean))];
        for (const recipient of recipients) {
          await sendEmail(
            recipient,
            `Leave request ${status.toLowerCase()} - ${payload.leave_request_id}`,
            recipient === emailData.manager_email ? "leave_request" : "leave_request_employee",
            payload
          );
        }
        await db.sequelize.query(
          `UPDATE public.leave_requests
              SET lr_ismailfromapprover = TRUE
            WHERE lr_leave_request_id = $1`,
          { bind: [requestId] }
        );
      },
      "leave status notification"
    );
  }
}

approvalService.registerRequestTypeHandler("LEAVE", {
  onFinalApproved: (context) => finishLeave(context, true),
  onRejected: (context) => finishLeave(context, false),
});

approvalService.registerRequestTypeHandler("REGULARIZATION", {
  onStepApproved: async ({ transaction, requestId, actorPrId, remarks }) => {
    await db.AttendanceRegularizationLog.create(
      {
        ar_id: requestId,
        action_by: actorPrId,
        action_role: "APPROVER",
        action: "APPROVED",
        remarks: remarks || null,
        action_at: new Date(),
      },
      { transaction }
    );
  },
  onFinalApproved: async (context) => {
    await regularizationService.finalizeWorkflowApproval(context);
  },
  onRejected: async ({ transaction, requestId, actorPrId, remarks }) => {
    const request = await db.AttendanceRegularization.findByPk(requestId, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!request) throw Object.assign(new Error("Regularization request not found"), { statusCode: 404 });
    if (!["PENDING_MANAGER", "PENDING_HR", "PENDING_APPROVAL"].includes(request.ar_status)) {
      throw Object.assign(new Error("Regularization request is not pending"), { statusCode: 409 });
    }
    const now = db.Sequelize.literal("(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')");
    await request.update(
      { ar_status: "REJECTED", ar_updated_by: actorPrId, ar_updated_at: now },
      { transaction }
    );
    await db.AttendanceRegularizationLog.create(
      {
        ar_id: requestId,
        action_by: actorPrId,
        action_role: "APPROVER",
        action: "REJECTED",
        remarks: remarks || null,
        action_at: now,
      },
      { transaction }
    );
  },
});
