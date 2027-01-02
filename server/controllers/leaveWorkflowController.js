const { db } = require("../db/connectDB");
const { successResponse, errorResponse, handleDbError } = require("../utils/response");
const { getLoggedInPrId } = require("./leaveProcessController");

const {
    isHrAdmin,
    findWinningTemplate,
    findTemplateSteps,
} = require("../services/leaveWorkflowService");

const SCOPE_TYPES = ["EMPLOYEE", "DESIGNATION", "DEPARTMENT", "ROLE"];
const APPROVER_TYPES = ["REPORTING_TO", "EMPLOYEE", "ROLE"];
const MAX_STEPS = 10;

const fail = (message, statusCode = 400) => {
    const error = new Error(message);
    error.statusCode = statusCode;
    throw error;
};

const sendError = (res, error) => {
    if (error.statusCode) return errorResponse(res, error.message, error.statusCode);
    if (error.code === "23505") {
        return errorResponse(res, "A conflicting workflow template already exists.", 409);
    }
    return handleDbError(res, error);
};

const requireHr = async (prId) => {
    if (!(await isHrAdmin(db, prId))) {
        fail("Only HR Admin can manage leave workflows.", 403);
    }
};

const withTx = async (callback) => {
    const client = await db.connect();
    try {
        await client.query("BEGIN");
        const result = await callback(client);
        await client.query("COMMIT");
        return result;
    } catch (error) {
        await client.query("ROLLBACK").catch(() => { });
        throw error;
    } finally {
        client.release();
    }
};

/* ============================================================
   Validation
============================================================ */

function validateHeader({ scopeType, scopeId, name, priority }) {
    if (!SCOPE_TYPES.includes(scopeType)) {
        fail("scope_type must be EMPLOYEE, DESIGNATION, DEPARTMENT or ROLE.");
    }
    if (!Number.isInteger(scopeId) || scopeId <= 0) {
        fail("A valid scope is required.");
    }
    if (!name) fail("Template name is required.");
    if (name.length > 150) fail("Template name must be 150 characters or fewer.");
    if (!Number.isInteger(priority) || priority < 1 || priority > 9999) {
        fail("Priority must be a whole number from 1 to 9999.");
    }
}

function normalizeSteps(rawSteps) {
    if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
        fail("At least one approval step is required.");
    }
    if (rawSteps.length > MAX_STEPS) {
        fail(`A chain can have at most ${MAX_STEPS} steps.`);
    }

    const seenEmployees = new Set();

    return rawSteps.map((s, index) => {
        const no = index + 1;
        const type = String(s?.approver_type || "").toUpperCase();

        if (!APPROVER_TYPES.includes(type)) {
            fail(`Step ${no}: approver type must be REPORTING_TO, EMPLOYEE or ROLE.`);
        }

        const days = s.sla_working_days === undefined ? 2 : Number(s.sla_working_days);
        if (!Number.isInteger(days) || days < 1 || days > 5) {
            fail(`Step ${no}: SLA must be 1 to 5 working days.`);
        }

        let approverPrId = null;
        let approverRoleId = null;

        if (type === "EMPLOYEE") {
            approverPrId = Number(s.approver_pr_id);
            if (!Number.isInteger(approverPrId) || approverPrId <= 0) {
                fail(`Step ${no}: select an employee.`);
            }
            if (seenEmployees.has(approverPrId)) {
                fail(`Step ${no}: the same employee appears in more than one step.`);
            }
            seenEmployees.add(approverPrId);
        }

        if (type === "ROLE") {
            approverRoleId = Number(s.approver_role_id);
            if (!Number.isInteger(approverRoleId) || approverRoleId <= 0) {
                fail(`Step ${no}: select a role.`);
            }
        }

        return {
            step_order: no,
            approver_type: type,
            approver_pr_id: approverPrId,
            approver_role_id: approverRoleId,
            sla_hours: days * 24,
        };
    });
}

