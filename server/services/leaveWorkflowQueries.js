/*
 * Read-side helpers for the leave dashboards.
 * Each returns a SQL condition. `lr` is the leave_requests alias and `p` is the
 * placeholder for the user's pr_id (for example "$1").
 */

// The request is waiting on this user: their open step, or an open role queue they belong to.
const openForMe = (lr, p) => `EXISTS (
  SELECT 1
  FROM public.leave_request_steps s
  WHERE s.lrs_leave_request_id = ${lr}.lr_leave_request_id
    AND s.lrs_status = 'PENDING'
    AND s.lrs_step_order = ${lr}.lr_current_step_order
    AND (
      s.lrs_approver_pr_id = ${p}
      OR s.lrs_approver_role_id IN (
        SELECT urr.rl_role_id
        FROM public.user_role_relation urr
        WHERE urr.pr_id = ${p}
      )
    )
)`;

// The user was assigned to, or acted on, a step of this request (any status).
const involvedAsApprover = (lr, p) => `EXISTS (
  SELECT 1
  FROM public.leave_request_steps s
  WHERE s.lrs_leave_request_id = ${lr}.lr_leave_request_id
    AND (s.lrs_approver_pr_id = ${p} OR s.lrs_acted_by = ${p})
)`;

/* Full chain for one request, with names for the UI. */
async function loadChain(q, requestId) {
  const { rows } = await q.query(
    `SELECT
       s.lrs_id,
       s.lrs_step_order,
       s.lrs_status,
       s.lrs_approver_type,
       s.lrs_approver_pr_id,
       s.lrs_approver_role_id,
       rm.rm_role_name AS approver_role_name,
       TRIM(COALESCE(ap.pr_first_name, '') || ' ' || COALESCE(ap.pr_last_name, '')) AS approver_name,
       s.lrs_acted_by,
       TRIM(COALESCE(ac.pr_first_name, '') || ' ' || COALESCE(ac.pr_last_name, '')) AS acted_by_name,
       s.lrs_assigned_at,
       s.lrs_due_at,
       s.lrs_acted_at,
       s.lrs_remark,
       s.lrs_is_override
     FROM public.leave_request_steps s
     LEFT JOIN public.usr_role_master rm ON rm.rm_role_id = s.lrs_approver_role_id
     LEFT JOIN public.personal ap ON ap.pr_id = s.lrs_approver_pr_id
     LEFT JOIN public.personal ac ON ac.pr_id = s.lrs_acted_by
     WHERE s.lrs_leave_request_id = $1
     ORDER BY s.lrs_step_order`,
    [requestId]
  );
  return rows;
}

module.exports = { openForMe, involvedAsApprover, loadChain };