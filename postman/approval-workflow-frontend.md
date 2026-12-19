# Leave and Regularization Workflow: Frontend Integration

This guide covers the approval-enabled Leave and Attendance Regularization APIs in this application. The matching Postman collection is [approval-workflows.postman_collection.json](./approval-workflows.postman_collection.json).

## 1. Base URL and authentication

Set the API base URL for the environment, for example:

```text
http://localhost:5500
```

Send the access token returned by the existing login flow with every protected request:

```http
Authorization: Bearer <JWT>
Content-Type: application/json
```

The backend derives the employee's `pr_id` from the authenticated JWT. Do not send an employee/approver ID as an authorization claim in request bodies or query parameters. For approval actions, the backend verifies the caller is assigned to the current pending step.

Use the employee's token for submissions and employee-owned screens; use the signed-in approver's token for pending queues and actions. Workflow configuration is restricted to users with the `HR-ADMIN` role. The Regularization HR action route also requires `HR-ADMIN`.

## 2. Request types and workflow states

The configured request type codes are:

| Code | Module |
|---|---|
| `LEAVE` | Leave |
| `REGULARIZATION` | Attendance Regularization |

Approval instances use these statuses:

| Status | Meaning |
|---|---|
| `PENDING` | At least one approval step remains |
| `APPROVED` | All mandatory steps completed |
| `REJECTED` | An assigned approver rejected |
| `CANCELLED` | The submitter cancelled a pending request |
| `SUPERSEDED` | A later submission/resubmission replaced this attempt |

Each instance has steps ordered by `step_order`. Step statuses include `WAITING`, `PENDING`, `APPROVED`, `REJECTED`, and `SKIPPED`.

- `ANY_ONE`: one assigned approver's approval completes that step; other pending assignees are skipped.
- `ALL`: every assigned approver must approve the step.
- Rejecting any assigned approver on the current step rejects the request.
- Optional unresolved steps may be skipped. Mandatory unresolved steps prevent submission.

For Regularization, use the approval instance's current step and approvers to show who should act. The business record's `ar_status` is retained for compatibility and is not guaranteed to identify the precise workflow step.

## 3. Common approval APIs

All paths below are relative to the API base URL and require authentication.

### Pending approvals assigned to the current user

```http
GET /api/approvals/pending?page=1&limit=20
```

Optional query parameters:

| Parameter | Meaning |
|---|---|
| `request_type` | Filter by `LEAVE` or `REGULARIZATION` |
| `search` | Search submitter first/last name |
| `from_date`, `to_date` | Filter by submission date |
| `page`, `limit` | Pagination; maximum limit is 100 on the HTTP API |

Response:

```json
{
  "success": true,
  "data": {
    "items": [
      {
        "approval_step_id": 88,
        "instance_id": 34,
        "request_type_id": 1,
        "request_type_code": "LEAVE",
        "request_id": 123,
        "employee_pr_id": 42,
        "employee_name": "Alex Employee",
        "step_order": 1,
        "step_name": "Reporting manager",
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

The `request` object varies by request type. Use `request_type_code` and `request_id` to route to the relevant detail view.

### Details, history, and instance

```http
GET /api/approvals/{requestType}/{requestId}
GET /api/approvals/{requestType}/{requestId}/history
GET /api/approvals/instances/{instanceId}
```

Allowed `requestType`: `LEAVE` or `REGULARIZATION`.

Details response shape:

```json
{
  "success": true,
  "data": {
    "request": {},
    "approval": {
      "id": 34,
      "status": "PENDING",
      "current_step_order": 1,
      "steps": [
        {
          "step_order": 1,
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

History returns an array of approval instances, newest attempt first. Instance details return `{ "request": ..., "instance": ... }`. Backend access is limited to the request owner, an assigned approver, or an HR administrator.

### Submitter's requests and status filter

```http
GET /api/approvals/submitted?page=1&limit=20
GET /api/approvals/submitted?status=PENDING&request_type=LEAVE
GET /api/approvals/status/REJECTED
```

Allowed status filters: `PENDING`, `APPROVED`, `REJECTED`, `CANCELLED`, `SUPERSEDED`. Employees receive their own requests; HR administrators can view all. The response is `{ "success": true, "data": [...], "pagination": { "total": 1, "page": 1, "limit": 20, "totalPages": 1 } }`; each result includes its business `request`.

### Approve or reject a request

```http
POST /api/approvals/{requestType}/{requestId}/approve
POST /api/approvals/{requestType}/{requestId}/reject
```

Body:

```json
{ "remarks": "Reviewed and verified" }
```

`reason` is also accepted as an alternative to `remarks`. The backend returns the engine result, including `outcome`, `finalApproved`, and any next approver IDs.

Possible approval outcomes include:

| Outcome | UI behavior |
|---|---|
| `STEP_WAITING_OTHERS` | Keep request pending; the `ALL` group has more approvers to act |
| `STEP_ADVANCED` | Keep request pending and refresh the approver queue/current step |
| `FINAL_APPROVED` | Show approved; for Leave the quota update is complete, for Regularization attendance is updated |
| `REJECTED` | Show rejected and refresh request/history |

Only the currently assigned approver can act. Repeating an action or acting on a completed/cancelled request returns an error.

## 4. Leave integration

### Useful employee endpoints

```http
GET  /api/leave/my-leave-types
GET  /api/leave/my-balance
GET  /api/leave/my-requests
POST /api/leave/apply
POST /api/leave/request/{requestId}/cancel
PUT  /api/leave/request/{requestId}/edit
```

The `my-leave-types` and `my-balance` endpoints use the existing Leave controller response helper. Their current response fields may be wrapped with the payload in `message` rather than `data`; check both properties when integrating.

### Submit a Leave request

```http
POST /api/leave/apply
```

Example:

```json
{
  "leave_type_id": 3,
  "from_date": "2027-01-11",
  "to_date": "2027-01-12",
  "reason": "Personal leave",
  "is_half_day": false
}
```

For half-day leave, provide the same `from_date` and `to_date`, set `is_half_day` to `true`, and include `from_time` and `to_time` (`HH:mm`). `half_day` may be `FIRST_HALF` or `SECOND_HALF`.

The signed-in employee is the applicant; do not send `pr_id` or `emp_id`. The backend checks leave type applicability, dates, overlap, and available quota. It reserves the requested days as pending; used quota is updated only after final approval. Rejection releases the pending reservation.

The current Leave apply controller uses a legacy response helper with the payload under `message` and a text value under `data`. The created request ID is normally available as `message.request.lr_leave_request_id`. For robust handling, accept the request ID from `message.request.lr_leave_request_id`, `data.request.lr_leave_request_id`, or the direct `lr_leave_request_id` field.

### Approver queue and actions

```http
GET  /api/approvals/pending?request_type=LEAVE
POST /api/leave/request/{requestId}/approve
POST /api/leave/request/{requestId}/reject
```

Leave action body accepts either:

```json
{ "remark": "Approved" }
```

or:

```json
{ "remarks": "Approved" }
```

The legacy `/api/leave/approvals/pending` route is also engine-backed but retains an older response envelope. Prefer the common pending endpoint for new UI code.

### Cancellation and edits

Employees can cancel pending or approved requests before the leave start date:

```http
POST /api/leave/request/{requestId}/cancel
Content-Type: application/json

{ "reason": "Plans changed" }
```

Pending cancellation releases pending quota and cancels the approval instance. Approved cancellation adjusts used quota according to existing Leave rules.

Editing a request resubmits it through the approval engine. The previous attempt remains in history as superseded; refresh the detail/history after a successful edit.

## 5. Regularization integration

### Useful endpoints

```http
GET  /api/attendance-regularization/masters
POST /api/attendance-regularization/raise
GET  /api/attendance-regularization/me?page=1&limit=20
GET  /api/attendance-regularization/{requestId}
POST /api/attendance-regularization/{requestId}/cancel
GET  /api/approvals/pending?request_type=REGULARIZATION
POST /api/attendance-regularization/manager/{requestId}/action
GET  /api/attendance-regularization/hr/pending
POST /api/attendance-regularization/hr/{requestId}/action
POST /api/attendance-regularization/hr/{requestId}/cancel
```

### Submit a Regularization request

```http
POST /api/attendance-regularization/raise
```

Example:

```json
{
  "attendanceDate": "2026-12-18",
  "reason": "Forgot to punch in",
  "items": [
    {
      "typeCode": "PUNCH_IN",
      "punchTime": "09:00",
      "remarks": "Correct missing punch"
    }
  ]
}
```

Supported `typeCode` values: `PUNCH_IN`, `PUNCH_OUT`, `ON_DUTY`. `punchTime` is required for `PUNCH_IN` and `PUNCH_OUT`. The applicant ID is taken from the token. A second active request for the same employee/date is rejected.

Success response:

```json
{
  "success": true,
  "message": "Regularization request raised",
  "data": {
    "ar_id": 55,
    "ar_pr_id": 42,
    "ar_attendance_date": "2026-12-18",
    "ar_status": "PENDING_MANAGER",
    "approval_instance_id": 34,
    "items": []
  }
}
```

Save `data.ar_id` as the business request ID; `data.approval_instance_id` is the approval instance ID.

### Approve/reject steps

For an assigned manager/non-admin approver:

```http
POST /api/attendance-regularization/manager/{requestId}/action
```

For an assigned HR administrator:

```http
POST /api/attendance-regularization/hr/{requestId}/action
```

Both use:

```json
{
  "action": "APPROVED",
  "remarks": "Verified"
}
```

Set `action` to `REJECTED` to reject. The manager and HR route names are retained for existing clients, but the approval engine decides whether the current user is assigned to the current step. The HR endpoint additionally requires the `HR-ADMIN` role.

On intermediate approval, refresh the approval detail and pending queue. Attendance is not changed until the final mandatory step completes. On rejection, the original attendance remains unchanged.

### Cancel/revert

An employee can cancel a pending request:

```http
POST /api/attendance-regularization/{requestId}/cancel
```

An HR administrator can revert an already approved regularization:

```http
POST /api/attendance-regularization/hr/{requestId}/cancel
Content-Type: application/json

{ "remarks": "Reverting incorrect regularization" }
```

The latter changes attendance back and reopens the final approval step; it is not the same operation as cancelling a pending request.

## 6. Workflow configuration (admin screens only)

Configuration endpoints require an authenticated `HR-ADMIN`:

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/approval-workflows` | List workflows; optional `request_type_id` and `is_active` filters |
| GET | `/api/approval-workflows/approver-types` | List active approver types |
| GET | `/api/approval-workflows/{id}` | Get workflow and steps |
| POST | `/api/approval-workflows` | Create an inactive workflow; optional initial `steps` |
| PUT | `/api/approval-workflows/{id}` | Update name/description |
| POST | `/api/approval-workflows/{id}/activate` | Activate a version |
| POST | `/api/approval-workflows/{id}/deactivate` | Deactivate a version |
| POST | `/api/approval-workflows/{id}/steps` | Add a step |
| PUT | `/api/approval-workflows/{id}/steps/{stepId}` | Update a step |
| DELETE | `/api/approval-workflows/{id}/steps/{stepId}` | Delete a step |

Step fields include `step_name`, `step_order`, `approver_type_id`, `approval_mode` (`ANY_ONE` or `ALL`), and `is_mandatory`. Approver-specific fields:

| Approver type code | Required field |
|---|---|
| `REPORTING_LEVEL` | `hierarchy_level` (positive integer) |
| `DESIGNATION_IN_CHAIN` | `designation_id` |
| `ROLE` | `role_id` |
| `SPECIFIC_EMPLOYEE` | `specific_employee_pr_id` |

Example step:

```json
{
  "step_name": "Reporting manager",
  "step_order": 1,
  "approver_type_id": 2,
  "hierarchy_level": 1,
  "approval_mode": "ANY_ONE",
  "is_mandatory": true
}
```

Get valid IDs from `/approver-types` and the existing workflow records. Workflow creation starts inactive. Activation requires at least one valid step. If a workflow version has already been used, changes create a new version so existing instances retain their original workflow snapshot. Do not use production activation/deactivation as a frontend smoke test.

## 7. Frontend behavior checklist

1. Use the JWT token for the current signed-in user and never substitute an employee ID from form state.
2. Show an Approve/Reject action only when the request appears in the current user's pending approvals.
3. Use `request_type_code` and `request_id` from the queue item; load request/approval details before showing a decision screen.
4. On successful approval, refresh the pending queue and approval detail. A step may be advanced without the entire request being final.
5. On rejection, cancellation, or final approval, refresh the business request and approval history.
6. Display approver-level `remarks`, `acted_at`, names, and step status from the instance/history data.
7. Handle HTTP errors by status code: `401` expired/missing auth, `403` not authorized/not assigned, `404` not found, `409` duplicate/conflicting state, and `422` workflow could not be resolved/configured.
8. Do not assume every API returns the same envelope. Common approval endpoints use `{ success, data, ... }`; older Leave endpoints have legacy response shapes noted above.

## 8. Test resource

The accompanying [Postman collection](./approval-workflows.postman_collection.json) includes request examples for these endpoints. Set its `baseUrl`, employee/approver/admin JWT variables, `leaveTypeId`, and test dates before sending requests. Use a test database for approval, cancellation, and attendance-revert tests.