async function assertScopeExists(client, scopeType, scopeId) {
    if (scopeType === "EMPLOYEE") {
        const { rows } = await client.query(
            `SELECT 1
       FROM public.organizations
       WHERE pr_id = $1 AND or_is_active = TRUE
       LIMIT 1`,
            [scopeId]
        );
        if (!rows.length) fail("Selected employee is not an active employee.");
        return;
    }

    if (scopeType === "DESIGNATION") {
        const { rows } = await client.query(
            `SELECT 1
       FROM public.designation_master
       WHERE designation_id = $1 AND is_active = TRUE
       LIMIT 1`,
            [scopeId]
        );
        if (!rows.length) fail("Selected designation does not exist or is inactive.");
        return;
    }

    if (scopeType === "DEPARTMENT") {
        const { rows } = await client.query(
            `SELECT 1
       FROM public.department_master
       WHERE "DepartmentId" = $1 AND "IsActive" = TRUE
       LIMIT 1`,
            [scopeId]
        );
        if (!rows.length) fail("Selected department does not exist or is inactive.");
        return;
    }

    if (scopeType === "ROLE") {
        const { rows } = await client.query(
            `SELECT 1
       FROM public.usr_role_master
       WHERE rm_role_id = $1
       LIMIT 1`,
            [scopeId]
        );
        if (!rows.length) fail("Selected role does not exist.");
        return;
    }

    fail("scope_type must be EMPLOYEE, DESIGNATION, DEPARTMENT or ROLE.");
}
async function assertNoActiveTemplate(client, scopeType, scopeId, exceptId) {
    const { rows } = await client.query(
        `SELECT lwt_id
     FROM public.leave_workflow_templates
     WHERE lwt_scope_type = $1
       AND lwt_scope_id = $2
       AND lwt_is_active = TRUE
       AND ($3::bigint IS NULL OR lwt_id <> $3::bigint)
     LIMIT 1`,
        [scopeType, scopeId, exceptId]
    );
    if (rows.length) {
        fail(
            `An active template already exists for this scope (template ${rows[0].lwt_id}). Deactivate it first or edit it.`,
            409
        );
    }
}

/* Validates every step against live data, then replaces the steps. Returns warnings. */
async function saveSteps(client, templateId, steps) {
    const warnings = [];

    for (const s of steps) {
        if (s.approver_type === "EMPLOYEE") {
            const { rows } = await client.query(
                `SELECT 1 FROM public.organizations WHERE pr_id = $1 AND or_is_active = TRUE LIMIT 1`,
                [s.approver_pr_id]
            );
            if (!rows.length) {
                fail(`Step ${s.step_order}: selected employee is not an active employee.`);
            }
        }

        if (s.approver_type === "ROLE") {
            const { rows } = await client.query(
                `SELECT 1 FROM public.usr_role_master WHERE rm_role_id = $1 LIMIT 1`,
                [s.approver_role_id]
            );
            if (!rows.length) fail(`Step ${s.step_order}: selected role does not exist.`);

            const { rows: holders } = await client.query(
                `SELECT COUNT(DISTINCT urr.pr_id)::int AS holders
         FROM public.user_role_relation urr
         INNER JOIN public.organizations o
           ON o.pr_id = urr.pr_id AND o.or_is_active = TRUE
         WHERE urr.rl_role_id = $1`,
                [s.approver_role_id]
            );
            if (holders[0].holders === 0) {
                warnings.push(
                    `Step ${s.step_order}: no active user holds this role yet. The step will be skipped until someone does.`
                );
            }
        }
    }

    await client.query(
        `DELETE FROM public.leave_workflow_steps WHERE lws_template_id = $1`,
        [templateId]
    );

    for (const s of steps) {
        await client.query(
            `INSERT INTO public.leave_workflow_steps
       (lws_template_id, lws_step_order, lws_approver_type,
        lws_approver_role_id, lws_approver_pr_id, lws_sla_working_hours)
       VALUES ($1, $2, $3, $4, $5, $6)`,
            [
                templateId,
                s.step_order,
                s.approver_type,
                s.approver_role_id,
                s.approver_pr_id,
                s.sla_hours,
            ]
        );
    }

    return warnings;
}

/* ============================================================
   Read
============================================================ */

