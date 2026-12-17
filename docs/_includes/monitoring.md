## Monitoring

On Kubernetes, Prometheus scrapes the gateway, each Go service and both Editing pods every 15 s. It keeps up to 30 days of samples on a 2 GiB volume, subject to a `1536MB` retention limit.

### Client-side timing and Editing histograms

The [browser](#editing-client) times [user actions](design.html#observability) on one clock and posts batches outside the session WebSocket. [Editing](#editing-service) initializes each `editing_client_seconds` series at zero so Prometheus can observe the first increase. Bucket boundaries match the latency targets exactly.

### SLIs, SLOs, error budgets and PromQL rules

The service level indicator (SLI) is the fraction of good events. The service level objective (SLO) sets its 30-day minimum. The error budget is `1 − SLO`.

| Scenario | Good event | SLO | Budget |
|---|---|---|---|
| QA-01 | `render` ≤ 50 ms | 95% | 5% |
| QA-01 | `ack` ≤ 500 ms | 95% | 5% |
| QA-02 | `remoteRender` ≤ 300 ms | 95% | 5% |
| QA-02 | `remoteRender` ≤ 1 s | 99% | 1% |
| QA-03 | `interactive` ≤ 1.5 s | 95% | 5% |
| QA-04 | Editing pod ready again within 60 s (estimated) | 99% | 1% |

[Prometheus rules](https://github.com/Bending-Forks/gotion/blob/main/deploy/kubernetes/monitoring/slos.yml) record each target and five-minute event and error rates every 15 s under one `slo` label per objective. Slow renders, for example, are all `render` observations minus the cumulative `le="0.05"` bucket. The ratio of mean error rate to mean event rate gives the error fraction. Events [near the window edges](conclusions.html#shortcuts-in-the-code) carry less weight.

For QA-04 we use scrape success (`up`) as a proxy for readiness because each Editing pod's name resolves only while ready. Prometheus counts each drop from 1 to 0 one minute later and flags five consecutive failures as bad. Sampling can miss short outages or count 60–75 s outages as good. The 99% objective gives alerts a nonzero budget. The [crash test](#chaos-test-of-editing) still requires recovery within 60 s every time.

### Grafana dashboard and burn-rate alerts

Grafana shows SLIs, targets and remaining budgets, compares browser and server ack latencies and tracks recovery, outboxes and sign-in failures. Every minute it checks the burn rate (error fraction divided by budget). Both windows must exceed the threshold to trigger an alert.

| Alert | Burn rate | Windows |
|---|---|---|
| Fast | > 14.4× | 1 h and 5 min |
| Slow | > 6× | 6 h and 30 min |

External notifications require an administrator to configure a contact point. The [CI installation test](devops.html#continuous-delivery) checks targets, HTTPS ingestion, rules with `promtool`, dashboard data and client SLIs. Injecting 100 one-second renders must trigger both alerts.

### Scenarios without an SLO

[Automated tests](#invariants) check durability, convergence, authorization and throttling (QA-04 to QA-07). The [benchmark](devops.html#runtime-scenario-results) measures revocation separately. [CI](devops.html#continuous-delivery) times installation (QA-08), and [lint and review](devops.html#quality-assurance) check block extensibility (QA-09).
