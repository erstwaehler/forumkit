# Shared modules

Implemented by FK-003A. Each module pins OpenTofu `>= 1.10.0, < 1.12.0` and
the AWS provider `>= 6.75.0, < 7.0.0`; roots pin the exact provider version
through the committed lockfile. Modules never read state from other roots and
never output secret values.

| Module | Lifecycle | Offline tests |
| --- | --- | --- |
| `network` | persistent | via `app-persistent` root |
| `network-egress` | runtime | `tests/policy.tftest.hcl` |
| `ecs-capacity` | runtime | `tests/policy.tftest.hcl` |
| `application` | runtime | `tests/policy.tftest.hcl` |
| `database` | persistent | `tests/policy.tftest.hcl` |
| `jobs` | persistent | `tests/policy.tftest.hcl` |
| `job-workers` | runtime | `tests/policy.tftest.hcl` |
| `artifacts` | persistent | via `app-persistent` root |
| `o11y-storage` | persistent | via `o11y-persistent` root |
| `o11y-runtime` | runtime | via `o11y-runtime` root |
| `interface-parameters` | any | `tests/policy.tftest.hcl` |
| `account-bootstrap` | bootstrap | `tests/policy.tftest.hcl` |

See the [OpenTofu README](../README.md) and [interfaces](../docs/interfaces.md).
