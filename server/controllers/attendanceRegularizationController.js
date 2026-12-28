const service = require("../services/attendanceRegularizationService");
const db = require("../models");
const approvalService = require("../services/approvalService");
const { Op } = require("sequelize");

const ok = (
  res,
  data,
  message = "Success"
) =>
  res.status(200).json({
    success: true,
    message,
    data,
  });

const created = (
  res,
  data,
  message = "Created"
) =>
  res.status(201).json({
    success: true,
    message,
    data,
  });

const bad = (
  res,
  message = "Bad request",
  code = 400
) =>
  res.status(code).json({
    success: false,
    message,
  });

const fail = (res, err) => {
  console.error(
    "[Regularization]",
    err
  );

  return res.status(
    err.statusCode || 500
  ).json({
    success: false,
    message:
      err.message ||
      "Internal server error",
  });
};

function getLoggedInPrId(req) {
  const prId =
    req.user?.pr_id ??
    req.user?.Pr_Id ??
    req.user?.user_id ??
    req.user?.id;

  if (!prId) {
    const error = new Error(
      "Employee information not found in JWT token."
    );

    error.statusCode = 401;

    throw error;
  }

  const parsedPrId = Number(prId);

  if (
    !Number.isInteger(parsedPrId) ||
    parsedPrId <= 0
  ) {
    const error = new Error(
      "Invalid employee information in JWT token."
    );

    error.statusCode = 401;

    throw error;
  }

  return parsedPrId;
}

function getPagination(req) {
  const page = Math.max(
    1,
    parseInt(req.query.page, 10) || 1
  );

  const limit = Math.min(
    100,
    Math.max(
      1,
      parseInt(req.query.limit, 10) || 10
    )
  );

  const offset =
    (page - 1) * limit;

  return {
    page,
    limit,
    offset,
  };
}

function hasAdminRole(req) {
  const roles = Array.isArray(req.user?.role) ? req.user.role : [req.user?.role];
  return roles.some((role) => String(role || "").trim().toUpperCase() === "HR-ADMIN");
}

async function assertCanReadRequest(req, request) {
  const actorPrId = getLoggedInPrId(req);
  if (actorPrId === Number(request.ar_pr_id) || hasAdminRole(req)) return;
  const history = await approvalService.getApprovalHistory("REGULARIZATION", request.ar_id);
  const wasApprover = history.some((instance) =>
    instance.steps.some((step) => Number(step.approver_pr_id) === actorPrId)
  );
  if (!wasApprover) {
    const error = new Error("You are not authorized to view this request.");
    error.statusCode = 403;
    throw error;
  }
}

exports.getMasters = async (
  req,
  res
) => {
  try {
    const data =
      await service.getMasters();

    return ok(
      res,
      data,
      "Masters fetched"
    );
  } catch (err) {
    return fail(res, err);
  }
};

exports.raiseRequest = async (
  req,
  res
) => {
  try {
    const loggedInPrId =
      getLoggedInPrId(req);

    const payload = {
      ...req.body,
      prId: loggedInPrId,
    };

    const data =
      await service.raiseRequest(
        payload,
        req.user
      );

    return created(
      res,
      data,
      "Regularization request raised"
    );
  } catch (err) {
    return fail(res, err);
  }
};

exports.myRequests = async (
  req,
  res
) => {
  try {
    const {
      page,
      limit,
      offset,
    } = getPagination(req);

    const empPrId =
      getLoggedInPrId(req);

    const {
      rows,
      count,
    } =
      await service.getMyRequests(
        empPrId,
        {
          limit,
          offset,
          status:
            req.query.status ||
            null,
          fromDate:
            req.query.fromDate ||
            null,
          toDate:
            req.query.toDate ||
            null,
        }
      );

    return ok(
      res,
      {
        records: rows,
        pagination: {
          total: count,
          page,
          limit,
          totalPages:
            Math.ceil(
              count / limit
            ),
        },
      },
      "My requests fetched"
    );
  } catch (err) {
    return fail(res, err);
  }
};

exports.cancelRequest = async (
  req,
  res
) => {
  try {
    const empPrId =
      getLoggedInPrId(req);

    const data =
      await service.cancelRequest(
        Number(req.params.id),
        empPrId
      );

    return ok(
      res,
      data,
      "Request cancelled"
    );
  } catch (err) {
    return fail(res, err);
  }
};

exports.getById = async (
  req,
  res
) => {
  try {
    const data =
      await service.getRequestWithItems(
        Number(req.params.id)
      );

    if (!data) {
      return bad(
        res,
        "Request not found",
        404
      );
    }

    await assertCanReadRequest(req, data);
    return ok(
      res,
      data,
      "Request fetched"
    );
  } catch (err) {
    return fail(res, err);
  }
};

