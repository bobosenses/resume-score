# Dual-Agent Scoring

This directory owns the Career Profile scoring contract described in
`docs/双agent打分.md`.

- `domain/` contains deterministic matching, gate, rank, and score rules.
- `application/` orchestrates Profile loading, Agent 1, and scoring.
- `infrastructure/` contains the Agent 1 model adapter.

The RabbitMQ worker and HTTP server remain outside this directory. They call
the application entrypoints and carry the complete scoring result, including
`sortKey`, to downstream consumers.

The files under `web/` with the old `career_profile_*` names are temporary
compatibility entrypoints for existing scripts and tests. New production code
must import from this directory directly.

The long-term Java boundary is the deterministic domain contract. The model
adapter can remain here while Java takes ownership of gates, score breakdown,
`sortKey`, persistence, and ordering. Both implementations should consume the
same JSON contract before the Node adapter is retired.
