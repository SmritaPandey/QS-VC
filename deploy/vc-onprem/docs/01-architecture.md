# Architecture

**ASSUMED – pending client approval**. Pilot design and configuration choices require client acceptance.

Run Caddy, the licence gateway, SFU, signaling, auth, meeting and recording services under systemd. Use local or managed PostgreSQL and Redis. The customer owns DNS, PKI, routing, firewall and TURN relay capacity.

~~~mermaid
flowchart LR
  E[Managed endpoints] --> O[Private MPLS and candidate overlay]
  O --> C[Caddy]
  O --> T[TURN and SFU]
  C --> A[Web and APIs]
  A --> D[Postgres and Redis]
  A --> T
  D --> B[Encrypted backup target]
~~~

Production HA requires room ownership, reconnect behavior, DB failover and route failover validation. Replicating Redis does not replicate in-memory room state. Keep active and standby releases isolated until restore and load tests pass.
