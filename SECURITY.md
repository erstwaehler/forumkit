# Security policy

ForumKit is an early foundation and is not approved for production participant
data. It has no production security certification and makes no GDPR compliance
claim.

## Reporting a vulnerability

Use GitHub's private security advisory flow for this repository if it is
available. Otherwise, contact the repository maintainers through GitHub. Do not
include student records, credentials, session cookies, invitation codes, or
ticket secrets in a report.

Please include the affected version or commit, the component, a concise impact
description, and steps to reproduce with synthetic data. Avoid public issue
reports for suspected vulnerabilities until maintainers have had a chance to
review them.

## Security boundaries

The initial design separates identity and core databases, gives the Solver only
pseudonymized inputs, and keeps Mailer free of application database access. The
development email adapter accepts only the Mailpit service on the private
Compose network. Core and Solver require mutual TLS certificate, key and
client-CA settings when started with `APP_ENV=production`. Mailer fails closed
in production because only the local Mailpit transport exists. Identity's
production TLS ingress and service-level authorization remain open work. See
the [threat model](docs/privacy/threat-model.md) for remaining risks.
