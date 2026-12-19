# Task definitions.
#
# Each service has an init container (same image, non-essential) that writes
# referenced PEM material to a task-scoped volume, because Core and the Web
# gRPC client read certificate *paths* in production. The init container runs
# as root only to chown the files to the service user (10001) with mode 0400;
# it has no port mappings and exits before the service starts. Whether this
# works with each image is an integration check (docs/deployment.md).

locals {
  # name in secret_arns -> file written under tls_dir
  tls_files = {
    web = {
      grpc_ca_cert    = "core-ca.pem"
      web_client_cert = "client.pem"
      web_client_key  = "client-key.pem"
    }
    core = {
      grpc_ca_cert     = "client-ca.pem"
      core_server_cert = "server.pem"
      core_server_key  = "server-key.pem"
    }
    identity = {}
  }

  needs_rds_ca = { web = false, identity = true, core = true }

  init_script = {
    for s in ["web", "identity", "core"] : s => join("; ", concat(
      ["set -eu", "umask 077", "mkdir -p ${local.tls_dir}"],
      [for n, f in local.tls_files[s] : "printf '%s' \"$FILE_${upper(n)}\" > ${local.tls_dir}/${f}"],
      local.needs_rds_ca[s] ? ["printf '%s' \"$FILE_RDS_CA\" > ${local.tls_dir}/rds-ca.pem"] : [],
      ["chown -R 10001:10001 ${local.tls_dir}", "chmod 0500 ${local.tls_dir}", "chmod 0400 ${local.tls_dir}/* 2>/dev/null || true"],
    ))
  }

  init_secrets = {
    for s in ["web", "identity", "core"] : s => concat(
      [for n, f in local.tls_files[s] : { name = "FILE_${upper(n)}", valueFrom = lookup(var.secret_arns, n, null) }],
      local.needs_rds_ca[s] && var.database_ca_bundle_parameter_arn != null ? [
        { name = "FILE_RDS_CA", valueFrom = var.database_ca_bundle_parameter_arn },
      ] : [],
    )
  }

  log_config = {
    for s in ["web", "identity", "core", "traefik"] : s => {
      logDriver = "awslogs"
      options = {
        awslogs-group         = var.log_group_names[s]
        awslogs-region        = data.aws_region.current.region
        awslogs-stream-prefix = s
      }
    }
  }

  # bridge mode uses dynamic host ports; awsvpc maps the container port.
  host_port = local.live ? {} : { hostPort = 0 }

  common_env = concat([
    { name = "APP_ENV", value = "production" },
  ], local.collector_env)

  web_labels = local.slim ? merge(
    {
      "traefik.enable"                                     = "true"
      "traefik.http.routers.web.rule"                      = "Host(`${coalesce(var.public_hostname, "invalid.invalid")}`)"
      "traefik.http.routers.web.entrypoints"               = "websecure"
      "traefik.http.routers.web.tls.certresolver"          = "acme"
      "traefik.http.services.web.loadbalancer.server.port" = tostring(var.ports.web_http)
    },
  ) : {}

  identity_labels = local.slim && var.identity_public_callback ? {
    "traefik.enable"                                          = "true"
    "traefik.http.routers.identity.rule"                      = "Host(`${coalesce(var.public_hostname, "invalid.invalid")}`) && PathPrefix(`/api/auth`)"
    "traefik.http.routers.identity.entrypoints"               = "websecure"
    "traefik.http.routers.identity.tls.certresolver"          = "acme"
    "traefik.http.services.identity.loadbalancer.server.port" = tostring(var.ports.identity_http)
  } : {}

  containers = {
    web = {
      port_name = "web-http"
      port      = var.ports.web_http
      env = concat(local.common_env, [
        { name = "HOST", value = "0.0.0.0" },
        { name = "PORT", value = tostring(var.ports.web_http) },
        { name = "CORE_GRPC_URL", value = "core.${var.service_connect_namespace_name}:${var.ports.core_grpc}" },
        { name = "CORE_GRPC_CA_CERT", value = "${local.tls_dir}/core-ca.pem" },
        { name = "CORE_GRPC_CLIENT_CERT", value = "${local.tls_dir}/client.pem" },
        { name = "CORE_GRPC_CLIENT_KEY", value = "${local.tls_dir}/client-key.pem" },
      ])
      secrets     = []
      labels      = local.web_labels
      healthcheck = ["CMD", "bun", "-e", "fetch('http://127.0.0.1:${var.ports.web_http}/').then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))"]
    }
    identity = {
      port_name = "identity-http"
      port      = var.ports.identity_http
      env = concat(local.common_env, [
        { name = "IDENTITY_HTTP_PORT", value = tostring(var.ports.identity_http) },
        { name = "BETTER_AUTH_URL", value = local.public_url },
        { name = "TRUSTED_ORIGIN", value = local.public_url },
        { name = "DATABASE_TLS_CA_FILE", value = "${local.tls_dir}/rds-ca.pem" },
      ])
      secrets = [
        { name = "IDENTITY_DATABASE_URL", valueFrom = "${coalesce(var.secret_arns.identity_database_url, "unset")}:url::" },
        { name = "BETTER_AUTH_SECRET", valueFrom = coalesce(var.secret_arns.better_auth_secret, "unset") },
      ]
      labels      = local.identity_labels
      healthcheck = ["CMD", "bun", "-e", "fetch('http://127.0.0.1:${var.ports.identity_http}/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
    }
    core = {
      port_name = "core-grpc"
      port      = var.ports.core_grpc
      env = concat(local.common_env, [
        { name = "CORE_GRPC_BIND", value = "0.0.0.0:${var.ports.core_grpc}" },
        { name = "CORE_HTTP_BIND", value = "0.0.0.0:${var.ports.core_http}" },
        { name = "CORE_GRPC_SERVER_CERT", value = "${local.tls_dir}/server.pem" },
        { name = "CORE_GRPC_SERVER_KEY", value = "${local.tls_dir}/server-key.pem" },
        { name = "CORE_GRPC_CLIENT_CA_CERT", value = "${local.tls_dir}/client-ca.pem" },
      ])
      secrets = [
        { name = "CORE_DATABASE_URL", valueFrom = "${coalesce(var.secret_arns.core_database_url, "unset")}:url::" },
      ]
      labels      = {}
      healthcheck = ["CMD", "forumkit-core", "healthcheck"]
    }
  }
}

resource "aws_ecs_task_definition" "service" {
  for_each = local.services

  family                   = "${local.name}-${each.key}"
  network_mode             = local.network_mode
  requires_compatibilities = ["EC2"]
  execution_role_arn       = aws_iam_role.execution[each.key].arn
  task_role_arn            = aws_iam_role.task[each.key].arn
  cpu                      = tostring(var.service_sizes[each.key].cpu)
  memory                   = tostring(var.service_sizes[each.key].memory)

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "ARM64"
  }

  volume {
    name = "tls"
    docker_volume_configuration {
      scope  = "task"
      driver = "local"
    }
  }

  container_definitions = jsonencode([
    {
      name              = "materialize-tls"
      image             = local.image[each.key]
      essential         = false
      user              = "0"
      entryPoint        = ["/bin/sh", "-c"]
      command           = [local.init_script[each.key]]
      secrets           = local.init_secrets[each.key]
      mountPoints       = [{ sourceVolume = "tls", containerPath = local.tls_dir, readOnly = false }]
      logConfiguration  = local.log_config[each.key]
      memoryReservation = 32
    },
    {
      name              = each.key
      image             = local.image[each.key]
      essential         = true
      user              = "10001:10001"
      memoryReservation = var.service_sizes[each.key].memory
      portMappings = concat(
        [merge({
          name          = local.containers[each.key].port_name
          containerPort = local.containers[each.key].port
          protocol      = "tcp"
          appProtocol   = each.key == "core" ? "grpc" : "http"
        }, local.host_port)],
        # Core metrics/health listener: private, reachable only from the
        # Collector security group (rule owned by o11y-runtime).
        each.key == "core" ? [merge({
          name          = "core-http"
          containerPort = var.ports.core_http
          protocol      = "tcp"
        }, local.host_port)] : [],
      )
      environment      = local.containers[each.key].env
      secrets          = local.containers[each.key].secrets
      dockerLabels     = local.containers[each.key].labels
      mountPoints      = [{ sourceVolume = "tls", containerPath = local.tls_dir, readOnly = true }]
      dependsOn        = [{ containerName = "materialize-tls", condition = "SUCCESS" }]
      logConfiguration = local.log_config[each.key]
      healthCheck = {
        command     = local.containers[each.key].healthcheck
        interval    = 15
        timeout     = 5
        retries     = 4
        startPeriod = 30
      }
      linuxParameters = {
        initProcessEnabled = true
        capabilities       = { drop = ["ALL"] }
      }
      privileged             = false
      readonlyRootFilesystem = false
    },
  ])

  depends_on = [terraform_data.guards]
}

