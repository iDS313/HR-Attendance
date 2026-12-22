# Frontend Guide: Leave and Attendance Regularization Approval Workflows

This guide explains how to integrate the configurable approval workflow into the existing Leave and Attendance Regularization frontend. Keep the existing employee request forms; update the approver inbox, decision actions, request details, and HR workflow configuration screens.

## 1. Base URL and authentication

Configure the API base URL per environment, for example:

```text
http://localhost:5000
```

Send the signed-in user’s access token with protected requests:

```http
Authorization: Bearer <JWT>
Content-Type: application/json
```

The API identifies employees and approvers from the JWT. Do not send a `pr_id` or `emp_id` in a request body to identify the signed-in user.

Workflow configuration is restricted to users with the `HR-ADMIN` role. The Regularization HR action and HR revert endpoints also require this role.

## 2. Important ID distinction

There are two different IDs:

- **Business request ID:** the Leave request ID or Regularization `ar_id`. Use this in request detail and approve/reject paths.
- **Approval instance ID:** the workflow instance ID created for a submission. Use this only with approval-instance endpoints.

Do not use the approval instance ID in place of the business request ID.

## 3. How to update the existing UI

Do not rebuild the Leave or Regularization submission screens. Continue using the existing request creation, employee request list, and cancellation flows.

Update the approver experience to use the current workflow:

1. Load pending work assigned to the signed-in user.
2. Use the queue item’s `request_type_code` and `request_id` to open the correct Leave or Regularization detail view.
3. Display workflow steps, assigned approvers, current step, and action history.
4. Allow approve/reject only for requests in the signed-in user’s pending queue.
5. Refresh the pending queue and request details after every decision.
6. Treat `FINAL_APPROVED` as the completion state. Regularization attendance is updated only when the final mandatory workflow step is approved.

The workflow engine supports multiple sequential steps and two approval modes:

- `ANY_ONE`: one assigned approver’s approval completes that step; other pending assignees are skipped.
- `ALL`: all assigned approvers must approve the step.

A rejection by an assigned approver rejects the request.

## 4. Common approval APIs

These endpoints work for both Leave and Regularization.

### 4.1 Pending queue

```http
GET /api/approvals/pending?page=1&limit=20
```

Optional query parameters:

| Parameter | Meaning |
|---|---|
| `request_type` | Filter by `LEAVE` or `REGULARIZATION` |
| `search` | Search submitter name |
| `from_date` | Filter by submission date, inclusive |
| `to_date` | Filter by submission date, inclusive |
| `page` | Page number |
| `limit` | Page size; maximum 100 |

Example:

```http
GET /api/approvals/pending?request_type=REGULARIZATION&page=1&limit=20
```

Response shape:

```json
{
  "success": true,
  "data": {
    "items": [
      {
        "approval_step_id": 88,
        "instance_id": 34,
        "request_type_id": 2,
        "request_type_code": "REGULARIZATION",
        "request_id": 55,
        "employee_pr_id": 42,
        "employee_name": "Alex Employee",
        "step_order": 2,
        "step_name": "HR review",
        "approval_mode": "ANY_ONE",
        "assigned_at": "2026-12-19T07:00:00.000Z",
        "submitted_at": "2026-12-19T07:00:00.000Z",
        "attempt_no": 1,
        "request": {}
      }
    ],
    "total": 1,
    "page": 1,
    "limit": 20,
    "totalPages": 1
  }
}
```

The `request` field contains the business request and differs by request type. Use `request_type_code` and `request_id` to load or render the relevant detail screen.

### 4.2 Request details and history

```http
GET /api/approvals/LEAVE/{requestId}
GET /api/approvals/REGULARIZATION/{requestId}

GET /api/approvals/LEAVE/{requestId}/history
GET /api/approvals/REGULARIZATION/{requestId}/history

GET /api/approvals/instances/{instanceId}
```

Detail response shape:

```json
{
  "success": true,
  "data": {
    "request": {},
    "approval": {
      "id": 34,
      "status": "PENDING",
      "current_step_order": 2,
      "steps": [
        {
          "step_order": 2,
          "approver_pr_id": 25,
          "status": "PENDING",
          "remarks": null,
          "approver": {},
          "workflowStep": {}
        }
      ]
    }
  }
}
```

History returns approval instances, newest attempt first. Instance details return `{ "request": ..., "instance": ... }`.

The backend limits access to the request owner, an assigned approver, or an HR administrator.

### 4.3 Approve or reject

Use the business request ID in these paths:

