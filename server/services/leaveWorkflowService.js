/*
 * Leave workflow engine
 *
 * SLA       : 48 hours = 2 working days (each working day = 24 hours)
 * Working day: any day except Sunday and active rows in `holidays`
 * Reminder  : 1 working day after the step starts (24 hours before SLA ends)
 * Timezone  : all calendar maths in IST (+05:30, no DST)
 */

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const REMINDER_WORKING_DAYS = 1;

const STEP = {
  NOT_STARTED: "NOT_STARTED",
  PENDING: "PENDING",
  APPROVED: "APPROVED",
  AUTO_APPROVED: "AUTO_APPROVED",
  REJECTED: "REJECTED",
  SKIPPED: "SKIPPED",
  CANCELLED: "CANCELLED",
};

const httpError = (message, statusCode = 400) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

/* ============================================================
   Status and holiday helpers
============================================================ */

async function getStatusId(client, name) {
  const { rows } = await client.query(
    `SELECT ls_leave_status_id
     FROM public.leave_status
     WHERE LOWER(ls_leave_status_name) = LOWER($1)
       AND ls_is_active = TRUE
     LIMIT 1`,
    [name]
  );
  if (!rows.length) {
    throw httpError(`Leave status '${name}' is not configured.`, 500);
  }
  return rows[0].ls_leave_status_id;
}

async function getHolidaySet(client) {
  const { rows } = await client.query(
    `SELECT TO_CHAR(holiday_date, 'YYYY-MM-DD') AS d
     FROM public.holidays
     WHERE is_active IS NOT FALSE`
  );
  return new Set(rows.map((r) => r.d));
}

/* Adds N working days to `from`, keeping the same IST clock time. */
function dueAfterWorkingDays(from, workingDays, holidays) {
  const istMs = from.getTime() + IST_OFFSET_MS;
  const istDayStart = Math.floor(istMs / DAY_MS) * DAY_MS;
  const timeOfDayMs = istMs - istDayStart;

  let cursor = istDayStart;
  let counted = 0;

  while (counted < workingDays) {
    cursor += DAY_MS;
    const day = new Date(cursor);
    const ymd = day.toISOString().slice(0, 10);
    if (day.getUTCDay() !== 0 && !holidays.has(ymd)) {
      counted += 1;
    }
  }

  return new Date(cursor + timeOfDayMs - IST_OFFSET_MS);
}

/* ============================================================
   Chain configuration (template lookup)
============================================================ */

/* Returns the template that applies to an employee, or null for the default chain. */
async function findWinningTemplate(client, requesterPrId) {
  const { rows: empRows } = await client.query(
    `SELECT o.or_designation_id, o.or_department_id
     FROM public.organizations o
     WHERE o.pr_id = $1 AND o.or_is_active = TRUE
     ORDER BY o.or_id DESC
     LIMIT 1`,
    [requesterPrId]
  );
  const emp = empRows[0] || {};

  const { rows: roleRows } = await client.query(
    `SELECT rl_role_id FROM public.user_role_relation WHERE pr_id = $1`,
    [requesterPrId]
  );
  const roleIds = roleRows.map((r) => Number(r.rl_role_id));

  // Precedence: employee > designation > department > role.
  // Among several role templates, the lowest priority number wins.
  const { rows } = await client.query(
    `SELECT lwt_id, lwt_scope_type, lwt_scope_id, lwt_name, lwt_priority
     FROM public.leave_workflow_templates
     WHERE lwt_is_active = TRUE
       AND (
            (lwt_scope_type = 'EMPLOYEE'    AND lwt_scope_id = $1)
         OR (lwt_scope_type = 'DESIGNATION' AND lwt_scope_id = $2)
         OR (lwt_scope_type = 'DEPARTMENT'  AND lwt_scope_id = $3)
         OR (lwt_scope_type = 'ROLE'        AND lwt_scope_id = ANY($4::int[]))
       )
     ORDER BY
       CASE lwt_scope_type
         WHEN 'EMPLOYEE' THEN 1
         WHEN 'DESIGNATION' THEN 2
         WHEN 'DEPARTMENT' THEN 3
         ELSE 4
       END,
       lwt_priority ASC,
       lwt_id ASC
     LIMIT 1`,
    [
      requesterPrId,
      emp.or_designation_id ?? null,
      emp.or_department_id ?? null,
      roleIds,
    ]
  );

  return rows[0] || null;
}