resource "aws_ecs_task_definition" "traefik" {
  count = contains(local.role_services, "traefik") ? 1 : 0

  family                   = "${local.name}-traefik"
  network_mode             = "host"
  requires_compatibilities = ["EC2"]
  execution_role_arn       = aws_iam_role.execution["traefik"].arn
  task_role_arn            = aws_iam_role.task["traefik"].arn
  cpu                      = tostring(var.service_sizes["traefik"].cpu)
  memory                   = tostring(var.service_sizes["traefik"].memory)

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "ARM64"
  }

  # ACME account and certificates persist on the host root volume only. A
  # replaced host re-issues certificates (rate limits apply; see docs).
  volume {
    name      = "acme"
    host_path = "/var/lib/forumkit/traefik"
  }

  container_definitions = jsonencode([{
    name      = "traefik"
    image     = local.image["traefik"]
    essential = true
    command = [
      "--entryPoints.web.address=:80",
      "--entryPoints.web.http.redirections.entryPoint.to=websecure",
      "--entryPoints.web.http.redirections.entryPoint.scheme=https",
      "--entryPoints.websecure.address=:443",
      "--providers.ecs.clusters=${var.cluster_name}",
      "--providers.ecs.autoDiscoverClusters=false",
      "--providers.ecs.exposedByDefault=false",
      "--providers.ecs.region=${data.aws_region.current.region}",
      "--certificatesResolvers.acme.acme.tlsChallenge=true",
      "--certificatesResolvers.acme.acme.storage=/letsencrypt/acme.json",
      "--api.dashboard=false",
      "--ping=false",
      "--accessLog=false",
      "--log.level=WARN",
    ]
    portMappings = [
      { containerPort = 80, hostPort = 80, protocol = "tcp" },
      { containerPort = 443, hostPort = 443, protocol = "tcp" },
    ]
    mountPoints      = [{ sourceVolume = "acme", containerPath = "/letsencrypt", readOnly = false }]
    logConfiguration = local.log_config["traefik"]
    linuxParameters = {
      capabilities = { drop = ["ALL"], add = ["NET_BIND_SERVICE"] }
    }
  }])

  depends_on = [terraform_data.guards]
}