const TEMPLATE_SQL = `
  SELECT
    t.lwt_id,
    t.lwt_scope_type,
    t.lwt_scope_id,
    t.lwt_name,
    t.lwt_priority,
    t.lwt_is_active,
    t.lwt_created_at,
    t.lwt_updated_at,
     CASE
      WHEN t.lwt_scope_type = 'EMPLOYEE' THEN (
        SELECT NULLIF(TRIM(COALESCE(p.pr_first_name, '') || ' ' || COALESCE(p.pr_last_name, '')), '')
        FROM public.personal p
        WHERE p.pr_id = t.lwt_scope_id
      )
      WHEN t.lwt_scope_type = 'ROLE' THEN (
        SELECT rm.rm_role_name
        FROM public.usr_role_master rm
        WHERE rm.rm_role_id = t.lwt_scope_id
      )
      WHEN t.lwt_scope_type = 'DESIGNATION' THEN (
        SELECT dm.designation_name
        FROM public.designation_master dm
        WHERE dm.designation_id = t.lwt_scope_id
      )
      WHEN t.lwt_scope_type = 'DEPARTMENT' THEN (
        SELECT dp."DepartmentName"
        FROM public.department_master dp
        WHERE dp."DepartmentId" = t.lwt_scope_id
      )
    END AS scope_label,
    COALESCE((
      SELECT json_agg(
        json_build_object(
          'step_order', s.lws_step_order,
          'approver_type', s.lws_approver_type,
          'approver_pr_id', s.lws_approver_pr_id,
          'approver_role_id', s.lws_approver_role_id,
          'sla_working_days', s.lws_sla_working_hours / 24,
          'approver_name', NULLIF(TRIM(COALESCE(ap.pr_first_name, '') || ' ' || COALESCE(ap.pr_last_name, '')), ''),
          'approver_role_name', rm.rm_role_name
        )
        ORDER BY s.lws_step_order
      )
      FROM public.leave_workflow_steps s
      LEFT JOIN public.personal ap ON ap.pr_id = s.lws_approver_pr_id
      LEFT JOIN public.usr_role_master rm ON rm.rm_role_id = s.lws_approver_role_id
      WHERE s.lws_template_id = t.lwt_id
    ), '[]'::json) AS steps
  FROM public.leave_workflow_templates t`;

async function fetchTemplates(q, whereSql, params) {
    const { rows } = await q.query(
        `${TEMPLATE_SQL}
     WHERE ${whereSql}
     ORDER BY t.lwt_scope_type, t.lwt_priority, t.lwt_id`,
        params
    );
    return rows;
}

// GET /api/leave/workflow/templates?scope_type=ROLE&include_inactive=true
exports.listWorkflowTemplates = async (req, res) => {
    try {
        await requireHr(getLoggedInPrId(req));

        const scopeType = req.query.scope_type
            ? String(req.query.scope_type).toUpperCase()
            : null;

        if (scopeType && !SCOPE_TYPES.includes(scopeType)) {
            fail("scope_type must be EMPLOYEE, DESIGNATION, DEPARTMENT or ROLE.");
        }

        const includeInactive = req.query.include_inactive === "true";

        const rows = await fetchTemplates(
            db,
            `($1::text IS NULL OR t.lwt_scope_type = $1)
       AND ($2::boolean OR t.lwt_is_active = TRUE)`,
            [scopeType, includeInactive]
        );

        return successResponse(res, 200, rows, "Workflow templates fetched successfully.");
    } catch (error) {
        return sendError(res, error);
    }
};

// GET /api/leave/workflow/templates/:id
exports.getWorkflowTemplate = async (req, res) => {
    try {
        await requireHr(getLoggedInPrId(req));

        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) fail("Valid template ID is required.");

        const rows = await fetchTemplates(db, `t.lwt_id = $1`, [id]);
        if (!rows.length) fail("Workflow template not found.", 404);

        return successResponse(res, 200, rows[0], "Workflow template fetched successfully.");
    } catch (error) {
        return sendError(res, error);
    }
};