exports.managerPending = async (
  req,
  res
) => {
  try {
    const {
      page,
      limit,
      offset,
    } = getPagination(req);

    const managerPrId =
      getLoggedInPrId(req);

    const pending = await approvalService.getPendingApprovals({
      approverPrId: managerPrId,
      requestType: "REGULARIZATION",
      page,
      limit,
      fromDate: req.query.fromDate || null,
      toDate: req.query.toDate || null,
    });
    const records = await Promise.all(
      pending.items.map((item) => service.getRequestWithItems(item.request_id))
    );

    return ok(
      res,
      {
        records,
        pagination: {
          total: pending.total,
          page,
          limit,
          totalPages: pending.totalPages,
        },
      },
      "Pending requests for manager"
    );
  } catch (err) {
    return fail(res, err);
  }
};

exports.managerAction = async (
  req,
  res
) => {
  try {
    const {
      action,
      remarks,
    } = req.body;

    const managerPrId =
      getLoggedInPrId(req);

    const data =
      await service.workflowAction(
        Number(req.params.id),
        managerPrId,
        action,
        remarks
      );

    return ok(
      res,
      data,
      `Manager ${String(
        action || ""
      ).toLowerCase()}`
    );
  } catch (err) {
    return fail(res, err);
  }
};

exports.hrPending = async (
  req,
  res
) => {
  try {
    const {
      page,
      limit,
      offset,
    } = getPagination(req);

    const approverPrId = getLoggedInPrId(req);
    const pending = await approvalService.getPendingApprovals({
      approverPrId,
      requestType: "REGULARIZATION",
      page,
      limit,
      fromDate: req.query.fromDate || null,
      toDate: req.query.toDate || null,
    });
    const records = await Promise.all(
      pending.items.map((item) => service.getRequestWithItems(item.request_id))
    );

    return ok(
      res,
      {
        records,
        pagination: {
          total: pending.total,
          page,
          limit,
          totalPages: pending.totalPages,
        },
      },
      "Pending requests for HR"
    );
  } catch (err) {
    return fail(res, err);
  }
};

exports.hrAction = async (
  req,
  res
) => {
  try {
    const {
      action,
      remarks,
    } = req.body;

    const hrPrId =
      getLoggedInPrId(req);

    const data =
      await service.workflowAction(
        Number(req.params.id),
        hrPrId,
        action,
        remarks
      );

    return ok(
      res,
      data,
      `HR ${String(
        action || ""
      ).toLowerCase()}`
    );
  } catch (err) {
    return fail(res, err);
  }
};

exports.cancelHrAction = async (req, res) => {
  try {
    const hrPrId = getLoggedInPrId(req);

    const arId = Number(req.params.id);

    if (!Number.isInteger(arId) || arId <= 0) {
      return bad(res, "Invalid regularization id");
    }

    const remarks = req.body?.remarks || null;

    const data = await service.cancelHrAction(
      arId,
      hrPrId,
      remarks
    );

    return ok(
      res,
      data,
      "Regularization cancelled and attendance reverted"
    );
  } catch (err) {
    return fail(res, err);
  }
};

exports.getActivityLogByEmpDate =
  async (req, res) => {
    try {
      const {
        emp_id,
        punch_time,
      } = req.query;

      if (!emp_id) {
        return bad(
          res,
          "emp_id is required"
        );
      }

      const organization = await db.Organizations.findOne({
        where: { or_emp_id: String(emp_id).trim() },
        attributes: ["pr_id"],
      });
      if (!organization) {
        return bad(res, "Employee not found", 404);
      }
      if (
        Number(organization.pr_id) !== getLoggedInPrId(req) &&
        !hasAdminRole(req)
      ) {
        return bad(res, "You are not authorized to view this activity log", 403);
      }

      if (!punch_time) {
        return bad(
          res,
          "punch_time (YYYY-MM-DD) is required"
        );
      }

      const startOfDay = new Date(
        `${punch_time}T00:00:00.000Z`
      );

      const endOfDay = new Date(
        `${punch_time}T23:59:59.999Z`
      );

      if (
        Number.isNaN(
          startOfDay.getTime()
        )
      ) {
        return bad(
          res,
          "Invalid punch_time format. Use YYYY-MM-DD"
        );
      }

      const rows = await db.AttendanceLog.findAll({
  where: {
    emp_id: String(emp_id).trim(),
    punch_time: {
      [Op.between]: [
        startOfDay,
        endOfDay,
      ],
    },
  },
  order: [
    ["punch_time", "ASC"],
  ],
});

const records = rows.map(row => {
  const data = row.toJSON();

  return {
    ...data,
    punch_time: new Date(data.punch_time).toLocaleString("en-IN", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }),
  };
});

return ok(
  res,
  {
    emp_id,
    date: punch_time,
    total: records.length,
    records,
  },
  "Activity log fetched"
);
    } catch (err) {
      return fail(res, err);
    }
  };