const express = require("express");
const router = express.Router();

const leaveProcessController = require("../controllers/leaveProcessController");
const auth = require("../middlewares/authMiddleware");

const leaveWorkflowController = require("../controllers/leaveWorkflowController");

// ============================================================
// EMPLOYEE SELF-SERVICE APIs
// ============================================================

router.get("/my-summary", auth, leaveProcessController.getMyLeaveSummary);

router.get("/all-summary", auth, leaveProcessController.getAllEmployeesLeaveSummary);

// Leave types applicable to logged-in employee
router.get("/my-leave-types", auth, leaveProcessController.getMyLeaveTypes);

// Leave balance / quota of logged-in employee
router.get("/my-balance", auth, leaveProcessController.getMyLeaveBalance);

// Leave dashboard of logged-in employee
router.get("/dashboard", auth, leaveProcessController.getLeaveDashboard);

// Apply for leave
router.post("/apply", auth, leaveProcessController.applyLeave);

// Logged-in employee's leave requests
router.get("/my-requests", auth, leaveProcessController.getMyLeaveRequests);

router.get(
  "/my-reporting-details",
  auth,
  leaveProcessController.getMyReportingDetails,
);

// Edit restarts the approval chain
router.put("/request/:id/edit", auth, leaveProcessController.editLeave);

// Cancel (allowed only while the request is in the chain)
router.post("/request/:id/cancel", auth, leaveProcessController.cancelLeave);

// One request (access limited to requester, chain participants, HR Admin)
router.get("/request/:id", auth, leaveProcessController.getLeaveRequestById);

// Full approval chain for one request
router.get("/request/:id/chain", auth, leaveProcessController.getLeaveChain);

// ============================================================
// MANAGER / APPROVER APIs
// ============================================================

// Employee, manager: requests involved in, or open for, the logged-in user
router.get(
  "/manager/requests",
  auth,
  leaveProcessController.getManagerLeaveRequests,
);

// Employee, manager, HR manager: same filter, without the admin bypass
router.get(
  "/manager/requests/byreportingid",
  auth,
  leaveProcessController.getLeaveRequestsByReportingToId,
);

router.get(
  "/reporting-leave-status-counts/:id",
  auth,
  leaveProcessController.getReportingLeaveStatusCounts,
);

// Requests open for the logged-in approver right now
router.get(
  "/approvals/pending",
  auth,
  leaveProcessController.getPendingApprovals,
);

// Approve / reject a step (body may include { override: true } for HR Admin)
router.post("/request/:id/approve", auth, leaveProcessController.approveLeave);
router.post("/request/:id/reject", auth, leaveProcessController.rejectLeave);

// ============================================================
// HR / ADMIN APIs
// ============================================================

router.get("/all-requests", auth, leaveProcessController.getAllLeaveRequests);

router.get(
  "/employee/:prId/balance",
  auth,
  leaveProcessController.getEmployeeLeaveBalance,
);

router.get(
  "/employee/:prId/requests",
  auth,
  leaveProcessController.getEmployeeLeaveRequests,
);

// ============================================================
// LEAVE WORKFLOW CONFIGURATION (HR Admin)
// ============================================================

router.get("/workflow/templates", auth, leaveWorkflowController.listWorkflowTemplates);
router.get("/workflow/templates/:id", auth, leaveWorkflowController.getWorkflowTemplate);
router.post("/workflow/templates", auth, leaveWorkflowController.createWorkflowTemplate);
router.put("/workflow/templates/:id", auth, leaveWorkflowController.updateWorkflowTemplate);
router.patch("/workflow/templates/:id/status", auth, leaveWorkflowController.setWorkflowTemplateStatus);
router.get("/workflow/employees", auth, leaveWorkflowController.searchWorkflowEmployees);
router.get("/workflow/approver-candidates", auth, leaveWorkflowController.searchApproverCandidates);
// Approval route preview: HR for anyone, employee for themselves
router.get("/workflow/resolve", auth, leaveWorkflowController.resolveWorkflowForEmployee);

module.exports = router;