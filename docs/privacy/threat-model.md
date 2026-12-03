# Initial threat model

Status: initial engineering analysis, not a formal security assessment or certification. ForumKit may process student data, including minors. Formal privacy and security approval is required before real participant data or production use.

## Assets and trust boundaries

Assets include identity records and sessions, event membership, schools, participant-to-pseudonym mappings, discussion preferences, room assignments, admission credentials, email delivery jobs, backups, service identities, signing/encryption keys, CI artifacts and operational logs. Trust boundaries exist between browser and BFF, BFF and each backend service, service and database, event/school administrators, CI and deploy accounts, and application workloads and cloud control plane.

```mermaid
flowchart LR
  User[Student / staff browser] -->|HTTPS, untrusted input| BFF[Web BFF]
  BFF -->|service identity + authorization| Core[Core]
  BFF --> Identity[Identity]
  Core -->|pseudonymized job| Solver[Solver]
  Core -->|minimal email job| Mailer[Mailer]
  Core --> CoreDB[(Core DB)]
  Identity --> IdentityDB[(Identity DB)]
  CI[GitHub Actions] -->|OIDC, proposed| Cloud[AWS account]
```

## Threats and initial controls

| Threat | Initial design control | Remaining work |
| --- | --- | --- |
| Authentication/session theft | Better Auth, secure production URL requirement, password auth disabled, no public registration | Configure approved OIDC providers, secure cookies, session rotation/revocation, CSRF/origin tests and incident response. |
| Cross-school access | Event-scoped authorization belongs in Core; database roles are service scoped | Define event/school membership model, policy tests and administrative support process. |
| Privileged organization accounts | Separate identity service and future Keycloak integration boundary | Require MFA, least privilege, audited elevation, break-glass controls and account recovery policy. |
| Service-to-service authorization | Private Compose network; production Core mTLS config fails startup without cert/key/client CA | Issue/rotate identities and authorize service/method scopes; complete equivalent controls for every production service. |
| Database access | Distinct app and migration roles; no DB for Solver or Mailer | Verify actual grants, secret rotation, TLS, backups and restoration; define production schema ownership. |
| Participant data leakage | Pseudonymous Solver contract; telemetry avoids payloads; synthetic fixtures | Minimize and classify data fields, test exports, access logs, retention/deletion and re-identification controls. |
| Ticket forgery and replay | No ticket issuance implemented | Define unguessable short-lived token, event/door scope, one-time redemption, replay store and offline admission policy. |
| Email abuse | Mailer runs only with the development-only Mailpit adapter; its unauthenticated RPC is reachable by workloads on the shared local Compose network | Authorize caller identities and methods before non-local use; restrict SMTP reachability, add allowlisted templates, idempotency, quotas, abuse monitoring, unsubscribe/legal review where relevant and SES controls. |
| Infrastructure misconfiguration | Compose private network/loopback bindings; no cloud resources | IaC policy checks, account boundaries, SG review, secret manager, configuration audit and drift handling. |
| Supply-chain risk | Exact direct dependency pins and lockfiles; CI quality gates planned | Add continuous advisories, dependency update review, provenance/attestations and pinned GitHub Actions by commit SHA. |
| Unauthorized production deployment | No deployment workflow or cloud credentials in this milestone | Protected environments, OIDC trust conditions, approvals, artifact digest checks, audit logs and rollback ownership. |
| Cost exhaustion / denial of service | Message-size limits, RPC deadlines and concurrency bounds | Add rate limits, budgets, alarms, queue caps, autoscaling ceilings and load/abuse runbooks. |

## Privacy invariants

- No names, email addresses, credentials, session cookies, invitation codes, QR secrets or discussion preferences in traces, logs, metric labels, fixtures or CI artifacts.
- Solver sees only pseudonymized IDs and the minimum constraints needed for an allocation run.
- Identity and Core have separate database roles and data stores; Mailer receives a narrowly scoped job and no general database access.
- Development and CI use synthetic data only.
- Do not collect political affiliations, facial images or biometric data.
- Do not claim GDPR compliance or production security certification from this engineering foundation.

Review this model before each new data flow, identity provider, admission feature, analytics integration, or production profile. Record owner, abuse case, prevention, detection, response and deletion behavior.