```http
POST /api/approvals/LEAVE/{requestId}/approve
POST /api/approvals/LEAVE/{requestId}/reject

POST /api/approvals/REGULARIZATION/{requestId}/approve
POST /api/approvals/REGULARIZATION/{requestId}/reject
```

Request body:

```json
{
  "remarks": "Reviewed and verified"
}
```

The API also accepts `reason` instead of `remarks`.

Approval response:

```json
{
  "success": true,
  "message": "Approval recorded",
  "data": {
    "outcome": "STEP_ADVANCED",
    "finalApproved": false,
    "approvedStepOrder": 1,
    "stepIndex": 1,
    "isFirstStep": true,
    "isLastStep": false,
    "nextStepOrder": 2,
    "nextApproverPrIds": [25],
    "instance": {}
  }
}
```

Possible outcomes:

| `data.outcome` | Frontend behavior |
|---|---|
| `STEP_WAITING_OTHERS` | Keep the request pending. Other approvers in the current `ALL` step still need to act. |
| `STEP_ADVANCED` | Show that this step completed and refresh the queue for the next step. |
| `FINAL_APPROVED` | Show approved. For Regularization, attendance is updated after this final step. |

Rejection response:

```json
{
  "success": true,
  "message": "Request rejected",
  "data": {
    "outcome": "REJECTED",
    "rejectedStepOrder": 1,
    "stepIndex": 1,
    "isFirstStep": true,
    "instance": {}
  }
}
```

After an action, refresh the queue, request detail, and approval history. Do not assume one approval completes the workflow.

### 4.4 Submitted requests and status filter

```http
GET /api/approvals/submitted?page=1&limit=20
GET /api/approvals/submitted?status=PENDING&request_type=LEAVE&page=1&limit=20
GET /api/approvals/status/REJECTED
```

Allowed approval instance statuses include `PENDING`, `APPROVED`, `REJECTED`, `CANCELLED`, and `SUPERSEDED`. Employees see their own requests; HR administrators can view all.

## 5. Existing Leave APIs

Keep the existing Leave form and employee request screens. The current Leave APIs include:

```http
GET  /api/leave/my-leave-types
GET  /api/leave/my-balance
GET  /api/leave/my-requests
GET  /api/leave/request/{requestId}
POST /api/leave/apply
POST /api/leave/request/{requestId}/cancel
PUT  /api/leave/request/{requestId}/edit
```

The existing module-specific approver APIs can remain:

```http
GET  /api/leave/approvals/pending
POST /api/leave/request/{requestId}/approve
POST /api/leave/request/{requestId}/reject
```

For a unified inbox and consistent approval behavior, prefer the common `/api/approvals/pending` and `/api/approvals/{requestType}/{requestId}/approve|reject` endpoints.

### 5.1 Apply for Leave

Continue sending the existing Leave request payload. Example:

```http
POST /api/leave/apply
Content-Type: application/json
```

```json
{
  "leave_type_id": 3,
  "from_date": "2027-01-11",
  "to_date": "2027-01-12",
  "reason": "Personal leave",
  "is_half_day": false
}
```

For a half-day request, use the same start and end date, set `is_half_day` to `true`, and include the required half-day fields:

```json
{
  "leave_type_id": 3,
  "from_date": "2027-01-11",
  "to_date": "2027-01-11",
  "reason": "Personal appointment",
  "is_half_day": true,
  "half_day": "FIRST_HALF",
  "from_time": "09:00",
  "to_time": "13:00"
}
```

`half_day` is `FIRST_HALF` or `SECOND_HALF`. The exact response envelope for legacy Leave endpoints may differ from the common approval API; continue using the existing Leave client’s response handling for submission.

### 5.2 Leave approval screen

Use the common queue filtered to Leave:

```http
GET /api/approvals/pending?request_type=LEAVE
```

When an approver opens a request, load the details and approval steps:

```http
GET /api/approvals/LEAVE/{requestId}
GET /api/approvals/LEAVE/{requestId}/history
```

Use the common approve/reject APIs in section 4.3, or retain the module-specific Leave action APIs if the existing frontend already uses them. In either case, display the workflow result and refresh the queue after an action.

## 6. Existing Regularization APIs

Keep the existing Regularization form and employee request screens. These are the current business APIs:

```http
GET  /api/attendance-regularization/masters
POST /api/attendance-regularization/raise
GET  /api/attendance-regularization/me?page=1&limit=10
GET  /api/attendance-regularization/{requestId}
POST /api/attendance-regularization/{requestId}/cancel
```

The existing module-specific approver APIs are workflow-backed:

```http
GET  /api/attendance-regularization/manager/pending
POST /api/attendance-regularization/manager/{requestId}/action

GET  /api/attendance-regularization/hr/pending
POST /api/attendance-regularization/hr/{requestId}/action

POST /api/attendance-regularization/hr/{requestId}/cancel
```

For a unified inbox, use `/api/approvals/pending?request_type=REGULARIZATION` and the common approve/reject endpoints in section 4.3. You may retain the existing module-specific endpoints to avoid changing current frontend URLs.

### 6.1 Raise a Regularization request

```http
POST /api/attendance-regularization/raise
Content-Type: application/json
```

Example:

```json
{
  "attendanceDate": "2026-12-18",
  "reason": "Forgot to punch in and out",
  "items": [
    {
      "typeCode": "PUNCH_IN",
      "punchTime": "2026-12-18 09:00:00",
      "remarks": "Correct punch-in"
    },
    {
      "typeCode": "PUNCH_OUT",
      "punchTime": "2026-12-18 18:00:00",
      "remarks": "Correct punch-out"
    }
  ]
}
```

Allowed `typeCode` values: `PUNCH_IN`, `PUNCH_OUT`, `ON_DUTY`. `punchTime` is required for `PUNCH_IN` and `PUNCH_OUT`; send the full value in `YYYY-MM-DD HH:mm:ss` format. It is optional for `ON_DUTY`.

Do not send `prId` or `emp_id`. The backend derives the employee from the token.

Success response (HTTP 201):

```json
{
  "success": true,
  "message": "Regularization request raised",
  "data": {
    "ar_id": 55,
    "ar_pr_id": 42,
    "ar_attendance_date": "2026-12-18",
    "ar_status": "PENDING_MANAGER",
    "ar_manager_id": 25,
    "approval_instance_id": 34,
    "items": [
      {
        "typeCode": "PUNCH_IN",
        "punchTime": "2026-12-18 09:00:00",
        "remarks": "Correct punch-in"
      }
    ]
  }
}
```

Save `data.ar_id` as the business request ID. `approval_instance_id` is the workflow instance ID.

### 6.2 Regularization approver actions

The module-specific action endpoints accept:

```json
{
  "action": "APPROVED",
  "remarks": "Punch times verified"
}
```

Use `"REJECTED"` to reject.

Example:

```http
POST /api/attendance-regularization/manager/55/action
```

```http
POST /api/attendance-regularization/hr/55/action
```

The response envelope is:

```json
{
  "success": true,
  "message": "Manager approved",
  "data": {
    "ar_id": 55,
    "status": "PENDING_HR",
    "approval": {
      "outcome": "STEP_ADVANCED",
      "finalApproved": false,
      "nextStepOrder": 2,
      "nextApproverPrIds": [25],
      "instance": {}
    }
  }
}
```

The `message` can vary according to the module-specific route. Use `data.approval.outcome` and `data.status` to update the UI.

Attendance changes only after the final mandatory approval step. If an approval step advances to another approver, keep the request pending.

### 6.3 Cancel or revert a Regularization

An employee can cancel a pending request:

```http
POST /api/attendance-regularization/{requestId}/cancel
```

An HR administrator can revert an approved request:

```http
POST /api/attendance-regularization/hr/{requestId}/cancel
Content-Type: application/json
```

```json
{
  "remarks": "Reverting incorrect regularization"
}
```

The HR action reverts attendance and reopens the request at the HR step. It is not the same as an employee cancelling a pending request.

## 7. Workflow configuration screens (HR administrators)

All configuration APIs use `/api/approval-workflows` and require an authenticated `HR-ADMIN`.

### 7.1 Workflow list screen

Build a configuration list with:

- Workflow name
- Request type (Leave or Regularization)
- Version
- Active/inactive status
- Number of steps
- View/edit and activate/deactivate actions