// GET /api/leave/workflow/employees?search=
// Employee dropdown for EMPLOYEE scope and EMPLOYEE approver steps
// GET /api/leave/workflow/employees?search=&role=HR-MANAGER
// role is optional. When sent, only active employees holding that role are returned.
exports.searchWorkflowEmployees = async (req, res) => {
  try {
    await requireHr(getLoggedInPrId(req));

    const search = String(req.query.search || "").trim();
    const role = String(req.query.role || "").trim().toUpperCase();

    const { rows } = await db.query(
      `SELECT o.pr_id,
              TRIM(o.or_emp_id) AS employee_id,
              TRIM(COALESCE(p.pr_first_name, '') || ' ' || COALESCE(p.pr_last_name, '')) AS name
       FROM public.organizations o
       LEFT JOIN public.personal p ON p.pr_id = o.pr_id
       WHERE o.or_is_active = TRUE
         AND ($1 = ''
              OR o.or_emp_id ILIKE '%' || $1 || '%'
              OR TRIM(COALESCE(p.pr_first_name, '') || ' ' || COALESCE(p.pr_last_name, '')) ILIKE '%' || $1 || '%')
         AND ($2 = ''
              OR EXISTS (
                SELECT 1
                FROM public.user_role_relation urr
                INNER JOIN public.usr_role_master rm ON rm.rm_role_id = urr.rl_role_id
                WHERE urr.pr_id = o.pr_id
                  AND UPPER(TRIM(rm.rm_role_name)) = $2
              ))
       ORDER BY name
       LIMIT 50`,
      [search, role]
    );

    return successResponse(res, 200, rows, "Employees fetched successfully.");
  } catch (error) {
    return sendError(res, error);
  }
};

const APPROVER_EMPLOYEE_ROLE = "HR-MANAGER";
// GET /api/leave/workflow/approver-candidates?search=
// Only active employees holding the HR-MANAGER role can be chosen as a specific approver.
exports.searchApproverCandidates = async (req, res) => {
  try {
    await requireHr(getLoggedInPrId(req));

    const search = String(req.query.search || "").trim();

    const { rows } = await db.query(
      `SELECT o.pr_id,
              TRIM(o.or_emp_id) AS employee_id,
              TRIM(COALESCE(p.pr_first_name, '') || ' ' || COALESCE(p.pr_last_name, '')) AS name
       FROM public.organizations o
       LEFT JOIN public.personal p ON p.pr_id = o.pr_id
       WHERE o.or_is_active = TRUE
         AND EXISTS (
           SELECT 1
           FROM public.user_role_relation urr
           INNER JOIN public.usr_role_master rm ON rm.rm_role_id = urr.rl_role_id
           WHERE urr.pr_id = o.pr_id
             AND UPPER(TRIM(rm.rm_role_name)) = $2
         )
         AND ($1 = ''
              OR o.or_emp_id ILIKE '%' || $1 || '%'
              OR TRIM(COALESCE(p.pr_first_name, '') || ' ' || COALESCE(p.pr_last_name, '')) ILIKE '%' || $1 || '%')
       ORDER BY name
       LIMIT 50`,
      [search, APPROVER_EMPLOYEE_ROLE]
    );

    return successResponse(res, 200, rows, "Approver candidates fetched successfully.");
  } catch (error) {
    return sendError(res, error);
  }
};

/* ============================================================
   Write
============================================================ */

// POST /api/leave/workflow/templates
exports.createWorkflowTemplate = async (req, res) => {
    try {
        const actorPrId = getLoggedInPrId(req);
        await requireHr(actorPrId);

        const body = req.body || {};
        const scopeType = String(body.scope_type || "").toUpperCase();
        const scopeId = Number(body.scope_id);
        const name = String(body.name || "").trim();
        const priority = body.priority === undefined ? 100 : Number(body.priority);

        validateHeader({ scopeType, scopeId, name, priority });
        const steps = normalizeSteps(body.steps);

        const result = await withTx(async (client) => {
            await assertScopeExists(client, scopeType, scopeId);
            await assertNoActiveTemplate(client, scopeType, scopeId, null);

            const { rows } = await client.query(
                `INSERT INTO public.leave_workflow_templates
         (lwt_scope_type, lwt_scope_id, lwt_name, lwt_priority, lwt_is_active,
          lwt_created_at, lwt_created_by)
         VALUES ($1, $2, $3, $4, TRUE, CURRENT_TIMESTAMP, $5)
         RETURNING lwt_id`,
                [scopeType, scopeId, name, priority, actorPrId]
            );

            const templateId = rows[0].lwt_id;
            const warnings = await saveSteps(client, templateId, steps);

            return { template_id: templateId, warnings };
        });

        return successResponse(res, 201, result, "Workflow template created successfully.");
    } catch (error) {
        return sendError(res, error);
    }
};

