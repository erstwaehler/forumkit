# IAM requirements (FK-003A creates these; none exist yet)

`instance-role-policy.json` is a **template**: `${...}` values come from A's module. Attach AmazonSSMManagedInstanceCore
separately for SSM Session Manager (no inbound SSH). Requirements the module must satisfy:

- Loki/Tempo buckets: versioning on, SSE-KMS (bucket key), block public access, TLS-only bucket policy, **no S3 lifecycle
  expiry** (retention is done by the Loki/Tempo compactors and the locked retention controller; `AbortIncompleteMultipartUpload`
  is allowed). Distinct buckets (or prefixes with distinct policies) per environment; dev and prod live in different accounts.
- Archive bucket (`forumkit-o11y/<env>/...`): versioning on, SSE-KMS, write-once from the host (`If-None-Match`), host role cannot
  delete objects or versions. Only the retention controller role (assumed by the cloud controller under the shared lock) has
  `s3:DeleteObjectVersion` on the archive prefix. Restore uses a separate read-only role.
- The EBS data volume is encrypted with the environment KMS key; snapshots are copied only inside the environment account.
- Secrets Manager: four secrets (ingest bearer token, Grafana admin password, ingest TLS cert and key). The instance role can
  read exactly those ARNs. The cloud controller, not the host, owns rotation.
- Dev and prod roles never share a trust policy, bucket, key or secret.
