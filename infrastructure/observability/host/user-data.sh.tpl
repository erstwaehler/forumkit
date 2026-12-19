#!/usr/bin/env bash
# EC2 launch asset for the observability host. FK-003A renders the __PLACEHOLDERS__ from its module inputs
# and passes this as user data. It contains NO secrets: secrets are fetched at boot from Secrets Manager by
# the instance role into a tmpfs that is never archived. Review before use; not executed in FK-003C.
set -euo pipefail
exec > >(tee -a /var/log/forumkit-o11y-bootstrap.log) 2>&1

REGION=eu-central-1
SSM_PREFIX="__SSM_PREFIX__"            # /forumkit/<env>/interfaces/o11y
DATA_DEVICE="__DATA_DEVICE__"          # persistent encrypted EBS data volume, e.g. /dev/nvme1n1
RELEASE_URI="__RELEASE_ARTIFACT_URI__" # s3://.../forumkit-o11y-<git-sha>.tar.gz (immutable, checksum below)
RELEASE_SHA256="__RELEASE_SHA256__"
OBS=/opt/forumkit-o11y/infrastructure/observability

dnf install -y docker jq awscli tar gzip
systemctl enable --now docker
mkdir -p /usr/local/lib/docker/cli-plugins   # compose v2 plugin is installed from the pinned release artifact

# Persistent data volume: format ONLY when it has no filesystem (never reformat existing state).
if ! blkid "$DATA_DEVICE" >/dev/null 2>&1; then mkfs.xfs -L forumkit-o11y "$DATA_DEVICE"; fi
mkdir -p /var/lib/forumkit-o11y
grep -q 'LABEL=forumkit-o11y' /etc/fstab || echo 'LABEL=forumkit-o11y /var/lib/forumkit-o11y xfs defaults,nofail 0 2' >> /etc/fstab
mount -a
for d in prometheus loki tempo collector grafana alertmanager; do install -d -o 10001 -g 10001 -m 0750 "/var/lib/forumkit-o11y/data/$d"; done
install -d -o 10001 -g 10001 -m 0750 /var/lib/forumkit-o11y/{objects,targets,state}

# Immutable release artifact (checksum verified before use).
aws s3 cp --region "$REGION" "$RELEASE_URI" /tmp/release.tar.gz
echo "$RELEASE_SHA256  /tmp/release.tar.gz" | sha256sum -c -
mkdir -p /opt/forumkit-o11y && tar -xzf /tmp/release.tar.gz -C /opt/forumkit-o11y
# Every file in the release is checked again against the manifest inside it, then the compiled lifecycle
# executables are installed. They are self-contained (`bun build --compile`): no Bun or Node.js is installed here.
( cd /opt/forumkit-o11y && sha256sum -c --quiet SHA256SUMS )
install -m 0755 /opt/forumkit-o11y/bin/o11y /usr/local/bin/forumkit-o11y
install -m 0755 /opt/forumkit-o11y/bin/o11y-controller /usr/local/bin/forumkit-o11y-controller

# Non-secret settings come from the SSM interface contract; secrets only from Secrets Manager into tmpfs.
param() { aws ssm get-parameter --region "$REGION" --name "$SSM_PREFIX/$1" --query Parameter.Value --output text; }
install -d -m 0750 /etc/forumkit-o11y
# Host identity recorded in every backup manifest so FK-003A can check "same instance, same volume". The volume ID is
# read from the NVMe serial of the data device (EBS exposes `vol0123...` there), so no extra IAM permission is needed.
imds() {
  local token
  token=$(curl -s -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' http://169.254.169.254/latest/api/token)
  curl -s -H "X-aws-ec2-metadata-token: $token" "http://169.254.169.254/latest/meta-data/$1"
}
DATA_SERIAL=$(lsblk -ndo SERIAL "$DATA_DEVICE" | tr -d '[:space:]')
case "$DATA_SERIAL" in vol*) VOLUME_ID="vol-${DATA_SERIAL#vol}" ;; *) echo "cannot derive the EBS volume id from '$DATA_DEVICE'" >&2; exit 1 ;; esac
cat > /etc/forumkit-o11y/host.env <<ENV
O11Y_ENV=$(param environment)
O11Y_DATA_DIR=/var/lib/forumkit-o11y
O11Y_SECRETS_DIR=/run/forumkit-o11y/secrets
O11Y_UID=10001
O11Y_GID=10001
O11Y_COLLECTOR_BIND=$(imds local-ipv4)
O11Y_RELEASE_ROOT=/opt/forumkit-o11y
O11Y_INSTANCE_ID=$(imds instance-id)
O11Y_VOLUME_IDS=$VOLUME_ID
LOKI_S3_BUCKET=$(param loki_bucket)
LOKI_S3_KMS_KEY_ARN=$(param loki_kms_key_arn)
TEMPO_S3_BUCKET=$(param tempo_bucket)
TEMPO_S3_KMS_KEY_ARN=$(param tempo_kms_key_arn)
O11Y_CONTROL_BUCKET=$(param control_bucket)
ENV
install -d -m 0700 /run/forumkit-o11y/secrets/tls /run/forumkit-o11y/secrets/ingest
secret() { aws secretsmanager get-secret-value --region "$REGION" --secret-id "$(param "$1")" --query SecretString --output text; }
# Secrets are written to a temporary name and renamed into place: readers never see a partial file, and the
# Collector (directory mount) picks the rename up without a restart. Rotation must use the same pattern.
write_secret() { local target=$1; umask 077; cat > "${target}.new"; mv -f "${target}.new" "$target"; }
umask 077
secret ingest_token_secret_arn    | write_secret /run/forumkit-o11y/secrets/ingest/token
secret grafana_admin_secret_arn   | write_secret /run/forumkit-o11y/secrets/grafana-admin-password
secret ingest_tls_cert_secret_arn | write_secret /run/forumkit-o11y/secrets/tls/server.crt
secret ingest_tls_key_secret_arn  | write_secret /run/forumkit-o11y/secrets/tls/server.key
chown -R 10001:10001 /run/forumkit-o11y/secrets
chmod -R go-rwx /run/forumkit-o11y/secrets

install -m 0644 "$OBS/host/forumkit-o11y.service" /etc/systemd/system/forumkit-o11y.service
systemctl daemon-reload
systemctl enable --now forumkit-o11y.service   # start-guard refuses while the desired mode is dead