// PUT /api/leave/workflow/templates/:id
// Scope cannot change after creation. Name, priority and steps can.
exports.updateWorkflowTemplate = async (req, res) => {
    try {
        const actorPrId = getLoggedInPrId(req);
        await requireHr(actorPrId);

        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) fail("Valid template ID is required.");

        const body = req.body || {};
        const name = String(body.name || "").trim();
        const priority = body.priority === undefined ? 100 : Number(body.priority);
        const steps = normalizeSteps(body.steps);

        const result = await withTx(async (client) => {
            const { rows } = await client.query(
                `SELECT lwt_scope_type, lwt_scope_id
         FROM public.leave_workflow_templates
         WHERE lwt_id = $1
         FOR UPDATE`,
                [id]
            );
            if (!rows.length) fail("Workflow template not found.", 404);

            validateHeader({
                scopeType: rows[0].lwt_scope_type,
                scopeId: Number(rows[0].lwt_scope_id),
                name,
                priority,
            });

            await client.query(
                `UPDATE public.leave_workflow_templates
         SET lwt_name = $2,
             lwt_priority = $3,
             lwt_updated_at = CURRENT_TIMESTAMP,
             lwt_updated_by = $4
         WHERE lwt_id = $1`,
                [id, name, priority, actorPrId]
            );

            const warnings = await saveSteps(client, id, steps);
            return { template_id: id, warnings };
        });

        return successResponse(res, 200, result, "Workflow template updated successfully.");
    } catch (error) {
        return sendError(res, error);
    }
};

// PATCH /api/leave/workflow/templates/:id/status   body: { is_active: true | false }
exports.setWorkflowTemplateStatus = async (req, res) => {
    try {
        const actorPrId = getLoggedInPrId(req);
        await requireHr(actorPrId);

        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) fail("Valid template ID is required.");

        const isActive = req.body?.is_active;
        if (typeof isActive !== "boolean") fail("is_active must be true or false.");

        await withTx(async (client) => {
            const { rows } = await client.query(
                `SELECT lwt_scope_type, lwt_scope_id
         FROM public.leave_workflow_templates
         WHERE lwt_id = $1
         FOR UPDATE`,
                [id]
            );
            if (!rows.length) fail("Workflow template not found.", 404);

            if (isActive) {
                await assertNoActiveTemplate(
                    client,
                    rows[0].lwt_scope_type,
                    Number(rows[0].lwt_scope_id),
                    id
                );
            }

            await client.query(
                `UPDATE public.leave_workflow_templates
         SET lwt_is_active = $2,
             lwt_updated_at = CURRENT_TIMESTAMP,
             lwt_updated_by = $3
         WHERE lwt_id = $1`,
                [id, isActive, actorPrId]
            );
        });

        const rows = await fetchTemplates(db, `t.lwt_id = $1`, [id]);

        return successResponse(
            res,
            200,
            rows[0],
            isActive ? "Workflow template activated." : "Workflow template deactivated."
        );
    } catch (error) {
        return sendError(res, error);
    }
};

/* ============================================================
   Approval route preview
   Used by HR (any employee) and by the employee (own route only)
============================================================ */

