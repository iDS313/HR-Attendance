const service = require("../services/approvalWorkflowConfigService");

function respondError(res, error) {
  console.error("[Approval workflow configuration]", error);
  const statusCode = error.statusCode ||
    (error.original?.code === "23505" ? 409 :
      error.original?.code === "23503" ? 400 : 500);
  return res.status(statusCode).json({
    success: false,
    message: error.message || "Internal server error",
  });
}

function actorId(req) {
  const id = Number(req.user?.pr_id ?? req.user?.Pr_Id ?? req.user?.id);
  if (!Number.isInteger(id) || id <= 0) {
    const error = new Error("Employee information not found in authentication token.");
    error.statusCode = 401;
    throw error;
  }
  return id;
}

function endpoint(action, statusCode = 200, message = "Success") {
  return async (req, res) => {
    try {
      const data = await action(req);
      return res.status(statusCode).json({ success: true, message, data });
    } catch (error) {
      return respondError(res, error);
    }
  };
}

exports.list = endpoint((req) => service.listWorkflows(req.query), 200, "Workflows fetched");
exports.details = endpoint((req) => service.getWorkflowDetails(req.params.id), 200, "Workflow fetched");
exports.create = endpoint(
  (req) => service.createWorkflow(req.body || {}, actorId(req)),
  201,
  "Workflow created"
);
exports.update = endpoint(
  (req) => service.updateWorkflow(req.params.id, req.body || {}, actorId(req)),
  200,
  "Workflow updated"
);
exports.activate = endpoint(
  (req) => service.setWorkflowActive(req.params.id, true, actorId(req)),
  200,
  "Workflow activated"
);
exports.deactivate = endpoint(
  (req) => service.setWorkflowActive(req.params.id, false, actorId(req)),
  200,
  "Workflow deactivated"
);
exports.addStep = endpoint(
  (req) => service.addStep(req.params.id, req.body || {}, actorId(req)),
  201,
  "Workflow step added"
);
exports.updateStep = endpoint(
  (req) => service.updateStep(req.params.id, req.params.stepId, req.body || {}, actorId(req)),
  200,
  "Workflow step updated"
);
exports.deleteStep = endpoint(
  (req) => service.deleteStep(req.params.id, req.params.stepId, actorId(req)),
  200,
  "Workflow step deleted"
);
exports.approverTypes = endpoint(() => service.getApproverTypes(), 200, "Approver types fetched");
