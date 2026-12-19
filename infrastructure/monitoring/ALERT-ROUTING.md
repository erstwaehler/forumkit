# Alert routing

**No real notification is sent by default.** `config/alertmanager/alertmanager.yml` routes every alert (including `severity=page`) to a receiver named
`blackhole` that has no integrations; a unit test (`scripts/o11y/test/config.test.ts`) fails if a default receiver gains any. Alerts are visible in
Prometheus, Alertmanager and Grafana for operators on the private path.

Severity model (rule labels): `page` = needs action now, `ticket` = fix within working hours, `info` = awareness. Rules live in
`config/prometheus/rules/` and are unit-tested with `promtool` (`just o11y validate`).

To enable delivery later (separate review required):
1. Decide recipients and channel with the incident owner; names/e-mail addresses of people must not enter this repository.
2. Add a receiver to the Alertmanager config using `*_file` secret references, mounted from the host secret directory (never inline, never archived).
3. Change the `routes` entry for `severity="page"`/`ticket` to that receiver, keep `info` on `blackhole`.
4. Test with a synthetic alert against a development Alertmanager, then request approval for production. Production alerting is **not** claimed ready until
   the rules and a restore drill have passed against real infrastructure.

Native AWS minimal alarms (EC2 status checks, EBS burst/space, host CPU) are recommended in addition: this stack has no node exporter, so it cannot see the
host that runs it, and if the host is down the stack cannot alert about itself.
