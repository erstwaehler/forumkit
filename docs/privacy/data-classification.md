# Data classification

Status: initial design guidance. This is not a legal determination or complete records schedule.

| Class | Examples | Allowed handling in this foundation |
| --- | --- | --- |
| Public | Open-source code, public event configuration approved for publication, documentation | Public repository after review; no credentials or personal data. |
| Internal | Non-sensitive operational settings, service names, synthetic event IDs | Private service configuration; may appear in low-cardinality metrics. |
| Confidential | Names, email addresses, school membership, account identifiers, access and admission tokens | Not present in fixtures or telemetry. Keep in owning service only; restrict access, encrypt in transit/at rest, define retention and access audit before product workflows. |
| Highly restricted | Discussion preferences, identity-to-pseudonym mapping, accommodation/safety notes if ever approved, private keys and session secrets | Not collected by current foundation. Never log or send to Solver; separate mapping and key custody; require explicit data protection review and purpose/retention approval before introduction. |

Discussion preferences can reveal sensitive views even when the event is non-partisan. Treat raw preferences and re-identification mappings as highly restricted. Do not infer or store political affiliation. Pseudonymization reduces exposure but does not make personal data anonymous when a mapping or reasonable re-identification path exists.

## Handling rules

- CI, local fixtures, screenshots, telemetry and examples use synthetic data only.
- Credentials belong in a local ignored `.env` or approved secret store. Example values are development-only placeholders.
- Do not add personal-data fields to shared Protobuf messages without a documented purpose, access model and retention requirement.
- Data export, deletion, retention, backup restore and incident response are unresolved product requirements.
- Service owners must document whether data is persisted, which database/schema stores it and which role can read/write it.
