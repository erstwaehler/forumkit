# Persistent network identity for one environment.
#
# Owns the VPC, subnets, route tables, the free S3 gateway endpoint, the
# private DNS zone, and the stable service security groups that other roots
# reference through the SSM interface contract. It never creates a NAT gateway,
# Elastic IP, interface endpoint, load balancer, or public ingress rule; those
# are runtime resources owned by `network-egress` and `application`.

locals {
  name = "forumkit-${var.environment}"

  az_count = length(var.availability_zones)

  # /20 blocks keep room for growth: public 0-2, app 4-6, data 8-10.
  public_cidrs = [for i in range(local.az_count) : cidrsubnet(var.vpc_cidr, 4, i)]
  app_cidrs    = [for i in range(local.az_count) : cidrsubnet(var.vpc_cidr, 4, i + 4)]
  data_cidrs   = [for i in range(local.az_count) : cidrsubnet(var.vpc_cidr, 4, i + 8)]

  ports = {
    web_http      = 3000
    identity_http = 3001
    core_grpc     = 50051
    core_http     = 7070
    postgres      = 5432
  }
}

resource "aws_vpc" "this" {
  cidr_block           = var.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true

  tags = { Name = local.name }
}

# Remove every rule from the default security group so nothing can attach to
# it by accident and inherit permissive defaults.
resource "aws_default_security_group" "this" {
  vpc_id = aws_vpc.this.id
  tags   = { Name = "${local.name}-default-deny" }
}

resource "aws_internet_gateway" "this" {
  vpc_id = aws_vpc.this.id
  tags   = { Name = local.name }
}

resource "aws_subnet" "public" {
  count = local.az_count

  vpc_id                  = aws_vpc.this.id
  availability_zone       = var.availability_zones[count.index]
  cidr_block              = local.public_cidrs[count.index]
  map_public_ip_on_launch = false

  tags = { Name = "${local.name}-public-${var.availability_zones[count.index]}", Tier = "public" }
}

resource "aws_subnet" "app" {
  count = local.az_count

  vpc_id            = aws_vpc.this.id
  availability_zone = var.availability_zones[count.index]
  cidr_block        = local.app_cidrs[count.index]

  tags = { Name = "${local.name}-app-${var.availability_zones[count.index]}", Tier = "app" }
}

resource "aws_subnet" "data" {
  count = local.az_count

  vpc_id            = aws_vpc.this.id
  availability_zone = var.availability_zones[count.index]
  cidr_block        = local.data_cidrs[count.index]

  tags = { Name = "${local.name}-data-${var.availability_zones[count.index]}", Tier = "data" }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.this.id
  tags   = { Name = "${local.name}-public" }
}

resource "aws_route" "public_internet" {
  route_table_id         = aws_route_table.public.id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = aws_internet_gateway.this.id
}

resource "aws_route_table_association" "public" {
  count = local.az_count

  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

# One private route table per AZ so a runtime NAT route can be added per AZ
# without touching persistent state. No default route exists here.
resource "aws_route_table" "app" {
  count = local.az_count

  vpc_id = aws_vpc.this.id
  tags   = { Name = "${local.name}-app-${var.availability_zones[count.index]}" }
}

resource "aws_route_table_association" "app" {
  count = local.az_count

  subnet_id      = aws_subnet.app[count.index].id
  route_table_id = aws_route_table.app[count.index].id
}

# Data subnets have no route outside the VPC at all.
resource "aws_route_table" "data" {
  vpc_id = aws_vpc.this.id
  tags   = { Name = "${local.name}-data" }
}

resource "aws_route_table_association" "data" {
  count = local.az_count

  subnet_id      = aws_subnet.data[count.index].id
  route_table_id = aws_route_table.data.id
}

data "aws_region" "current" {}

# Gateway endpoints have no hourly or data-processing charge. ECR image layers
# are served from S3, so this also removes layer pulls from any NAT path.
resource "aws_vpc_endpoint" "s3" {
  vpc_id            = aws_vpc.this.id
  service_name      = "com.amazonaws.${data.aws_region.current.region}.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = concat([aws_route_table.public.id], aws_route_table.app[*].id)

  tags = { Name = "${local.name}-s3-gateway" }
}

resource "aws_route53_zone" "private" {
  name    = var.private_zone_name
  comment = "ForumKit ${var.environment} private service names"

  vpc {
    vpc_id = aws_vpc.this.id
  }
}