APIs:

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/api/approval-workflows` | List workflows |
| `GET` | `/api/approval-workflows?request_type_id={id}` | Filter by request type |
| `GET` | `/api/approval-workflows?is_active=true` | Filter by active state |
| `GET` | `/api/approval-workflows/approver-types` | Get active approver types |

The workflow list includes request type and step information. Use the configured request type IDs returned by the backend/database; do not assume IDs across environments.

### 7.2 Create workflow screen

Provide fields for:

- Request type
- Workflow name
- Description
- Ordered approval steps

Each step should have:

- Step name
- Step order
- Approver type
- Approval mode: `ANY_ONE` or `ALL`
- Mandatory: true or false
- The field required by the selected approver type

Approver type-specific fields:

| Approver type code | Required field |
|---|---|
| `REPORTING_LEVEL` | `hierarchy_level` |
| `DESIGNATION_IN_CHAIN` | `designation_id` |
| `ROLE` | `role_id` |
| `SPECIFIC_EMPLOYEE` | `specific_employee_pr_id` |

Fetch approver type choices from:

```http
GET /api/approval-workflows/approver-types
```

Create a workflow:

```http
POST /api/approval-workflows
Content-Type: application/json
```

Example:

```json
{
  "request_type_id": 2,
  "workflow_name": "Regularization approvals",
  "description": "Review attendance corrections",
  "steps": [
    {
      "step_name": "Reporting manager",
      "step_order": 1,
      "approver_type_id": 2,
      "hierarchy_level": 1,
      "approval_mode": "ANY_ONE",
      "is_mandatory": true
    },
    {
      "step_name": "HR review",
      "step_order": 2,
      "approver_type_id": 3,
      "role_id": 4,
      "approval_mode": "ALL",
      "is_mandatory": true
    }
  ]
}
```

`approver_type_id` must be the ID returned by the approver-types endpoint. The exact IDs in this example are illustrative.

### 7.3 View, edit, and manage steps

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/api/approval-workflows/{id}` | View workflow and ordered steps |
| `PUT` | `/api/approval-workflows/{id}` | Update workflow name/description |
| `POST` | `/api/approval-workflows/{id}/steps` | Add a step |
| `PUT` | `/api/approval-workflows/{id}/steps/{stepId}` | Update a step |
| `DELETE` | `/api/approval-workflows/{id}/steps/{stepId}` | Delete a step |

Step create/update payload:

```json
{
  "step_name": "Department manager",
  "step_order": 1,
  "approver_type_id": 2,
  "hierarchy_level": 1,
  "approval_mode": "ANY_ONE",
  "is_mandatory": true
}
```

Show validation errors next to the relevant field. Step orders must be positive and unique within a workflow. `step_name` is required. `is_mandatory` must be a boolean.

### 7.4 Preview and activation

Show a workflow preview in step order before activation. Require confirmation before activating or deactivating a workflow.

```http
POST /api/approval-workflows/{id}/activate
POST /api/approval-workflows/{id}/deactivate
```

A workflow is created inactive. Activation requires valid steps, and only one workflow version per request type may be active. Show backend validation errors, for example, when a workflow has no steps or its request type is inactive.

If a workflow already has approval instances, editing it creates a new workflow version. Use the workflow ID and version returned by the API after saving; do not assume the edited workflow retained the same ID. Existing approval instances continue using their original workflow snapshot.

## 8. Suggested screens

### Employee request detail

Display:

- Business request information
- Current overall status
- Ordered approval timeline
- Step names and approval modes
- Approver names and statuses
- Remarks and action timestamps
- Cancel button only when the existing business API permits cancellation

For Regularization, clearly distinguish “submitted/pending approval” from “approved and attendance updated.”

### Approver inbox

Display:

- Request type filter: Leave, Regularization, or All
- Search and date filters
- Employee, request date, and request summary
- Current step and approval mode
- Pagination
- Approve/Reject controls only for assigned pending requests

After an action, refresh the queue and detail view. A `STEP_WAITING_OTHERS` response means the item may remain pending for the other members of an `ALL` step.

### Approver decision view

Show the complete request before the decision:

- Leave dates/type/reason or Regularization date/items/reason
- Previous approval actions
- Current step and assigned approvers
- Remarks input
- Approve and Reject buttons

Require confirmation before submission. Disable both buttons while the API request is in progress to prevent duplicate decisions.

### Workflow configuration detail

Show:

- Request type and workflow version
- Active/inactive state
- Ordered steps
- Approver type and configured target
- Approval mode and mandatory flag
- Edit/add/delete controls
- Preview and activate/deactivate controls

## 9. Errors and refresh behavior

Common approval and configuration errors use this shape:

```json
{
  "success": false,
  "message": "Request is not pending"
}
```

Handle responses by status:

| HTTP status | Suggested behavior |
|---|---|
| `400` | Show validation message from `message`. |
| `401` | Ask the user to sign in again. |
| `403` | Explain that the user is not authorized, is not assigned, or lacks the required HR role. |
| `404` | Show that the request/workflow was not found. |
| `409` | Show that the request is no longer actionable or that a conflicting workflow configuration exists. |
| `500` | Show a generic error and allow retry; do not show internal error details. |

Refresh relevant queues and details after submission, approval, rejection, cancellation, edit/resubmission, or HR revert. Do not assume every API has the same response envelope: the common approval APIs use `{ success, data, ... }`, while some existing Leave APIs retain legacy response shapes.