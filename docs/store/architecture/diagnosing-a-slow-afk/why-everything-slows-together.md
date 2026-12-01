<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Why everything slows together" (8795c0c2-e553-4b9a-85f7-cf01c2cddae1); change it there. -->

# Why everything slows together

## Why everything slows together

The server is one Node process with one thread doing the work. The store is Postgres (afk-pg) through a pool of ten connections: a query no longer holds the thread while it waits, but every statement is a round trip, and a loop of them queues behind the pool (*The Postgres store*). The harness MCP server runs inside the same process (`createSdkMcpServer`). So every page fetch, every session's transcript write (`appendSessionEvent`, one per SDK message), every nudge-driven refetch and every harness tool call from every session runs one at a time. Anything that makes one of them slow (an unindexed read, a page fault into swap, a CPU starved by the rest of the machine) delays all of them.

Another process's reads do not block the server's writes, but a heavy one on the primary costs them CPU, I/O and buffer cache, which is why sessions read the board on the replica (below).
