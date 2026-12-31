import { expect, it } from "vitest";
import { seedTranscript } from "../hub-seed-long-exploration";
import { openConnection, storeOver } from "./index";
import { TEST_DB } from "./test-store";

/**
 * A session's newest events (AFK-15279), where that session is most of the
 * table (2,000 of 2,800 events here): Postgres then reckons it cheap to walk every session's events back
 * by seq, which the scan guard refuses, so the read has to be one that only
 * the session's own index can order.
 */
it("reads a session's last events in order, by its own index, though it holds most of them", async () => {
  const conn = openConnection(TEST_DB);
  const store = storeOver(conn);
  await conn.db.ready;
  const product = await store.createProduct(`Tail ${crypto.randomUUID()}`);
  const long = await store.createSession("product", product.id, "Long");
  const other = await store.createSession("product", product.id, "Other");
  const said = (n: number, who: string) => Array.from({ length: n }, (_, i) => ({ type: "user_input" as const, payload: { text: `${who} ${i}` } }));
  await seedTranscript(conn.db, long.id, said(2_000, "long"), new Date());
  await seedTranscript(conn.db, other.id, said(800, "other"), new Date());
  await conn.db.exec("ANALYZE session_events");
  const rows = await store.sessionTailRows(long.id, 3);
  expect(rows.map((r) => JSON.parse(r.payload).text)).toEqual(["long 1997", "long 1998", "long 1999"]);
  const others = (await store.sessionTailRows(other.id, 1_000)).map((r) => JSON.parse(r.payload).text);
  expect([others.length, others[0], others.at(-1)]).toEqual([800, "other 0", "other 799"]);
});
