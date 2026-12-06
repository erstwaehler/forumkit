# Proposed shared modules

No OpenTofu modules are implemented yet. FK-003 proposes `network`, `ecs-capacity`, `application`, `database`, `jobs`, `artifacts`, `o11y-runtime`, and `o11y-storage` modules. Keep resource lifecycle boundaries in separate roots and state files even when roots call the same module.

Each implementation must pin the OpenTofu/provider versions, use explicit account and region guards, avoid secrets in outputs/state, and include policy checks for public ingress and destructive changes. Add modules only with a reviewed plan, state/recovery design, mode behavior, cost ownership, and teardown validation.

See the [FK-003 state layout and milestone ownership](../../../docs/architecture/fk-003.md).
