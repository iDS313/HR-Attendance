const db = require("../models");
const { QueryTypes } = require("sequelize");
const approvalService = require("../services/approvalService");
const regularizationService = require("../services/attendanceRegularizationService");

function createError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function loggedInPrId(req) {
  const id = Number(req.user?.pr_id ?? req.user?.Pr_Id ?? req.user?.id);
  if (!Number.isInteger(id) || id <= 0) {
    throw createError("Employee information not found in authentication token", 401);
  }
  return id;
}

function isAdmin(req) {
  const roles = Array.isArray(req.user?.role) ? req.user.role : [req.user?.role];
  return roles.some((role) => String(role || "").trim().toUpperCase() === "HR-ADMIN");
}

function pagination(req) {
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 10));
  return { page, limit, offset: (page - 1) * limit };
}

function requestTypeCode(value) {
  const code = String(value || "").trim().toUpperCase();
  if (!["LEAVE", "REGULARIZATION"].includes(code)) {
    throw createError("Unsupported approval request type", 404);
  }
  return code;
}

async function loadBusinessRequest(code, requestId, transaction, lock = false) {
  const type = requestTypeCode(code);
  const id = Number(requestId);
  if (!Number.isInteger(id) || id <= 0) throw createError("Invalid request id");

  if (type === "LEAVE") {
    const rows = await db.sequelize.query(
      `SELECT lr.*, ls.ls_leave_status_name, lt.lt_leave_type_name, lt.lt_leave_type_code,
              o.or_emp_id, o.or_organization_name, p.pr_first_name, p.pr_last_name
         FROM public.leave_requests lr
         JOIN public.leave_status ls ON ls.ls_leave_status_id = lr.lr_status_id
         JOIN public.leave_types lt ON lt.lt_leave_type_id = lr.lr_leave_type_id
         LEFT JOIN public.organizations o ON o.pr_id = lr.lr_pr_id
         LEFT JOIN public.personal p ON p.pr_id = lr.lr_pr_id
        WHERE lr.lr_leave_request_id = $1
        ${lock ? "FOR UPDATE OF lr" : ""}`,
      { bind: [id], transaction, type: QueryTypes.SELECT }
    );
    if (!rows.length) throw createError("Leave request not found", 404);
    return {
      code: type,
      id,
      ownerPrId: Number(rows[0].lr_pr_id),
      status: String(rows[0].ls_leave_status_name).toUpperCase(),
      request: rows[0],
    };
  }

  const record = await db.AttendanceRegularization.findByPk(id, {
    transaction,
    ...(lock ? { lock: transaction.LOCK.UPDATE } : {}),
    include: [{ model: db.AttendanceRegularizationItem, as: "items", required: false }],
  });
  if (!record) throw createError("Regularization request not found", 404);
  return {
    code: type,
    id,
    ownerPrId: Number(record.ar_pr_id),
    status: String(record.ar_status).toUpperCase(),
    request: record,
  };
}

async function isPreviouslyAssigned(code, requestId, actorPrId, transaction) {
  const rows = await db.sequelize.query(
    `SELECT 1
       FROM public.approval_instance_steps s
       JOIN public.approval_instances i ON i.id = s.instance_id
       JOIN public.approval_request_types t ON t.id = i.request_type_id
      WHERE t.code = $1
        AND i.request_id = $2
        AND s.approver_pr_id = $3
      LIMIT 1`,
    {
      bind: [code, Number(requestId), actorPrId],
      transaction,
      type: QueryTypes.SELECT,
    }
  );
  return rows.length > 0;
}

async function assertCanRead(req, businessRequest, transaction) {
  const actor = loggedInPrId(req);
  if (isAdmin(req) || actor === businessRequest.ownerPrId) return;
  if (await isPreviouslyAssigned(businessRequest.code, businessRequest.id, actor, transaction)) return;
  throw createError("You are not authorized to view this request", 403);
}

async function assertPendingBusinessRequest(businessRequest) {
  const allowed = businessRequest.code === "LEAVE"
    ? ["PENDING", "IN REVIEW"]
    : ["PENDING_MANAGER", "PENDING_HR", "PENDING_APPROVAL"];
  if (!allowed.includes(businessRequest.status)) {
    throw createError(`Request is not pending (status: ${businessRequest.status})`, 409);
  }
}

function sendError(res, error) {
  console.error("[Approval API]", error);
  return res.status(error.statusCode || 500).json({
    success: false,
    message: error.message || "Internal server error",
  });
}

