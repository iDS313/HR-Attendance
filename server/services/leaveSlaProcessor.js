const {
  STEP,
  getHolidaySet,
  fillMissingDues,
  moveToNextStep,
  systemRejectChain,
} = require("./leaveWorkflowService");

const { getLeaveAttendanceConflict } = require("./leaveAttendanceCheck");
const { notifyLeaveEvent } = require("./leaveWorkflowNotifier"); // written next

const MAX_PER_RUN = 200;

/* Processes one due step inside the caller's open transaction. */
async function processDueStep(client, stepId, holidays, now) {
  // Locked row; SKIP LOCKED means another instance or an approver is already on it
  const { rows } = await client.query(
    `SELECT s.lrs_id,
            s.lrs_step_order,
            s.lrs_leave_request_id,
            lr.lr_pr_id,
            TO_CHAR(lr.lr_from_date, 'YYYY-MM-DD') AS from_date,
            TO_CHAR(lr.lr_to_date, 'YYYY-MM-DD') AS to_date,
            lr.lr_is_half_day
     FROM public.leave_request_steps s
     INNER JOIN public.leave_requests lr
       ON lr.lr_leave_request_id = s.lrs_leave_request_id
      AND lr.lr_current_step_order = s.lrs_step_order
     WHERE s.lrs_id = $1
       AND s.lrs_status = $2
       AND s.lrs_due_at <= NOW()
     FOR UPDATE OF s SKIP LOCKED`,
    [stepId, STEP.PENDING]
  );

  if (!rows.length) return null;

  const step = rows[0];
  const requestId = step.lrs_leave_request_id;
  const requesterPrId = step.lr_pr_id;

  // Attendance is the first priority: a mismatch rejects the request
  const conflict = await getLeaveAttendanceConflict(client, {
    empPrId: requesterPrId,
    fromDate: step.from_date,
    toDate: step.to_date,
    isHalfDay: step.lr_is_half_day === true,
  });

  if (conflict) {
    await systemRejectChain(client, { requestId, stepId, remark: conflict });
    return {
      counter: "systemRejected",
      notification: { event: "rejected_by_system", requestId, stepId, remark: conflict },
    };
  }

  // Record the system action on the step
  await client.query(
    `UPDATE public.leave_request_steps
     SET lrs_status = $2,
         lrs_acted_by = NULL,
         lrs_acted_at = CURRENT_TIMESTAMP,
         lrs_remark = $3
     WHERE lrs_id = $1
       AND lrs_status = $4`,
    [stepId, STEP.AUTO_APPROVED, "Auto-approved by system: SLA elapsed", STEP.PENDING]
  );

  // Advance the chain; moveToNextStep finalises when no step is left
  const result = await moveToNextStep(client, {
    requestId,
    requesterPrId,
    step: { lrs_id: stepId, lrs_step_order: step.lrs_step_order },
    byPerson: false,
    actorPrId: null,
    remark: "Auto-approved by system: SLA elapsed",
    holidays,
    now,
  });

  if (result.finished) {
    return {
      counter: "finalised",
      notification: { event: "final_approved_by_system", requestId, stepId },
    };
  }

  return {
    counter: "autoApproved",
    notification: {
      event: "step_auto_approved",
      requestId,
      stepId,
      nextStepId: result.next.lrs_id,
    },
  };
}

async function processLeaveSla(client) {
  const now = new Date();
  const holidays = await getHolidaySet(client);

  const summary = {
    backfilled: 0,
    reminders: 0,
    autoApproved: 0,
    systemRejected: 0,
    finalised: 0,
    failed: 0,
  };

  const notifications = [];

  // Backfilled steps get their due dates here
  summary.backfilled = await fillMissingDues(client, holidays);

  /* ---------- reminders (one per step) ---------- */
  const { rows: reminderRows } = await client.query(
    `SELECT lrs_id, lrs_leave_request_id
     FROM public.leave_request_steps
     WHERE lrs_status = $1
       AND lrs_reminder_sent_at IS NULL
       AND lrs_reminder_at <= NOW()
       AND lrs_due_at > NOW()
     ORDER BY lrs_reminder_at
     LIMIT $2`,
    [STEP.PENDING, MAX_PER_RUN]
  );

  for (const r of reminderRows) {
    const { rowCount } = await client.query(
      `UPDATE public.leave_request_steps
       SET lrs_reminder_sent_at = NOW()
       WHERE lrs_id = $1
         AND lrs_status = $2
         AND lrs_reminder_sent_at IS NULL`,
      [r.lrs_id, STEP.PENDING]
    );

    if (rowCount) {
      summary.reminders++;
      notifications.push({
        event: "reminder",
        requestId: r.lrs_leave_request_id,
        stepId: r.lrs_id,
      });
    }
  }

  /* ---------- steps past their SLA ---------- */
  const { rows: dueRows } = await client.query(
    `SELECT lrs_id
     FROM public.leave_request_steps
     WHERE lrs_status = $1
       AND lrs_due_at <= NOW()
     ORDER BY lrs_due_at
     LIMIT $2`,
    [STEP.PENDING, MAX_PER_RUN]
  );

  for (const due of dueRows) {
    try {
      await client.query("BEGIN");
      const outcome = await processDueStep(client, due.lrs_id, holidays, now);
      await client.query("COMMIT");

      if (outcome) {
        summary[outcome.counter]++;
        notifications.push(outcome.notification);
      }
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      summary.failed++;
      console.error(`[LEAVE SLA] step ${due.lrs_id} failed:`, error.message);
    }
  }

  /* ---------- emails, after all state is committed ---------- */
  for (const n of notifications) {
    try {
      await notifyLeaveEvent(client, n);
    } catch (error) {
      console.error(`[LEAVE SLA] notify ${n.event} failed:`, error.message);
    }
  }

  return summary;
}

module.exports = { processLeaveSla };