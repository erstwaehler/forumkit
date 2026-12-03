# Security test plan

This directory is reserved for synthetic automated security tests as the product gains routes and authorization policy. No real participant data or credentials belong here.

Near-term tests should prove service and database isolation, denied cross-event/school access, session/CSRF/origin behavior, Solver payload minimization, admission-token replay handling, Mailer idempotency/quotas, and production configuration fail-closed behavior. This foundation currently verifies disabled public email/password registration and synthetic Core gRPC connectivity; it is not a penetration test or security certification.
