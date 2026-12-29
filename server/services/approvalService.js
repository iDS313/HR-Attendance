"use strict";

/**
 * services/approvalService.js
 *
 * Common, configurable approval engine used by every module (Leave,
 * Regularization, ...). It owns the approval state only: who must approve, in
 * which order, who already did. Module specific work (leave quota, attendance
 * rows, emails) stays in the module and is plugged in through
 * registerRequestTypeHandler().
 *
 * Every state-changing function must be called with an open Sequelize
 * transaction and never sends emails itself (see runAfterCommit).
 */

const db = require("../models");
const { Op } = require("sequelize");

/* =====================================================================
 * constants / configuration
 * ===================================================================== */

const INSTANCE_STATUS = Object.freeze({
  PENDING: "PENDING",
  APPROVED: "APPROVED",
  REJECTED: "REJECTED",
  CANCELLED: "CANCELLED",
  SUPERSEDED: "SUPERSEDED",
});

const STEP_STATUS = Object.freeze({
  WAITING: "WAITING",
  PENDING: "PENDING",
  APPROVED: "APPROVED",
  REJECTED: "REJECTED",
  SKIPPED: "SKIPPED",
});

const APPROVAL_MODE = Object.freeze({ ANY_ONE: "ANY_ONE", ALL: "ALL" });

const APPROVER_TYPE = Object.freeze({
  REPORTING_LEVEL: "REPORTING_LEVEL",
  DESIGNATION_IN_CHAIN: "DESIGNATION_IN_CHAIN",
  ROLE: "ROLE",
  SPECIFIC_EMPLOYEE: "SPECIFIC_EMPLOYEE",
});

const CONFIG = {
  // What organizations.or_reporting_to_id points to:
  //   PR_ID -> the manager's organizations.pr_id   (what your current code assumes)
  //   OR_ID -> the manager's organizations.or_id
  REPORTING_TO_REFERENCES: String(
    process.env.APPROVAL_REPORTING_TO_REFERENCES || "OR_ID"
  ).toUpperCase(),

  // An employee can never approve their own request unless this is switched on.
  ALLOW_SELF_APPROVAL: process.env.APPROVAL_ALLOW_SELF_APPROVAL === "true",

  MAX_HIERARCHY_DEPTH: 50,
  NOTIFY_RETRIES: 3,
};

if (!["PR_ID", "OR_ID"].includes(CONFIG.REPORTING_TO_REFERENCES)) {
  throw new Error("APPROVAL_REPORTING_TO_REFERENCES must be PR_ID or OR_ID");
}

const NOW_IST = db.Sequelize.literal("(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')");

/* =====================================================================
 * small helpers
 * ===================================================================== */

