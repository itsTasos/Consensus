# Consensus benchmark

Local run against two independent Git clones and the Codex and Claude Code MCP adapters. The fixture has 62 context records, with two relevant to the invoice task. Token counts use cl100k_base over the complete capsule JSON and an all-project shared Markdown document. The 12 latency samples measure publish request to recipient notification for Consensus and a local write to an OS file notification for Markdown.

| Measure | Consensus | Shared Markdown |
|---|---:|---:|
| Context tokens | 224 | 1593 |
| Relevant records / returned records | 2 / 2 | 2 / 62 |
| Delivery p50 | 14.5 ms | 1.7 ms |
| Delivery p95 | 19.8 ms | 2.3 ms |
| Fixture integration hazards undetected | 0 / 2 | 2 / 2 |

The hazards are an overlapping file claim and a downstream plan referencing an older contract revision. The Markdown baseline uses a shared local file watcher and raw document retrieval without automated conflict rules. These measurements cover transport and fixture detection on one host. They do not measure distributed file replication, live model behavior or downstream merge outcomes.
