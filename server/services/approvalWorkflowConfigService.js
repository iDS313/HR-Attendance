const db = require("../models");
const { Op } = require("sequelize");

const APPROVAL_MODES = new Set(["ANY_ONE", "ALL"]);
const APPROVER_TYPES = new Set([
  "REPORTING_LEVEL",
  "DESIGNATION_IN_CHAIN",
  "ROLE",
  "SPECIFIC_EMPLOYEE",
]);

function createError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function positiveInteger(value, name) {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) {
    throw createError(`${name} must be a positive integer`);
  }
  return number;
}

async function validateStep(input, transaction) {
  const name = String(input.step_name || "").trim();
  const stepOrder = positiveInteger(input.step_order, "step_order");
  const approverTypeId = positiveInteger(input.approver_type_id, "approver_type_id");
  const mode = String(input.approval_mode || "ANY_ONE").trim().toUpperCase();
  if (!name || name.length > 150) {
    throw createError("step_name is required and must be at most 150 characters");
  }
  if (!APPROVAL_MODES.has(mode)) {
    throw createError("approval_mode must be ANY_ONE or ALL");
  }

  const approverType = await db.ApprovalApproverType.findOne({
    where: { id: approverTypeId, is_active: true },
    transaction,
  });
  if (!approverType) throw createError("Active approver_type_id not found", 400);

  const code = String(approverType.code).toUpperCase();
  if (!APPROVER_TYPES.has(code)) {
    throw createError(`Unsupported approver type '${code}'`);
  }

  const step = {
    step_name: name,
    step_order: stepOrder,
    approver_type_id: approverTypeId,
    approval_mode: mode,
    is_mandatory: input.is_mandatory === undefined ? true : input.is_mandatory,
    hierarchy_level: null,
    designation_id: null,
    role_id: null,
    specific_employee_pr_id: null,
  };

  if (typeof step.is_mandatory !== "boolean") {
    throw createError("is_mandatory must be a boolean");
  }

  if (code === "REPORTING_LEVEL") {
    step.hierarchy_level = positiveInteger(input.hierarchy_level, "hierarchy_level");
  } else if (code === "DESIGNATION_IN_CHAIN") {
    step.designation_id = positiveInteger(input.designation_id, "designation_id");
    const designation = await db.DesignationMaster.findOne({
      where: { designation_id: step.designation_id, is_active: true },
      transaction,
    });
    if (!designation) throw createError("designation_id does not exist");
  } else if (code === "ROLE") {
    step.role_id = positiveInteger(input.role_id, "role_id");
    const role = await db.UsrRoleMaster.findByPk(step.role_id, { transaction });
    if (!role) throw createError("role_id does not exist");
  } else {
    step.specific_employee_pr_id = positiveInteger(
      input.specific_employee_pr_id,
      "specific_employee_pr_id"
    );
    const organization = await db.Organizations.findOne({
      where: { pr_id: step.specific_employee_pr_id, or_is_active: true },
      transaction,
    });
    if (!organization) throw createError("specific_employee_pr_id must identify an active employee");
  }

  return step;
}