exports.pending = async (req, res) => {
  try {
    const approverPrId = loggedInPrId(req);
    const { page, limit } = pagination(req);
    const result = await approvalService.getPendingApprovals({
      approverPrId,
      requestType: req.query.request_type || null,
      search: req.query.search || null,
      fromDate: req.query.from_date || null,
      toDate: req.query.to_date || null,
      page,
      limit,
    });
    const items = await Promise.all(
      result.items.map(async (item) => {
        const business = await loadBusinessRequest(item.request_type_code, item.request_id);
        return { ...item, request: business.request };
      })
    );
    return res.json({ success: true, data: { ...result, items } });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.details = async (req, res) => {
  try {
    const code = requestTypeCode(req.params.requestType);
    const business = await loadBusinessRequest(code, req.params.requestId);
    await assertCanRead(req, business);
    const approval = await approvalService.getApprovalDetails(code, business.id);
    return res.json({ success: true, data: { request: business.request, approval } });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.history = async (req, res) => {
  try {
    const code = requestTypeCode(req.params.requestType);
    const business = await loadBusinessRequest(code, req.params.requestId);
    await assertCanRead(req, business);
    const history = await approvalService.getApprovalHistory(code, business.id);
    return res.json({ success: true, data: history });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.instanceDetails = async (req, res) => {
  try {
    const instanceId = Number(req.params.instanceId);
    if (!Number.isInteger(instanceId) || instanceId <= 0) throw createError("Invalid instance id");
    const instance = await db.ApprovalInstance.findByPk(instanceId, {
      include: [
        { model: db.ApprovalRequestType, as: "requestType" },
        { model: db.ApprovalWorkflow, as: "workflow", attributes: ["id", "workflow_name", "version"] },
        {
          model: db.ApprovalInstanceStep,
          as: "steps",
          include: [
            { model: db.Personal, as: "approver", attributes: ["pr_id", "pr_first_name", "pr_last_name"], required: false },
            { model: db.ApprovalWorkflowStep, as: "workflowStep", attributes: ["id", "step_name"], required: false },
          ],
        },
      ],
      order: [[{ model: db.ApprovalInstanceStep, as: "steps" }, "step_order", "ASC"]],
    });
    if (!instance) throw createError("Approval instance not found", 404);
    const business = await loadBusinessRequest(instance.requestType.code, instance.request_id);
    await assertCanRead(req, business);
    return res.json({ success: true, data: { request: business.request, instance } });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.action = (action) => async (req, res) => {
  try {
    const code = requestTypeCode(req.params.requestType);
    const approverPrId = loggedInPrId(req);
    const requestId = Number(req.params.requestId);
    if (!Number.isInteger(requestId) || requestId <= 0) throw createError("Invalid request id");
    const remarks = req.body?.remarks ?? req.body?.reason ?? null;

    const result = await db.sequelize.transaction(async (transaction) => {
      const business = await loadBusinessRequest(code, requestId, transaction, true);
      await assertPendingBusinessRequest(business);
      const options = {
        requestTypeCode: code,
        requestId,
        approverPrId,
        remarks,
        transaction,
      };
      const approvalResult = action === "approve"
        ? approvalService.processApproval(options)
        : approvalService.processRejection(options);
      const resolved = await approvalResult;
      if (code === "REGULARIZATION") {
        const event = action === "approve"
          ? resolved.finalApproved ? "HR_APPROVED" : "MANAGER_APPROVED"
          : "HR_REJECTED";
        approvalService.runAfterCommit(
          transaction,
          () => regularizationService.notifyWorkflowAction(requestId, event, remarks),
          "regularization notification"
        );
      }
      return resolved;
    });

    return res.json({
      success: true,
      message: action === "approve" ? "Approval recorded" : "Request rejected",
      data: result,
    });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.submitted = async (req, res) => {
  try {
    const actorPrId = loggedInPrId(req);
    const { page, limit, offset } = pagination(req);
    const where = isAdmin(req) ? {} : { employee_pr_id: actorPrId };
    const requestedStatus = req.params.status || req.query.status;
    if (requestedStatus) {
      const status = String(requestedStatus).trim().toUpperCase();
      if (!Object.values(approvalService.INSTANCE_STATUS).includes(status)) {
        throw createError("Invalid approval status");
      }
      where.status = status;
    }
    if (req.query.request_type) {
      const type = await approvalService.getRequestType(req.query.request_type, { requireActive: false });
      where.request_type_id = type.id;
    }
    const result = await db.ApprovalInstance.findAndCountAll({
      where,
      include: [
        { model: db.ApprovalRequestType, as: "requestType" },
        {
          model: db.ApprovalInstanceStep,
          as: "steps",
          include: [
            { model: db.Personal, as: "approver", attributes: ["pr_id", "pr_first_name", "pr_last_name"], required: false },
            { model: db.ApprovalWorkflowStep, as: "workflowStep", attributes: ["id", "step_name"], required: false },
          ],
        },
      ],
      order: [["submitted_at", "DESC"]],
      limit,
      offset,
      distinct: true,
    });
    const records = await Promise.all(
      result.rows.map(async (instance) => {
        const business = await loadBusinessRequest(
          instance.requestType.code,
          instance.request_id
        );
        return { ...instance.toJSON(), request: business.request };
      })
    );
    return res.json({
      success: true,
      data: records,
      pagination: { total: result.count, page, limit, totalPages: Math.ceil(result.count / limit) },
    });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.byStatus = async (req, res) => {
  return exports.submitted(req, res);
};