// GET /api/leave/workflow/resolve?pr_id=
exports.resolveWorkflowForEmployee = async (req, res) => {
    try {
        const actorPrId = getLoggedInPrId(req);
        const prId = Number(req.query.pr_id || actorPrId);

        if (!Number.isInteger(prId) || prId <= 0) fail("Valid pr_id is required.");

        if (prId !== actorPrId && !(await isHrAdmin(db, actorPrId))) {
            fail("You can only preview your own approval route.", 403);
        }

        const { rows: reqRows } = await db.query(
            `SELECT TRIM(COALESCE(p.pr_first_name, '') || ' ' || COALESCE(p.pr_last_name, '')) AS name,
              o.or_reporting_to_id
       FROM public.organizations o
       LEFT JOIN public.personal p ON p.pr_id = o.pr_id
       WHERE o.pr_id = $1 AND o.or_is_active = TRUE
       ORDER BY o.or_id DESC
       LIMIT 1`,
            [prId]
        );
        if (!reqRows.length) fail("Employee not found.", 404);

        const requester = reqRows[0];
        const managerPrId = requester.or_reporting_to_id
            ? Number(requester.or_reporting_to_id)
            : null;

        const winner = await findWinningTemplate(db, prId);
        const steps = await findTemplateSteps(db, prId);

        const warnings = [];
        const preview = [];

        for (const s of steps) {
            const item = {
                step_order: Number(s.lws_step_order),
                approver_type: s.lws_approver_type,
                approver_name: null,
                approver_role_name: null,
                holder_count: null,
                sla_working_days: Number(s.lws_sla_working_hours) / 24,
            };

            if (s.lws_approver_type === "REPORTING_TO") {
                if (item.step_order === 1) {
                    if (managerPrId) {
                        const { rows } = await db.query(
                            `SELECT TRIM(COALESCE(p.pr_first_name, '') || ' ' || COALESCE(p.pr_last_name, '')) AS name
               FROM public.personal p WHERE p.pr_id = $1`,
                            [managerPrId]
                        );
                        item.approver_name = rows[0]?.name || `Employee ${managerPrId}`;
                    } else {
                        item.approver_name = "Not assigned";
                        warnings.push("Step 1: no reporting manager is assigned. This step will be skipped.");
                    }
                } else {
                    item.approver_name = "Manager of previous approver";
                }
            }

            if (s.lws_approver_type === "EMPLOYEE") {
                const { rows } = await db.query(
                    `SELECT TRIM(COALESCE(p.pr_first_name, '') || ' ' || COALESCE(p.pr_last_name, '')) AS name
           FROM public.personal p WHERE p.pr_id = $1`,
                    [s.lws_approver_pr_id]
                );
                item.approver_name = rows[0]?.name || `Employee ${s.lws_approver_pr_id}`;
            }

            if (s.lws_approver_type === "ROLE") {
                const { rows: roleRows } = await db.query(
                    `SELECT rm_role_name FROM public.usr_role_master WHERE rm_role_id = $1`,
                    [s.lws_approver_role_id]
                );
                const { rows: holders } = await db.query(
                    `SELECT COUNT(DISTINCT urr.pr_id)::int AS holders
           FROM public.user_role_relation urr
           INNER JOIN public.organizations o
             ON o.pr_id = urr.pr_id AND o.or_is_active = TRUE
           WHERE urr.rl_role_id = $1`,
                    [s.lws_approver_role_id]
                );
                item.approver_role_name = roleRows[0]?.rm_role_name || `Role ${s.lws_approver_role_id}`;
                item.holder_count = holders[0].holders;
                item.approver_name = `${item.approver_role_name} (any member)`;
                if (item.holder_count === 0) {
                    warnings.push(`Step ${item.step_order}: no active user holds ${item.approver_role_name}. This step will be skipped.`);
                }
            }

            preview.push(item);
        }

        const source = winner
            ? {
                type: "TEMPLATE",
                template_id: winner.lwt_id,
                scope_type: winner.lwt_scope_type,
                scope_id: winner.lwt_scope_id,
                name: winner.lwt_name,
                priority: winner.lwt_priority,
            }
            : {
                type: "DEFAULT",
                name: "Reporting manager (default)",
            };

        return successResponse(
            res,
            200,
            {
                requester: { pr_id: prId, name: requester.name },
                source,
                steps: preview,
                warnings,
            },
            "Approval route fetched successfully."
        );
    } catch (error) {
        return sendError(res, error);
    }
};