# ForumKit contributor instructions

- Keep `proto/` as the only authored Protocol Buffers source. Regenerate Rust at
  build time and TypeScript with `just generate`; never edit generated files.
- Keep identity records in the identity database. Core and solver inputs use
  opaque participant references. Never put participant data in fixtures, logs,
  traces, metrics, or screenshots.
- Keep the Solver independent of names, email addresses, credentials, and the
  Identity database. Keep Mailer database-free and local delivery restricted to
  Mailpit until a separately reviewed transport is approved.
- Mark undecided architecture in `docs/` as proposed. Read the relevant service
  boundary and privacy docs before changing access between services.
- The web development status route must return not found unless
  `APP_ENV=development`. Do not turn it into a public health endpoint.
- Run TypeScript services and tooling with Bun. Model asynchronous effects and
  resource lifecycles with Effect; do not add a Node.js runtime or direct
  `@types/node` dependency. Upstream compatibility types may remain transitive.
- Run `just check` for repository checks and `just smoke` only against an
  explicitly configured local or authorized test target. Do not run load tests
  against public or production systems.