class ApprovalError extends Error {
  constructor(message, statusCode = 400, code = "APPROVAL_ERROR", details = null) {
    super(message);
    this.name = "ApprovalError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

const fail = (message, statusCode, code, details) =>
  new ApprovalError(message, statusCode, code, details);

const num = (value) => (value === null || value === undefined ? null : Number(value));

const unique = (list) => [...new Set(list)];

function assertTransaction(transaction, fnName) {
  if (!transaction) {
    throw new Error(`${fnName} must be called inside an open Sequelize transaction`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isActiveOrg = (org) => Boolean(org) && org.or_is_active !== false;

/**
 * Run a notification only AFTER the transaction has committed (never inside it),
 * with a few retries. Failures are logged and never break the request.
 * Nothing runs if the transaction rolls back.
 */
function runAfterCommit(transaction, task, label = "notification") {
  const execute = async () => {
    for (let attempt = 1; attempt <= CONFIG.NOTIFY_RETRIES; attempt += 1) {
      try {
        await task();
        return;
      } catch (err) {
        console.error(
          `[approval] ${label} failed (attempt ${attempt}/${CONFIG.NOTIFY_RETRIES}):`,
          err.message
        );
        if (attempt < CONFIG.NOTIFY_RETRIES) await sleep(500 * attempt);
      }
    }
  };

  if (transaction && typeof transaction.afterCommit === "function") {
    transaction.afterCommit(() => {
      execute(); // fire and forget; execute() never throws
    });
  } else {
    setImmediate(() => {
      execute();
    });
  }
}

/* =====================================================================
 * module handlers (what happens in the module when the workflow finishes)
 * ===================================================================== */

const handlerRegistry = new Map();

/**
 * handlers = {
 *   onStepApproved: async ({ transaction, requestId, instance, actorPrId, remarks, ... }) => {},
 *   onFinalApproved: async ({ transaction, requestId, instance, actorPrId, remarks }) => {},
 *   onRejected:      async ({ transaction, requestId, instance, actorPrId, remarks }) => {},
 * }
 * They run INSIDE the same transaction, so a failure rolls the approval back.
 */
function registerRequestTypeHandler(requestTypeCode, handlers) {
  const allowed = ["onStepApproved", "onFinalApproved", "onRejected"];
  for (const key of Object.keys(handlers || {})) {
    if (!allowed.includes(key) || typeof handlers[key] !== "function") {
      throw new Error(`Invalid approval handler '${key}' for ${requestTypeCode}`);
    }
  }
  handlerRegistry.set(String(requestTypeCode).toUpperCase(), handlers);
}

function getHandlers(requestTypeCode, override) {
  return override || handlerRegistry.get(String(requestTypeCode).toUpperCase()) || {};
}

/* =====================================================================
 * request types, workflows, steps
 * ===================================================================== */

async function getRequestType(idOrCode, { transaction, requireActive = true } = {}) {
  const asId = /^\d+$/.test(String(idOrCode));
  const where = asId ? { id: Number(idOrCode) } : { code: String(idOrCode).toUpperCase() };

  const requestType = await db.ApprovalRequestType.findOne({ where, transaction });

  if (!requestType) {
    throw fail(`Unknown approval request type '${idOrCode}'`, 404, "REQUEST_TYPE_NOT_FOUND");
  }
  if (requireActive && !requestType.is_active) {
    throw fail(`Approval request type '${requestType.code}' is not active`, 422, "REQUEST_TYPE_INACTIVE");
  }
  return requestType;
}

async function getActiveWorkflow(requestTypeId, { transaction } = {}) {
  return db.ApprovalWorkflow.findOne({
    where: { request_type_id: requestTypeId, is_active: true },
    transaction,
  });
}

async function getWorkflowSteps(workflowId, { transaction } = {}) {
  return db.ApprovalWorkflowStep.findAll({
    where: { workflow_id: workflowId },
    include: [{ model: db.ApprovalApproverType, as: "approverType" }],
    order: [["step_order", "ASC"]],
    transaction,
  });
}

/* =====================================================================
 * reporting hierarchy
 * ===================================================================== */

async function getOrganizationByPrId(prId, transaction) {
  const rows = await db.Organizations.findAll({ where: { pr_id: Number(prId) }, transaction });
  return rows.find(isActiveOrg) || rows[0] || null;
}

async function getManagerOrganization(org, transaction) {
  const ref = org.or_reporting_to_id;
  if (ref === null || ref === undefined) return null;

  if (CONFIG.REPORTING_TO_REFERENCES === "OR_ID") {
    const byOrId = await db.Organizations.findOne({
      where: { or_id: Number(ref) },
      transaction,
    });
    if (byOrId) return byOrId;

    return getOrganizationByPrId(ref, transaction);
  }

  const byPrId = await getOrganizationByPrId(ref, transaction);
  if (byPrId) return byPrId;

  return db.Organizations.findOne({ where: { or_id: Number(ref) }, transaction });
}

/**
 * Walks up the reporting line of an employee.
 *
 *  - chain[0] is the direct manager, chain[1] the manager's manager, ...
 *  - inactive managers are walked through but not included, so "level N" means
 *    the Nth ACTIVE manager above the employee
 *  - a self-reporting manager ends the chain; other loops throw HIERARCHY_CYCLE
 *  - a reporting id that points to nobody ends the chain (brokenReason)
 */
async function getReportingChain(employeePrId, { maxLevels = CONFIG.MAX_HIERARCHY_DEPTH, transaction } = {}) {
  const employee = await getOrganizationByPrId(employeePrId, transaction);

  if (!employee) {
    throw fail(`Employee ${employeePrId} was not found in organizations`, 422, "EMPLOYEE_NOT_FOUND");
  }
  if (!isActiveOrg(employee)) {
    throw fail(`Employee ${employeePrId} is not active`, 422, "EMPLOYEE_INACTIVE");
  }

  const visited = new Set([String(employee.pr_id)]);
  const chain = [];
  let brokenReason = null;
  let current = employee;
  let hops = 0;

  while (current.or_reporting_to_id !== null && current.or_reporting_to_id !== undefined) {
    hops += 1;
    if (hops > CONFIG.MAX_HIERARCHY_DEPTH) {
      throw fail("Reporting hierarchy is too deep", 422, "HIERARCHY_TOO_DEEP");
    }

    const manager = await getManagerOrganization(current, transaction);

    if (!manager) {
      brokenReason = "MISSING_MANAGER";
      break;
    }

    if (String(manager.pr_id) === String(current.pr_id)) {
      break;
    }

    const key = String(manager.pr_id);
    if (visited.has(key)) {
      throw fail(
        `Reporting hierarchy cycle detected at employee pr_id ${key}`,
        422,
        "HIERARCHY_CYCLE",
        { prId: Number(key) }
      );
    }
    visited.add(key);

    if (isActiveOrg(manager)) {
      chain.push(manager);
      if (chain.length >= maxLevels) break;
    }
    current = manager;
  }

  return { employee, chain, brokenReason };
}

/* =====================================================================
 * approver resolvers (one per approver type code)
 * ===================================================================== */

function createResolutionContext(employeePrId, transaction) {
  let chainPromise = null;
  return {
    employeePrId: Number(employeePrId),
    transaction,
    getChain() {
      if (!chainPromise) chainPromise = getReportingChain(employeePrId, { transaction });
      return chainPromise;
    },
  };
}

async function resolveReportingLevel(step, ctx) {
  const level = Number(step.hierarchy_level);
  if (!Number.isInteger(level) || level < 1) {
    throw fail(`Step '${step.step_name}' has an invalid hierarchy_level`, 422, "INVALID_STEP_CONFIG");
  }
  const { chain } = await ctx.getChain();
  const manager = chain[level - 1];
  return manager ? [Number(manager.pr_id)] : [];
}

async function resolveDesignationApprovers(step, ctx) {
  if (!step.designation_id) {
    throw fail(`Step '${step.step_name}' has no designation_id`, 422, "INVALID_STEP_CONFIG");
  }
  const { chain } = await ctx.getChain();
  const manager = chain.find((org) => Number(org.or_designation_id) === Number(step.designation_id));
  return manager ? [Number(manager.pr_id)] : [];
}

async function resolveRoleApprovers(step, ctx) {
  if (!step.role_id) {
    throw fail(`Step '${step.step_name}' has no role_id`, 422, "INVALID_STEP_CONFIG");
  }

  const links = await db.UserRoleRelation.findAll({
    where: { rl_role_id: Number(step.role_id) },
    attributes: ["pr_id"],
    transaction: ctx.transaction,
  });

  const prIds = unique(links.map((link) => Number(link.pr_id)));
  if (!prIds.length) return [];

  const orgs = await db.Organizations.findAll({
    where: { pr_id: { [Op.in]: prIds } },
    transaction: ctx.transaction,
  });

  return unique(orgs.filter(isActiveOrg).map((org) => Number(org.pr_id)));
}

async function resolveSpecificEmployee(step, ctx) {
  if (!step.specific_employee_pr_id) {
    throw fail(`Step '${step.step_name}' has no specific_employee_pr_id`, 422, "INVALID_STEP_CONFIG");
  }
  const org = await getOrganizationByPrId(step.specific_employee_pr_id, ctx.transaction);
  return isActiveOrg(org) ? [Number(org.pr_id)] : [];
}

// registry keyed by approver type CODE (the codes live in approval_approver_types)
const resolverRegistry = new Map([
  [APPROVER_TYPE.REPORTING_LEVEL, resolveReportingLevel],
  [APPROVER_TYPE.DESIGNATION_IN_CHAIN, resolveDesignationApprovers],
  [APPROVER_TYPE.ROLE, resolveRoleApprovers],
  [APPROVER_TYPE.SPECIFIC_EMPLOYEE, resolveSpecificEmployee],
]);

// lets you add a new approver type later without touching the engine
function registerResolver(approverTypeCode, resolverFn) {
  if (typeof resolverFn !== "function") throw new Error("resolverFn must be a function");
  resolverRegistry.set(String(approverTypeCode).toUpperCase(), resolverFn);
}

/**
 * Resolves the real approvers (pr_id list) of ONE workflow step.
 * The employee is removed from the list unless ALLOW_SELF_APPROVAL is on.
 */
async function resolveApprovers(step, ctx) {
  const typeCode = step.approverType ? step.approverType.code : null;
  const resolver = typeCode ? resolverRegistry.get(typeCode) : null;

  if (!resolver) {
    throw fail(
      `No approver resolver is registered for approver type '${typeCode}' (step '${step.step_name}')`,
      500,
      "RESOLVER_NOT_FOUND"
    );
  }

  const resolved = unique((await resolver(step, ctx)).map(Number));
  const approverPrIds = CONFIG.ALLOW_SELF_APPROVAL
    ? resolved
    : resolved.filter((id) => id !== ctx.employeePrId);

  let topLevelEmployee = false;
  if (
    typeCode === APPROVER_TYPE.REPORTING_LEVEL &&
    !approverPrIds.length &&
    !resolved.length
  ) {
    const { employee, chain } = await ctx.getChain();
    const reportingTo = employee?.or_reporting_to_id;
    topLevelEmployee =
      chain.length === 0 &&
      reportingTo !== null &&
      reportingTo !== undefined &&
      (Number(reportingTo) === Number(employee.or_id) ||
        Number(reportingTo) === Number(employee.pr_id));
  }

  return {
    approverPrIds,
    selfExcluded: resolved.length > approverPrIds.length,
    topLevelEmployee,
  };
}

function describeStep(step) {
  const code = step.approverType ? step.approverType.code : "?";
  const detail =
    code === APPROVER_TYPE.REPORTING_LEVEL
      ? `level ${step.hierarchy_level}`
      : code === APPROVER_TYPE.DESIGNATION_IN_CHAIN
      ? `designation ${step.designation_id}`
      : code === APPROVER_TYPE.ROLE
      ? `role ${step.role_id}`
      : code === APPROVER_TYPE.SPECIFIC_EMPLOYEE
      ? `employee ${step.specific_employee_pr_id}`
      : "";
  return `'${step.step_name}' (${code}${detail ? ` ${detail}` : ""})`;
}

/**
 * Resolves every step of a workflow for one employee.
 * Throws a validation error when a MANDATORY step has nobody to approve it.
 * Returns [{ step, approverPrIds, selfExcluded }] in step order.
 */
async function resolveWorkflowApprovers(steps, employeePrId, transaction) {
  const ctx = createResolutionContext(employeePrId, transaction);
  const results = [];
  const problems = [];

  for (const step of steps) {
    const resolved = await resolveApprovers(step, ctx);
    results.push({ step, ...resolved });

    if (
      !resolved.approverPrIds.length &&
      step.is_mandatory &&
      !resolved.topLevelEmployee
    ) {
      problems.push({
        stepId: Number(step.id),
        stepName: step.step_name,
        reason: resolved.selfExcluded ? "ONLY_THE_REQUESTER_MATCHES" : "NO_APPROVER_FOUND",
        message: `Mandatory step ${describeStep(step)} has no approver${
          resolved.selfExcluded ? " other than the requester" : ""
        }`,
      });
    }
  }

  if (problems.length) {
    throw fail(
      `Approval workflow cannot be started: ${problems.map((p) => p.message).join("; ")}`,
      422,
      "APPROVER_NOT_RESOLVED",
      problems
    );
  }

  return results;
}

/* =====================================================================
 * instances
 * ===================================================================== */

async function createApprovalInstance({ workflow, requestType, requestId, employeePrId, attemptNo, transaction }) {
  return db.ApprovalInstance.create(
    {
      workflow_id: workflow.id,
      request_type_id: requestType.id,
      request_id: requestId,
      employee_pr_id: employeePrId,
      attempt_no: attemptNo,
      status: INSTANCE_STATUS.PENDING,
      is_current: true,
      submitted_at: NOW_IST,
      created_at: NOW_IST,
      updated_at: NOW_IST,
    },
    { transaction }
  );
}

/**
 * One row per resolved approver. The first step that has approvers becomes
 * PENDING, later ones WAITING. An optional step nobody could be resolved for
 * gets a single SKIPPED row (kept for the history).
 */
async function createApprovalInstanceSteps({ instance, resolved, transaction }) {
  const firstActionable = resolved.find((item) => item.approverPrIds.length > 0);

  if (!firstActionable) {
    throw fail("No approver could be resolved for any workflow step", 422, "APPROVER_NOT_RESOLVED");
  }

  const firstOrder = Number(firstActionable.step.step_order);
  const rows = [];

  for (const { step, approverPrIds } of resolved) {
    const base = {
      instance_id: instance.id,
      workflow_step_id: step.id,
      step_order: step.step_order,
      approval_mode: step.approval_mode,
      is_mandatory: step.is_mandatory,
      created_at: NOW_IST,
      updated_at: NOW_IST,
    };

    if (!approverPrIds.length) {
      rows.push({
        ...base,
        approver_pr_id: null,
        status: STEP_STATUS.SKIPPED,
        remarks: "No approver could be resolved (optional step skipped)",
        acted_at: NOW_IST,
      });
      continue;
    }

    for (const approverPrId of approverPrIds) {
      const isFirst = Number(step.step_order) === firstOrder;
      rows.push({
        ...base,
        approver_pr_id: approverPrId,
        status: isFirst ? STEP_STATUS.PENDING : STEP_STATUS.WAITING,
        assigned_at: isFirst ? NOW_IST : null,
      });
    }
  }

  const created = await db.ApprovalInstanceStep.bulkCreate(rows, { transaction });

  await instance.update({ current_step_order: firstOrder, updated_at: NOW_IST }, { transaction });

  return {
    steps: created,
    firstStepOrder: firstOrder,
    pendingApproverPrIds: unique(
      rows
        .filter((r) => r.status === STEP_STATUS.PENDING)
        .map((r) => Number(r.approver_pr_id))
    ),
  };
}

async function loadSteps(instanceId, transaction, lock = false) {
  return db.ApprovalInstanceStep.findAll({
    where: { instance_id: instanceId },
    order: [
      ["step_order", "ASC"],
      ["id", "ASC"],
    ],
    transaction,
    ...(lock ? { lock: transaction.LOCK.UPDATE } : {}),
  });
}

/**
 * Marks an instance SUPERSEDED (old history is kept) and closes its open steps.
 */
async function supersedeInstance(instance, { transaction, remarks = "Superseded by a newer submission" } = {}) {
  assertTransaction(transaction, "supersedeInstance");

  await db.ApprovalInstanceStep.update(
    { status: STEP_STATUS.SKIPPED, remarks, acted_at: NOW_IST, updated_at: NOW_IST },
    {
      where: {
        instance_id: instance.id,
        status: { [Op.in]: [STEP_STATUS.WAITING, STEP_STATUS.PENDING] },
      },
      transaction,
    }
  );

  await instance.update(
    {
      status: INSTANCE_STATUS.SUPERSEDED,
      is_current: false,
      current_step_order: null,
      completed_at: instance.completed_at || NOW_IST,
      updated_at: NOW_IST,
    },
    { transaction }
  );

  return instance;
}

async function submitInternal({ requestTypeCode, requestId, employeePrId, transaction, resubmit }) {
  assertTransaction(transaction, resubmit ? "resubmitForApproval" : "submitForApproval");

  if (!requestId) throw fail("requestId is required", 400, "VALIDATION");
  if (!employeePrId) throw fail("employeePrId is required", 400, "VALIDATION");

  const requestType = await getRequestType(requestTypeCode, { transaction });
  await db.ApprovalRequestType.findByPk(requestType.id, {
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
  const workflow = await getActiveWorkflow(requestType.id, { transaction });

  if (!workflow) {
    throw fail(`No active approval workflow is configured for ${requestType.code}`, 422, "NO_ACTIVE_WORKFLOW");
  }

  const steps = await getWorkflowSteps(workflow.id, { transaction });
  if (!steps.length) {
    throw fail(`The active ${requestType.code} workflow has no steps`, 422, "WORKFLOW_HAS_NO_STEPS");
  }

  const previous = await db.ApprovalInstance.findAll({
    where: { request_type_id: requestType.id, request_id: Number(requestId) },
    order: [["attempt_no", "DESC"]],
    transaction,
    lock: transaction.LOCK.UPDATE,
  });

  if (previous.length && !resubmit) {
    throw fail(
      "This request already has an approval workflow; use resubmitForApproval to start a new attempt",
      409,
      "INSTANCE_EXISTS"
    );
  }

  // resolve BEFORE touching anything: a missing mandatory approver aborts the submission
  const resolved = await resolveWorkflowApprovers(steps, employeePrId, transaction);

  const current = previous.find((item) => item.is_current);
  if (current) {
    await supersedeInstance(current, { transaction });
  }

  const attemptNo = previous.length ? Number(previous[0].attempt_no) + 1 : 1;

  const instance = await createApprovalInstance({
    workflow,
    requestType,
    requestId: Number(requestId),
    employeePrId: Number(employeePrId),
    attemptNo,
    transaction,
  });

  const created = await createApprovalInstanceSteps({ instance, resolved, transaction });

  return {
    instance,
    workflow,
    attemptNo,
    currentStepOrder: created.firstStepOrder,
    pendingApproverPrIds: created.pendingApproverPrIds,
  };
}

/** First submission of a request. */
function submitForApproval(options) {
  return submitInternal({ ...options, resubmit: false });
}

/** Employee edited and re-submitted: old instance is kept as SUPERSEDED, approvers are resolved again. */
function resubmitForApproval(options) {
  return submitInternal({ ...options, resubmit: true });
}

/* =====================================================================
 * approving / rejecting
 * ===================================================================== */

async function loadPendingContext({ requestTypeCode, requestId, transaction }) {
  const requestType = await getRequestType(requestTypeCode, { transaction, requireActive: false });

  const instance = await db.ApprovalInstance.findOne({
    where: { request_type_id: requestType.id, request_id: Number(requestId), is_current: true },
    transaction,
    lock: transaction.LOCK.UPDATE,
  });

  if (!instance) {
    throw fail("No approval workflow was found for this request", 404, "INSTANCE_NOT_FOUND");
  }
  if (instance.status !== INSTANCE_STATUS.PENDING) {
    throw fail(`This request is already ${instance.status}`, 409, "INSTANCE_NOT_PENDING");
  }

  const steps = await loadSteps(instance.id, transaction, true);
  return { requestType, instance, steps };
}

function findAssignedStep(instance, steps, approverPrId) {
  const actor = Number(approverPrId);

  if (!CONFIG.ALLOW_SELF_APPROVAL && actor === Number(instance.employee_pr_id)) {
    throw fail("You cannot act on your own request", 403, "SELF_APPROVAL_NOT_ALLOWED");
  }

  const group = steps.filter((s) => Number(s.step_order) === Number(instance.current_step_order));
  const mine = group.find(
    (s) => Number(s.approver_pr_id) === actor && s.status === STEP_STATUS.PENDING
  );

  if (!mine) {
    throw fail(
      "You are not an assigned approver on the current pending step of this request",
      403,
      "NOT_ASSIGNED_APPROVER"
    );
  }
  return { mine, group };
}

function actionableOrders(steps) {
  return unique(
    steps.filter((s) => s.approver_pr_id !== null && s.approver_pr_id !== undefined).map((s) => Number(s.step_order))
  ).sort((a, b) => a - b);
}

/** Makes the next step with waiting approvers PENDING. Returns null when there is none. */
async function activateNextStep({ instance, steps, transaction }) {
  const current = Number(instance.current_step_order);

  const waitingOrders = unique(
    steps
      .filter((s) => Number(s.step_order) > current && s.status === STEP_STATUS.WAITING)
      .map((s) => Number(s.step_order))
  ).sort((a, b) => a - b);

  if (!waitingOrders.length) return null;

  const nextOrder = waitingOrders[0];

  await db.ApprovalInstanceStep.update(
    { status: STEP_STATUS.PENDING, assigned_at: NOW_IST, updated_at: NOW_IST },
    {
      where: { instance_id: instance.id, step_order: nextOrder, status: STEP_STATUS.WAITING },
      transaction,
    }
  );

  await instance.update({ current_step_order: nextOrder, updated_at: NOW_IST }, { transaction });

  return {
    stepOrder: nextOrder,
    approverPrIds: unique(
      steps
        .filter((s) => Number(s.step_order) === nextOrder && s.status === STEP_STATUS.WAITING)
        .map((s) => Number(s.approver_pr_id))
    ),
  };
}

/** Checks every mandatory step is satisfied, then marks the instance APPROVED. */
async function completeWorkflow({ instance, steps, transaction }) {
  const orders = unique(steps.map((s) => Number(s.step_order))).sort((a, b) => a - b);

  for (const order of orders) {
    const rows = steps.filter((s) => Number(s.step_order) === order);
    const mandatory = rows.some((s) => s.is_mandatory);
    const hasApproved = rows.some((s) => s.status === STEP_STATUS.APPROVED);
    const hasOpen = rows.some((s) => [STEP_STATUS.WAITING, STEP_STATUS.PENDING].includes(s.status));
    const hasRejected = rows.some((s) => s.status === STEP_STATUS.REJECTED);

    if (hasOpen || hasRejected) {
      throw fail(`Workflow cannot complete: step ${order} is still open`, 409, "WORKFLOW_INCOMPLETE");
    }
    if (mandatory && !hasApproved) {
      throw fail(`Workflow cannot complete: mandatory step ${order} was not approved`, 409, "MANDATORY_STEP_MISSING");
    }
  }

  await instance.update(
    {
      status: INSTANCE_STATUS.APPROVED,
      current_step_order: null,
      completed_at: NOW_IST,
      updated_at: NOW_IST,
    },
    { transaction }
  );

  return instance;
}

/**
 * The logged-in approver approves the current step.
 *
 * ANY_ONE: this approval finishes the step, the other approvers are SKIPPED.
 * ALL:     the step finishes when every approver has approved.
 *
 * Returns { outcome: STEP_WAITING_OTHERS | STEP_ADVANCED | FINAL_APPROVED, ... }.
 * Module handlers (onStepApproved / onFinalApproved) run in the same transaction.
 */
async function processApproval({ requestTypeCode, requestId, approverPrId, remarks = null, transaction, handlers }) {
  assertTransaction(transaction, "processApproval");

  const { requestType, instance, steps: lockedSteps } = await loadPendingContext({
    requestTypeCode,
    requestId,
    transaction,
  });

  const { mine } = findAssignedStep(instance, lockedSteps, approverPrId);
  const approvedOrder = Number(mine.step_order);

  await mine.update(
    { status: STEP_STATUS.APPROVED, remarks, acted_at: NOW_IST, updated_at: NOW_IST },
    { transaction }
  );

  if (mine.approval_mode === APPROVAL_MODE.ANY_ONE) {
    await db.ApprovalInstanceStep.update(
      {
        status: STEP_STATUS.SKIPPED,
        remarks: "Another approver of this step approved",
        acted_at: NOW_IST,
        updated_at: NOW_IST,
      },
      {
        where: {
          instance_id: instance.id,
          step_order: approvedOrder,
          status: STEP_STATUS.PENDING,
        },
        transaction,
      }
    );
  }

  let steps = await loadSteps(instance.id, transaction);
  const stepOpen = steps.some(
    (s) => Number(s.step_order) === approvedOrder && s.status === STEP_STATUS.PENDING
  );

  const orders = actionableOrders(steps);
  const base = {
    approvedStepOrder: approvedOrder,
    stepIndex: orders.indexOf(approvedOrder) + 1,
    isFirstStep: orders[0] === approvedOrder,
    isLastStep: orders[orders.length - 1] === approvedOrder,
  };

  const hook = getHandlers(requestType.code, handlers);
  const context = { transaction, requestId: Number(requestId), actorPrId: Number(approverPrId), remarks };

  if (stepOpen) {
    return {
      ...base,
      outcome: "STEP_WAITING_OTHERS",
      finalApproved: false,
      nextApproverPrIds: [],
      instance: instance.toJSON(),
    };
  }

  const next = await activateNextStep({ instance, steps, transaction });

  if (next) {
    if (hook.onStepApproved) {
      await hook.onStepApproved({ ...context, instance, ...base, nextStepOrder: next.stepOrder, nextApproverPrIds: next.approverPrIds });
    }
    return {
      ...base,
      outcome: "STEP_ADVANCED",
      finalApproved: false,
      nextStepOrder: next.stepOrder,
      nextApproverPrIds: next.approverPrIds,
      instance: instance.toJSON(),
    };
  }

  steps = await loadSteps(instance.id, transaction);
  await completeWorkflow({ instance, steps, transaction });

  if (hook.onFinalApproved) {
    await hook.onFinalApproved({ ...context, instance, ...base });
  }

  return {
    ...base,
    outcome: "FINAL_APPROVED",
    finalApproved: true,
    nextApproverPrIds: [],
    instance: instance.toJSON(),
  };
}

/**
 * The logged-in approver rejects the request: the step and the whole instance
 * become REJECTED and nothing further is activated.
 */
async function processRejection({ requestTypeCode, requestId, approverPrId, remarks = null, transaction, handlers }) {
  assertTransaction(transaction, "processRejection");

  const { requestType, instance, steps } = await loadPendingContext({ requestTypeCode, requestId, transaction });
  const { mine } = findAssignedStep(instance, steps, approverPrId);
  const rejectedOrder = Number(mine.step_order);

  await mine.update(
    { status: STEP_STATUS.REJECTED, remarks, acted_at: NOW_IST, updated_at: NOW_IST },
    { transaction }
  );

  await db.ApprovalInstanceStep.update(
    {
      status: STEP_STATUS.SKIPPED,
      remarks: "Request was rejected",
      acted_at: NOW_IST,
      updated_at: NOW_IST,
    },
    {
      where: {
        instance_id: instance.id,
        status: { [Op.in]: [STEP_STATUS.PENDING, STEP_STATUS.WAITING] },
      },
      transaction,
    }
  );

  await instance.update(
    {
      status: INSTANCE_STATUS.REJECTED,
      current_step_order: null,
      completed_at: NOW_IST,
      updated_at: NOW_IST,
    },
    { transaction }
  );

  const all = await loadSteps(instance.id, transaction);
  const orders = actionableOrders(all);

  const result = {
    outcome: "REJECTED",
    rejectedStepOrder: rejectedOrder,
    stepIndex: orders.indexOf(rejectedOrder) + 1,
    isFirstStep: orders[0] === rejectedOrder,
    instance: instance.toJSON(),
  };

  const hook = getHandlers(requestType.code, handlers);
  if (hook.onRejected) {
    await hook.onRejected({
      transaction,
      requestId: Number(requestId),
      actorPrId: Number(approverPrId),
      remarks,
      instance,
      ...result,
    });
  }

  return result;
}

/**
 * Employee (or the module) cancels a request that is still being approved.
 * Does nothing (cancelled:false) when there is no in-progress workflow.
 */
async function cancelWorkflow({ requestTypeCode, requestId, remarks = "Request cancelled", transaction }) {
  assertTransaction(transaction, "cancelWorkflow");

  const requestType = await getRequestType(requestTypeCode, { transaction, requireActive: false });

  const instance = await db.ApprovalInstance.findOne({
    where: { request_type_id: requestType.id, request_id: Number(requestId), is_current: true },
    transaction,
    lock: transaction.LOCK.UPDATE,
  });

  if (!instance) return { cancelled: false, reason: "NO_INSTANCE" };
  if (instance.status !== INSTANCE_STATUS.PENDING) return { cancelled: false, reason: instance.status };

  await db.ApprovalInstanceStep.update(
    { status: STEP_STATUS.SKIPPED, remarks, acted_at: NOW_IST, updated_at: NOW_IST },
    {
      where: {
        instance_id: instance.id,
        status: { [Op.in]: [STEP_STATUS.PENDING, STEP_STATUS.WAITING] },
      },
      transaction,
    }
  );

  await instance.update(
    {
      status: INSTANCE_STATUS.CANCELLED,
      current_step_order: null,
      completed_at: NOW_IST,
      updated_at: NOW_IST,
    },
    { transaction }
  );

  return { cancelled: true, instance: instance.toJSON() };
}

/**
 * After an APPROVED request is reverted (e.g. regularization cancelHrAction):
 * a new attempt is created that keeps every earlier approval and puts the LAST
 * step back to PENDING for the same approvers. The old instance is SUPERSEDED.
 */
async function reopenForFinalStep({ requestTypeCode, requestId, remarks = "Reopened", transaction }) {
  assertTransaction(transaction, "reopenForFinalStep");

  const requestType = await getRequestType(requestTypeCode, { transaction, requireActive: false });

  const instance = await db.ApprovalInstance.findOne({
    where: { request_type_id: requestType.id, request_id: Number(requestId), is_current: true },
    transaction,
    lock: transaction.LOCK.UPDATE,
  });

  if (!instance) throw fail("No approval workflow was found for this request", 404, "INSTANCE_NOT_FOUND");
  if (instance.status !== INSTANCE_STATUS.APPROVED) {
    throw fail(`Only an APPROVED request can be reopened (it is ${instance.status})`, 409, "INSTANCE_NOT_APPROVED");
  }

  const oldSteps = await loadSteps(instance.id, transaction, true);
  const orders = actionableOrders(oldSteps);
  const lastOrder = orders[orders.length - 1];

  const attemptNo = Number(instance.attempt_no) + 1;
  const workflowId = instance.workflow_id;
  const requestTypeId = instance.request_type_id;
  const employeePrId = instance.employee_pr_id;

  await supersedeInstance(instance, { transaction, remarks });

  const fresh = await db.ApprovalInstance.create(
    {
      workflow_id: workflowId,
      request_type_id: requestTypeId,
      request_id: Number(requestId),
      employee_pr_id: employeePrId,
      attempt_no: attemptNo,
      current_step_order: lastOrder,
      status: INSTANCE_STATUS.PENDING,
      is_current: true,
      submitted_at: NOW_IST,
      created_at: NOW_IST,
      updated_at: NOW_IST,
    },
    { transaction }
  );

  const rows = oldSteps.map((s) => {
    const reopened = Number(s.step_order) === lastOrder && s.approver_pr_id !== null;
    return {
      instance_id: fresh.id,
      workflow_step_id: s.workflow_step_id,
      step_order: s.step_order,
      approver_pr_id: s.approver_pr_id,
      approval_mode: s.approval_mode,
      is_mandatory: s.is_mandatory,
      status: reopened ? STEP_STATUS.PENDING : s.status,
      remarks: reopened ? null : s.remarks,
      assigned_at: reopened ? NOW_IST : s.assigned_at,
      acted_at: reopened ? null : s.acted_at,
      created_at: NOW_IST,
      updated_at: NOW_IST,
    };
  });

  await db.ApprovalInstanceStep.bulkCreate(rows, { transaction });

  return {
    instance: fresh,
    attemptNo,
    currentStepOrder: lastOrder,
    pendingApproverPrIds: unique(
      rows.filter((r) => r.status === STEP_STATUS.PENDING).map((r) => Number(r.approver_pr_id))
    ),
  };
}

/* =====================================================================
 * queries
 * ===================================================================== */

const pageOf = (page, limit) => {
  const p = Math.max(parseInt(page, 10) || 1, 1);
  const l = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 200);
  return { page: p, limit: l, offset: (p - 1) * l };
};

/**
 * Pending approvals of the logged-in approver (paginated).
 * A request is listed only while the approver is assigned to its CURRENT pending step.
 */
async function getPendingApprovals({
  approverPrId,
  requestType = null, // id or code
  search = null,
  fromDate = null,
  toDate = null,
  page = 1,
  limit = 10,
  transaction,
} = {}) {
  if (!approverPrId) throw fail("approverPrId is required", 400, "VALIDATION");

  const paging = pageOf(page, limit);
  const instanceWhere = { is_current: true, status: INSTANCE_STATUS.PENDING };

  if (requestType) {
    const rt = await getRequestType(requestType, { transaction, requireActive: false });
    instanceWhere.request_type_id = rt.id;
  }

  if (fromDate || toDate) {
    instanceWhere.submitted_at = {};
    if (fromDate) instanceWhere.submitted_at[Op.gte] = `${fromDate} 00:00:00`;
    if (toDate) instanceWhere.submitted_at[Op.lte] = `${toDate} 23:59:59`;
  }

  const term = search && String(search).trim() ? `%${String(search).trim()}%` : null;

  const { rows, count } = await db.ApprovalInstanceStep.findAndCountAll({
    where: { approver_pr_id: Number(approverPrId), status: STEP_STATUS.PENDING },
    include: [
      {
        model: db.ApprovalInstance,
        as: "instance",
        required: true,
        where: instanceWhere,
        include: [
          { model: db.ApprovalRequestType, as: "requestType", required: true },
          {
            model: db.Personal,
            as: "employee",
            required: Boolean(term),
            attributes: ["pr_id", "pr_first_name", "pr_last_name"],
            ...(term
              ? {
                  where: {
                    [Op.or]: [
                      { pr_first_name: { [Op.iLike]: term } },
                      { pr_last_name: { [Op.iLike]: term } },
                    ],
                  },
                }
              : {}),
          },
        ],
      },
      { model: db.ApprovalWorkflowStep, as: "workflowStep", attributes: ["id", "step_name"] },
    ],
    order: [[{ model: db.ApprovalInstance, as: "instance" }, "submitted_at", "DESC"]],
    limit: paging.limit,
    offset: paging.offset,
    distinct: true,
    transaction,
  });

  const items = rows.map((row) => {
    const inst = row.instance;
    const employee = inst.employee;
    return {
      approval_step_id: Number(row.id),
      instance_id: Number(inst.id),
      request_type_id: Number(inst.request_type_id),
      request_type_code: inst.requestType.code,
      request_id: Number(inst.request_id),
      employee_pr_id: Number(inst.employee_pr_id),
      employee_name: employee
        ? [employee.pr_first_name, employee.pr_last_name].filter(Boolean).join(" ")
        : null,
      step_order: Number(row.step_order),
      step_name: row.workflowStep ? row.workflowStep.step_name : null,
      approval_mode: row.approval_mode,
      assigned_at: row.assigned_at,
      submitted_at: inst.submitted_at,
      attempt_no: Number(inst.attempt_no),
    };
  });

  return {
    items,
    total: count,
    page: paging.page,
    limit: paging.limit,
    totalPages: Math.max(Math.ceil(count / paging.limit), 1),
  };
}

/** Request ids a module needs to join with its own table (e.g. the Leave list). */
async function getPendingRequestIds(requestTypeCode, approverPrId, { transaction } = {}) {
  const [rows] = await db.sequelize.query(
    `SELECT DISTINCT i.request_id
       FROM public.approval_instance_steps s
       JOIN public.approval_instances i ON i.id = s.instance_id
       JOIN public.approval_request_types t ON t.id = i.request_type_id
      WHERE s.approver_pr_id = :approverPrId
        AND s.status = 'PENDING'
        AND i.is_current
        AND i.status = 'PENDING'
        AND t.code = :code`,
    {
      replacements: { approverPrId: Number(approverPrId), code: String(requestTypeCode).toUpperCase() },
      transaction,
    }
  );
  return rows.map((r) => Number(r.request_id));
}

async function getCurrentInstance(requestTypeCode, requestId, { transaction } = {}) {
  const requestType = await getRequestType(requestTypeCode, { transaction, requireActive: false });
  return db.ApprovalInstance.findOne({
    where: { request_type_id: requestType.id, request_id: Number(requestId), is_current: true },
    transaction,
  });
}

const instanceIncludes = () => [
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
];

const stepsOrder = [
  [{ model: db.ApprovalInstanceStep, as: "steps" }, "step_order", "ASC"],
  [{ model: db.ApprovalInstanceStep, as: "steps" }, "id", "ASC"],
];

async function getApprovalDetails(requestTypeCodeOrId, requestId, { transaction } = {}) {
  const requestType = await getRequestType(requestTypeCodeOrId, { transaction, requireActive: false });

  return db.ApprovalInstance.findOne({
    where: { request_type_id: requestType.id, request_id: Number(requestId), is_current: true },
    include: instanceIncludes(),
    order: stepsOrder,
    transaction,
  });
}

/** Every attempt (newest first) with its steps. */
async function getApprovalHistory(requestTypeCodeOrId, requestId, { transaction } = {}) {
  const requestType = await getRequestType(requestTypeCodeOrId, { transaction, requireActive: false });

  return db.ApprovalInstance.findAll({
    where: { request_type_id: requestType.id, request_id: Number(requestId) },
    include: instanceIncludes(),
    order: [["attempt_no", "DESC"], ...stepsOrder],
    transaction,
  });
}

/** Step by step progress of the current instance, grouped by step. */
async function getWorkflowProgress(requestTypeCodeOrId, requestId, { transaction } = {}) {
  const instance = await getApprovalDetails(requestTypeCodeOrId, requestId, { transaction });
  if (!instance) return null;

  const groups = new Map();
  for (const row of instance.steps) {
    const order = Number(row.step_order);
    if (!groups.has(order)) {
      groups.set(order, {
        step_order: order,
        step_name: row.workflowStep ? row.workflowStep.step_name : null,
        approval_mode: row.approval_mode,
        is_mandatory: row.is_mandatory,
        approvers: [],
      });
    }
    groups.get(order).approvers.push({
      pr_id: row.approver_pr_id === null ? null : Number(row.approver_pr_id),
      name: row.approver
        ? [row.approver.pr_first_name, row.approver.pr_last_name].filter(Boolean).join(" ")
        : null,
      status: row.status,
      remarks: row.remarks,
      assigned_at: row.assigned_at,
      acted_at: row.acted_at,
    });
  }

  const steps = [...groups.values()]
    .sort((a, b) => a.step_order - b.step_order)
    .map((g) => {
      const st = g.approvers.map((a) => a.status);
      const status = st.includes(STEP_STATUS.REJECTED)
        ? STEP_STATUS.REJECTED
        : st.includes(STEP_STATUS.PENDING)
        ? STEP_STATUS.PENDING
        : st.includes(STEP_STATUS.WAITING)
        ? STEP_STATUS.WAITING
        : st.includes(STEP_STATUS.APPROVED)
        ? STEP_STATUS.APPROVED
        : STEP_STATUS.SKIPPED;
      return { ...g, status };
    });

  return {
    instance_id: Number(instance.id),
    request_id: Number(instance.request_id),
    request_type_code: instance.requestType.code,
    attempt_no: Number(instance.attempt_no),
    status: instance.status,
    current_step_order: instance.current_step_order,
    workflow: instance.workflow
      ? { id: Number(instance.workflow.id), name: instance.workflow.workflow_name, version: instance.workflow.version }
      : null,
    steps,
  };
}

/** True when the employee is assigned to the current PENDING step of the request. */
async function canActOn(requestTypeCode, requestId, approverPrId, { transaction } = {}) {
  const ids = await getPendingRequestIds(requestTypeCode, approverPrId, { transaction });
  return ids.includes(Number(requestId));
}

module.exports = {
  // constants
  INSTANCE_STATUS,
  STEP_STATUS,
  APPROVAL_MODE,
  APPROVER_TYPE,
  CONFIG,
  ApprovalError,

  // extension points
  registerResolver,
  registerRequestTypeHandler,
  runAfterCommit,

  // workflow definition lookups
  getRequestType,
  getActiveWorkflow,
  getWorkflowSteps,

  // hierarchy + resolvers
  getReportingChain,
  resolveApprovers,
  resolveReportingLevel,
  resolveDesignationApprovers,
  resolveRoleApprovers,
  resolveSpecificEmployee,
  resolveWorkflowApprovers,

  // lifecycle
  createApprovalInstance,
  createApprovalInstanceSteps,
  submitForApproval,
  resubmitForApproval,
  processApproval,
  processRejection,
  activateNextStep,
  completeWorkflow,
  cancelWorkflow,
  supersedeInstance,
  reopenForFinalStep,

  // queries
  getPendingApprovals,
  getPendingRequestIds,
  getCurrentInstance,
  getApprovalDetails,
  getApprovalHistory,
  getWorkflowProgress,
  canActOn,
};