/* Steps for an employee: the winning template, or the default chain. */
async function findTemplateSteps(client, requesterPrId) {
  const template = await findWinningTemplate(client, requesterPrId);

  if (!template) {
    // Default: single step, requester's reporting-to manager
    return [{
      lws_step_order: 1,
      lws_approver_type: "REPORTING_TO",
      lws_approver_role_id: null,
      lws_approver_pr_id: null,
      lws_sla_working_hours: 48,
    }];
  }

  const { rows } = await client.query(
    `SELECT lws_step_order, lws_approver_type, lws_approver_role_id,
            lws_approver_pr_id, lws_sla_working_hours
     FROM public.leave_workflow_steps
     WHERE lws_template_id = $1
     ORDER BY lws_step_order`,
    [template.lwt_id]
  );
  return rows;
}

/* Copies the chain into leave_request_steps at submission time. */
async function createChainSnapshot(client, requestId, requesterPrId) {
  const steps = await findTemplateSteps(client, requesterPrId);

  for (const s of steps) {
    await client.query(
      `INSERT INTO public.leave_request_steps
       (lrs_leave_request_id, lrs_step_order, lrs_approver_type,
        lrs_approver_pr_id, lrs_approver_role_id, lrs_sla_working_hours, lrs_status)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        requestId,
        s.lws_step_order,
        s.lws_approver_type,
        s.lws_approver_pr_id,
        s.lws_approver_role_id,
        s.lws_sla_working_hours,
        STEP.NOT_STARTED,
      ]
    );
  }
}

/* ============================================================
   Approver resolution
============================================================ */

async function getLastActor(client, requestId, requesterPrId) {
  const { rows } = await client.query(
    `SELECT COALESCE(lrs_acted_by, lrs_approver_pr_id) AS pr_id
     FROM public.leave_request_steps
     WHERE lrs_leave_request_id = $1
       AND lrs_status IN ('APPROVED', 'AUTO_APPROVED')
       AND COALESCE(lrs_acted_by, lrs_approver_pr_id) IS NOT NULL
     ORDER BY lrs_step_order DESC
     LIMIT 1`,
    [requestId]
  );
  return rows[0]?.pr_id ?? requesterPrId;
}

/*
 * Approvers who have already taken part in this chain, or who hold an open step.
 * Future (NOT_STARTED) and skipped steps are ignored, so an employee
 * assigned to a later step is not excluded before their turn.
 */
async function getChainPrIds(client, requestId, requesterPrId) {
  const { rows } = await client.query(
    `SELECT DISTINCT COALESCE(lrs_acted_by, lrs_approver_pr_id) AS pr_id
     FROM public.leave_request_steps
     WHERE lrs_leave_request_id = $1
       AND lrs_status IN ('PENDING', 'APPROVED', 'AUTO_APPROVED', 'REJECTED')
       AND COALESCE(lrs_acted_by, lrs_approver_pr_id) IS NOT NULL`,
    [requestId]
  );

  const ids = new Set(rows.map((r) => Number(r.pr_id)));
  ids.add(Number(requesterPrId));
  return ids;
}

async function isActiveEmployee(client, prId) {
  const { rows } = await client.query(
    `SELECT 1 FROM public.organizations
     WHERE pr_id = $1 AND or_is_active = TRUE
     LIMIT 1`,
    [prId]
  );
  return rows.length > 0;
}

/*
 * Returns { pr_id, role_id } or null when the step must be skipped.
 * Skip reasons: approver inactive / missing, or duplicate in the chain.
 */
async function resolveStepApprover(client, step, lastActorPrId, excluded) {
  if (step.lrs_approver_type === "ROLE") {
    const { rows } = await client.query(
      `SELECT 1
       FROM public.user_role_relation urr
       INNER JOIN public.organizations o
         ON o.pr_id = urr.pr_id AND o.or_is_active = TRUE
       WHERE urr.rl_role_id = $1
         AND urr.pr_id <> ALL($2::int[])
       LIMIT 1`,
      [step.lrs_approver_role_id, [...excluded]]
    );
    if (!rows.length) return null;
    return { pr_id: null, role_id: step.lrs_approver_role_id };
  }

  let pr = null;

  if (step.lrs_approver_type === "EMPLOYEE") {
    pr = step.lrs_approver_pr_id;
    if (!pr || !(await isActiveEmployee(client, pr))) return null;
  } else {
    // REPORTING_TO: reporting-to of the last actor (requester for step 1)
    const { rows } = await client.query(
      `SELECT m.pr_id
       FROM public.organizations e
       INNER JOIN public.organizations m
         ON m.pr_id = e.or_reporting_to_id AND m.or_is_active = TRUE
       WHERE e.pr_id = $1 AND e.or_is_active = TRUE
       ORDER BY e.or_id DESC
       LIMIT 1`,
      [lastActorPrId]
    );
    pr = rows[0]?.pr_id ?? null;
    if (!pr) return null;
  }

  if (excluded.has(Number(pr))) return null;
  return { pr_id: pr, role_id: null };
}

/* ============================================================
   Step activation
============================================================ */

/*
 * Activates the first resolvable step after `afterOrder`.
 * Unresolvable steps are marked SKIPPED.
 * Returns the activated step, or null when the chain is exhausted.
 */
async function activateNextStep(client, { requestId, requesterPrId, afterOrder, holidays, now }) {
  const { rows: steps } = await client.query(
    `SELECT *
     FROM public.leave_request_steps
     WHERE lrs_leave_request_id = $1
       AND lrs_step_order > $2
       AND lrs_status = $3
     ORDER BY lrs_step_order
     FOR UPDATE`,
    [requestId, afterOrder, STEP.NOT_STARTED]
  );

  const lastActor = await getLastActor(client, requestId, requesterPrId);
  const excluded = await getChainPrIds(client, requestId, requesterPrId);

  for (const step of steps) {
    const approver = await resolveStepApprover(client, step, lastActor, excluded);

    if (!approver) {
      await client.query(
        `UPDATE public.leave_request_steps SET lrs_status = $2 WHERE lrs_id = $1`,
        [step.lrs_id, STEP.SKIPPED]
      );
      continue;
    }

    const workingDays = Number(step.lrs_sla_working_hours) / 24;
    const dueAt = dueAfterWorkingDays(now, workingDays, holidays);
    const reminderAt = dueAfterWorkingDays(now, REMINDER_WORKING_DAYS, holidays);

    await client.query(
      `UPDATE public.leave_request_steps
       SET lrs_status = $2,
           lrs_approver_pr_id = $3,
           lrs_assigned_at = $4,
           lrs_due_at = $5,
           lrs_reminder_at = $6,
           lrs_reminder_sent_at = NULL
       WHERE lrs_id = $1`,
      [step.lrs_id, STEP.PENDING, approver.pr_id, now, dueAt, reminderAt]
    );

    await client.query(
      `UPDATE public.leave_requests
       SET lr_current_step_order = $2,
           lr_reporting_to = $3,
           lr_updated_at = CURRENT_TIMESTAMP
       WHERE lr_leave_request_id = $1`,
      [requestId, step.lrs_step_order, approver.pr_id]
    );

    return { ...step, approver, due_at: dueAt, reminder_at: reminderAt };
  }

  return null;
}

/* Gives due dates to backfilled steps (PENDING with no due_at). */
async function fillMissingDues(client, holidays) {
  const { rows } = await client.query(
    `SELECT lrs_id, lrs_assigned_at, lrs_sla_working_hours
     FROM public.leave_request_steps
     WHERE lrs_status = $1 AND lrs_due_at IS NULL AND lrs_assigned_at IS NOT NULL`,
    [STEP.PENDING]
  );

  for (const r of rows) {
    const assignedAt = new Date(r.lrs_assigned_at);
    const workingDays = Number(r.lrs_sla_working_hours) / 24;
    await client.query(
      `UPDATE public.leave_request_steps
       SET lrs_due_at = $2, lrs_reminder_at = $3
       WHERE lrs_id = $1`,
      [
        r.lrs_id,
        dueAfterWorkingDays(assignedAt, workingDays, holidays),
        dueAfterWorkingDays(assignedAt, REMINDER_WORKING_DAYS, holidays),
      ]
    );
  }
  return rows.length;
}

/* ============================================================
   Acting on a step (first action wins)
============================================================ */

async function isHrAdmin(client, prId) {
  const { rows } = await client.query(
    `SELECT 1
     FROM public.user_role_relation urr
     INNER JOIN public.usr_role_master rm ON rm.rm_role_id = urr.rl_role_id
     WHERE urr.pr_id = $1
       AND UPPER(TRIM(rm.rm_role_name)) IN ('SUPER-ADMIN', 'HR-ADMIN')
     LIMIT 1`,
    [prId]
  );
  return rows.length > 0;
}

async function canActOnStep(client, step, actorPrId, isOverride) {
  if (isOverride) return isHrAdmin(client, actorPrId);

  if (step.lrs_approver_type === "ROLE") {
    const { rows } = await client.query(
      `SELECT 1 FROM public.user_role_relation
       WHERE pr_id = $1 AND rl_role_id = $2
       LIMIT 1`,
      [actorPrId, step.lrs_approver_role_id]
    );
    return rows.length > 0;
  }

  return Number(step.lrs_approver_pr_id) === Number(actorPrId);
}

/*
 * Records APPROVED or REJECTED on the current open step.
 * The conditional UPDATE makes the first action win.
 */
async function actOnCurrentStep(client, { requestId, actorPrId, action, remark, isOverride = false }) {
  const { rows } = await client.query(
    `SELECT s.*
     FROM public.leave_request_steps s
     INNER JOIN public.leave_requests lr
       ON lr.lr_leave_request_id = s.lrs_leave_request_id
      AND lr.lr_current_step_order = s.lrs_step_order
     WHERE s.lrs_leave_request_id = $1
       AND s.lrs_status = $2
     FOR UPDATE OF s`,
    [requestId, STEP.PENDING]
  );

  const step = rows[0];
  if (!step) {
    throw httpError("No open approval step for this request.", 409);
  }

  if (!(await canActOnStep(client, step, actorPrId, isOverride))) {
    throw httpError("You are not an approver for the current step.", 403);
  }

  const { rowCount } = await client.query(
    `UPDATE public.leave_request_steps
     SET lrs_status = $2,
         lrs_acted_by = $3,
         lrs_acted_at = CURRENT_TIMESTAMP,
         lrs_remark = $4,
         lrs_is_override = $5
     WHERE lrs_id = $1
       AND lrs_status = $6`,
    [step.lrs_id, action, actorPrId, remark || null, isOverride, STEP.PENDING]
  );

  if (rowCount === 0) {
    throw httpError("This step has already been actioned.", 409);
  }

  return step;
}

/* Marks all unfinished steps CANCELLED (used on reject, cancel, system reject). */
async function closeOpenSteps(client, requestId) {
  await client.query(
    `UPDATE public.leave_request_steps
     SET lrs_status = $2
     WHERE lrs_leave_request_id = $1
       AND lrs_status IN ($3, $4)`,
    [requestId, STEP.CANCELLED, STEP.NOT_STARTED, STEP.PENDING]
  );
}

/* ============================================================
   Quota and request finalisation
============================================================ */

/* USE: pending -> used (final approval). RELEASE: pending released (reject/cancel). */
async function settleQuota(client, { requestId, mode, actorPrId }) {
  const { rows } = await client.query(
    `SELECT lr_pr_id, lr_leave_type_id, lr_total_days,
            EXTRACT(YEAR FROM lr_from_date)::int AS leave_year
     FROM public.leave_requests
     WHERE lr_leave_request_id = $1`,
    [requestId]
  );
  const r = rows[0];
  const days = Number(r.lr_total_days);
  const usedDays = mode === "USE" ? days : 0;

  await client.query(
    `UPDATE public.leave_quota
     SET lq_pending_days = GREATEST(COALESCE(lq_pending_days, 0) - $1, 0),
         lq_used_days = COALESCE(lq_used_days, 0) + $2,
         lq_updated_at = CURRENT_TIMESTAMP,
         lq_updated_by = $3
     WHERE lq_pr_id = $4
       AND lq_leave_type_id = $5
       AND lq_leave_year = $6`,
    [days, usedDays, actorPrId, r.lr_pr_id, r.lr_leave_type_id, r.leave_year]
  );
}

/* statusName: 'Approved' | 'APPROVED BY SYSTEM' | 'Rejected' | 'REJECTED BY SYSTEM' */
async function finalizeRequest(client, { requestId, statusName, actorPrId, remark }) {
  const statusId = await getStatusId(client, statusName);
  const isRejected = statusName.toUpperCase().startsWith("REJECTED");
  const bySystem = statusName.toUpperCase().includes("SYSTEM");

  await settleQuota(client, {
    requestId,
    mode: isRejected ? "RELEASE" : "USE",
    actorPrId,
  });

  await client.query(
    `UPDATE public.leave_requests
     SET lr_status_id = $2,
         lr_approver_by = $3,
         lr_approver_at = CURRENT_TIMESTAMP,
         lr_approver_remark = $4,
         lr_current_step_order = NULL,
         lr_updated_at = CURRENT_TIMESTAMP,
         lr_updated_by = $3
     WHERE lr_leave_request_id = $1`,
    [requestId, statusId, bySystem ? null : actorPrId, remark || null]
  );
}

/* ============================================================
   Orchestration (called by controllers and the SLA processor)
============================================================ */

/* Submission: snapshot the chain and activate step 1. */
async function startChain(client, { requestId, requesterPrId, holidays, now }) {
  await createChainSnapshot(client, requestId, requesterPrId);

  const first = await activateNextStep(client, {
    requestId, requesterPrId, afterOrder: 0, holidays, now,
  });

  if (!first) {
    throw httpError(
      "No approver is available. The reporting manager is not assigned to this employee.",
      400
    );
  }
  return first;
}

/* Called after a step is approved, by a person or by the system. */
async function moveToNextStep(client, { requestId, requesterPrId, step, byPerson, actorPrId, remark, holidays, now }) {
  const next = await activateNextStep(client, {
    requestId, requesterPrId, afterOrder: step.lrs_step_order, holidays, now,
  });

  if (next) {
    return { finished: false, next };
  }

  // Last action decides the final label
  const statusName = byPerson ? "Approved" : "APPROVED BY SYSTEM";
  await finalizeRequest(client, {
    requestId,
    statusName,
    actorPrId: byPerson ? actorPrId : null,
    remark,
  });
  return { finished: true, statusName };
}

/* Person or HR Admin rejects the current step: chain ends immediately. */
async function rejectChain(client, { requestId, actorPrId, remark, isOverride = false }) {
  const step = await actOnCurrentStep(client, {
    requestId, actorPrId, action: STEP.REJECTED, remark, isOverride,
  });
  await closeOpenSteps(client, requestId);
  await finalizeRequest(client, {
    requestId, statusName: "Rejected", actorPrId, remark,
  });
  return step;
}

/* System rejects the current step (for example, attendance mismatch). */
async function systemRejectChain(client, { requestId, stepId, remark }) {
  await client.query(
    `UPDATE public.leave_request_steps
     SET lrs_status = $2, lrs_acted_by = NULL, lrs_acted_at = CURRENT_TIMESTAMP, lrs_remark = $3
     WHERE lrs_id = $1 AND lrs_status = $4`,
    [stepId, STEP.REJECTED, remark, STEP.PENDING]
  );
  await closeOpenSteps(client, requestId);
  await finalizeRequest(client, {
    requestId, statusName: "REJECTED BY SYSTEM", actorPrId: null, remark,
  });
}

/* Requester cancels while the chain is open (not allowed once finally approved). */
async function cancelChain(client, { requestId, actorPrId, remark }) {
  await closeOpenSteps(client, requestId);
  await settleQuota(client, { requestId, mode: "RELEASE", actorPrId });
  await client.query(
    `UPDATE public.leave_requests
     SET lr_status_id = $2,
         lr_cancelled_at = CURRENT_TIMESTAMP,
         lr_cancellation_reason = $3,
         lr_current_step_order = NULL,
         lr_updated_at = CURRENT_TIMESTAMP,
         lr_updated_by = $4
     WHERE lr_leave_request_id = $1`,
    [requestId, await getStatusId(client, "Cancelled"), remark || null, actorPrId]
  );
}

module.exports = {
  STEP,
  getHolidaySet,
  dueAfterWorkingDays,
  startChain,
  moveToNextStep,
  rejectChain,
  systemRejectChain,
  cancelChain,
  actOnCurrentStep,
  activateNextStep,
  fillMissingDues,
  settleQuota,
  finalizeRequest,
  isHrAdmin,
  findWinningTemplate,
  findTemplateSteps,
};