async function getRequestType(id, transaction) {
  const requestType = await db.ApprovalRequestType.findByPk(positiveInteger(id, "request_type_id"), {
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
  if (!requestType) throw createError("Approval request type not found", 404);
  return requestType;
}

async function getWorkflow(id, transaction, lock = false) {
  const workflow = await db.ApprovalWorkflow.findByPk(positiveInteger(id, "workflow_id"), {
    transaction,
    ...(lock ? { lock: transaction.LOCK.UPDATE } : {}),
  });
  if (!workflow) throw createError("Approval workflow not found", 404);
  return workflow;
}

async function loadWorkflowDetails(workflowId, transaction) {
  return db.ApprovalWorkflow.findByPk(workflowId, {
    include: [
      {
        model: db.ApprovalWorkflowStep,
        as: "steps",
        include: [{ model: db.ApprovalApproverType, as: "approverType" }],
      },
    ],
    order: [[{ model: db.ApprovalWorkflowStep, as: "steps" }, "step_order", "ASC"]],
    transaction,
  });
}

async function nextVersion(requestTypeId, transaction) {
  const latest = await db.ApprovalWorkflow.max("version", {
    where: { request_type_id: requestTypeId },
    transaction,
  });
  return Number(latest || 0) + 1;
}

async function workflowHasInstances(workflowId, transaction) {
  return (await db.ApprovalInstance.count({ where: { workflow_id: workflowId }, transaction })) > 0;
}

async function makeVersionCopy(workflow, transaction, actorId) {
  await db.ApprovalRequestType.findByPk(workflow.request_type_id, {
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
  const wasActive = workflow.is_active;
  const version = await nextVersion(workflow.request_type_id, transaction);
  const copy = await db.ApprovalWorkflow.create(
    {
      request_type_id: workflow.request_type_id,
      workflow_name: workflow.workflow_name,
      description: workflow.description,
      version,
      is_active: wasActive,
      created_by: actorId,
      updated_by: actorId,
    },
    { transaction }
  );
  const oldSteps = await db.ApprovalWorkflowStep.findAll({
    where: { workflow_id: workflow.id },
    order: [["step_order", "ASC"]],
    transaction,
  });
  if (oldSteps.length) {
    await db.ApprovalWorkflowStep.bulkCreate(
      oldSteps.map((step) => ({
        workflow_id: copy.id,
        step_name: step.step_name,
        step_order: step.step_order,
        approver_type_id: step.approver_type_id,
        hierarchy_level: step.hierarchy_level,
        designation_id: step.designation_id,
        role_id: step.role_id,
        specific_employee_pr_id: step.specific_employee_pr_id,
        approval_mode: step.approval_mode,
        is_mandatory: step.is_mandatory,
        created_by: actorId,
        updated_by: actorId,
      })),
      { transaction }
    );
  }
  if (wasActive) {
    await workflow.update({ is_active: false, updated_by: actorId }, { transaction });
  }
  return copy;
}

async function editableWorkflow(workflowId, transaction, actorId) {
  const workflow = await getWorkflow(workflowId, transaction, true);
  return (await workflowHasInstances(workflow.id, transaction))
    ? makeVersionCopy(workflow, transaction, actorId)
    : workflow;
}

async function createWorkflow(payload, actorId) {
  return db.sequelize.transaction(async (transaction) => {
    const requestType = await getRequestType(payload.request_type_id, transaction);
    if (!requestType.is_active) throw createError("Cannot create a workflow for an inactive request type", 409);
    const workflowName = String(payload.workflow_name || "").trim();
    if (!workflowName || workflowName.length > 150) {
      throw createError("workflow_name is required and must be at most 150 characters");
    }

    await db.ApprovalRequestType.findByPk(requestType.id, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    const workflow = await db.ApprovalWorkflow.create(
      {
        request_type_id: requestType.id,
        workflow_name: workflowName,
        description: payload.description || null,
        version: await nextVersion(requestType.id, transaction),
        is_active: false,
        created_by: actorId,
        updated_by: actorId,
      },
      { transaction }
    );

    if (payload.steps !== undefined) {
      if (!Array.isArray(payload.steps)) throw createError("steps must be an array");
      for (const stepInput of payload.steps) {
        const step = await validateStep(stepInput, transaction);
        await db.ApprovalWorkflowStep.create(
          { ...step, workflow_id: workflow.id, created_by: actorId, updated_by: actorId },
          { transaction }
        );
      }
    }
    return loadWorkflowDetails(workflow.id, transaction);
  });
}

async function listWorkflows(filters = {}) {
  const where = {};
  if (filters.request_type_id) where.request_type_id = positiveInteger(filters.request_type_id, "request_type_id");
  if (filters.is_active !== undefined) {
    if (filters.is_active !== "true" && filters.is_active !== "false") {
      throw createError("is_active must be true or false");
    }
    where.is_active = filters.is_active === "true";
  }
  return db.ApprovalWorkflow.findAll({
    where,
    include: [
      { model: db.ApprovalRequestType, as: "requestType" },
      { model: db.ApprovalWorkflowStep, as: "steps", include: [{ model: db.ApprovalApproverType, as: "approverType" }] },
    ],
    order: [["request_type_id", "ASC"], ["version", "DESC"]],
  });
}

async function getWorkflowDetails(workflowId) {
  const workflow = await loadWorkflowDetails(positiveInteger(workflowId, "workflow_id"));
  if (!workflow) throw createError("Approval workflow not found", 404);
  return workflow;
}

async function updateWorkflow(workflowId, payload, actorId) {
  return db.sequelize.transaction(async (transaction) => {
    let workflow = await editableWorkflow(workflowId, transaction, actorId);
    const update = { updated_by: actorId };
    if (payload.workflow_name !== undefined) {
      const name = String(payload.workflow_name).trim();
      if (!name || name.length > 150) throw createError("workflow_name is invalid");
      update.workflow_name = name;
    }
    if (payload.description !== undefined) update.description = payload.description || null;
    await workflow.update(update, { transaction });
    return loadWorkflowDetails(workflow.id, transaction);
  });
}

async function setWorkflowActive(workflowId, isActive, actorId) {
  return db.sequelize.transaction(async (transaction) => {
    const workflow = await getWorkflow(workflowId, transaction, true);
    if (isActive) {
      const requestType = await db.ApprovalRequestType.findByPk(workflow.request_type_id, {
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!requestType?.is_active) {
        throw createError("Cannot activate a workflow for an inactive request type", 409);
      }
      const steps = await db.ApprovalWorkflowStep.findAll({
        where: { workflow_id: workflow.id },
        transaction,
      });
      if (!steps.length) throw createError("Cannot activate a workflow without steps");
      for (const step of steps) {
        await validateStep(step.toJSON(), transaction);
      }
      await db.ApprovalWorkflow.update(
        { is_active: false, updated_by: actorId },
        {
          where: {
            request_type_id: workflow.request_type_id,
            is_active: true,
            id: { [Op.ne]: workflow.id },
          },
          transaction,
        }
      );
    }
    await workflow.update({ is_active: isActive, updated_by: actorId }, { transaction });
    return loadWorkflowDetails(workflow.id, transaction);
  });
}

async function addStep(workflowId, payload, actorId) {
  return db.sequelize.transaction(async (transaction) => {
    const workflow = await editableWorkflow(workflowId, transaction, actorId);
    const step = await validateStep(payload, transaction);
    const duplicate = await db.ApprovalWorkflowStep.findOne({
      where: { workflow_id: workflow.id, step_order: step.step_order },
      transaction,
    });
    if (duplicate) throw createError("step_order is already used in this workflow", 409);
    await db.ApprovalWorkflowStep.create(
      { ...step, workflow_id: workflow.id, created_by: actorId, updated_by: actorId },
      { transaction }
    );
    return loadWorkflowDetails(workflow.id, transaction);
  });
}

async function updateStep(workflowId, stepId, payload, actorId) {
  return db.sequelize.transaction(async (transaction) => {
    const workflow = await editableWorkflow(workflowId, transaction, actorId);
    const sourceStep = await db.ApprovalWorkflowStep.findOne({
      where: { workflow_id: workflowId, id: positiveInteger(stepId, "step_id") },
      transaction,
    });
    if (!sourceStep) throw createError("Workflow step not found", 404);
    const targetStep = workflow.id === Number(workflowId)
      ? sourceStep
      : await db.ApprovalWorkflowStep.findOne({
          where: { workflow_id: workflow.id, step_order: sourceStep.step_order },
          transaction,
        });
    if (!targetStep) throw createError("Versioned workflow step not found", 409);

    const step = await validateStep({ ...sourceStep.toJSON(), ...payload }, transaction);
    const duplicate = await db.ApprovalWorkflowStep.findOne({
      where: {
        workflow_id: workflow.id,
        step_order: step.step_order,
        id: { [Op.ne]: targetStep.id },
      },
      transaction,
    });
    if (duplicate) throw createError("step_order is already used in this workflow", 409);
    await targetStep.update({ ...step, updated_by: actorId }, { transaction });
    return loadWorkflowDetails(workflow.id, transaction);
  });
}

async function deleteStep(workflowId, stepId, actorId) {
  return db.sequelize.transaction(async (transaction) => {
    const workflow = await editableWorkflow(workflowId, transaction, actorId);
    const sourceStep = await db.ApprovalWorkflowStep.findOne({
      where: { workflow_id: workflowId, id: positiveInteger(stepId, "step_id") },
      transaction,
    });
    if (!sourceStep) throw createError("Workflow step not found", 404);
    const targetStep = workflow.id === Number(workflowId)
      ? sourceStep
      : await db.ApprovalWorkflowStep.findOne({
          where: { workflow_id: workflow.id, step_order: sourceStep.step_order },
          transaction,
        });
    if (!targetStep) throw createError("Versioned workflow step not found", 409);
    if (workflow.is_active) {
      const stepCount = await db.ApprovalWorkflowStep.count({
        where: { workflow_id: workflow.id },
        transaction,
      });
      if (stepCount <= 1) {
        throw createError("An active workflow must retain at least one step", 409);
      }
    }
    await targetStep.destroy({ transaction });
    return loadWorkflowDetails(workflow.id, transaction);
  });
}

async function getApproverTypes() {
  return db.ApprovalApproverType.findAll({
    where: { is_active: true },
    order: [["code", "ASC"]],
  });
}

module.exports = {
  createWorkflow,
  listWorkflows,
  getWorkflowDetails,
  updateWorkflow,
  setWorkflowActive,
  addStep,
  updateStep,
  deleteStep,
  getApproverTypes,
};
