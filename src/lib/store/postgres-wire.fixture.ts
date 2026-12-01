import { createServer, type Server, type Socket } from "node:net";

/**
 * A server speaking just enough of Postgres's wire protocol for postgres.js
 * to sign in, open a transaction and read through a cursor, so a test can end
 * a connection at the moment it chooses, as afk-pg does (AFK-10799). No check
 * runs a real Postgres, and only this reaches the client's close path there.
 *
 * Every statement answers with no rows, but one reading `select <n>`, which
 * answers one row whose column `n` is `<n>` as text. One naming `die` gets
 * `FATAL 40001 terminating connection due to conflict with recovery`, as
 * afk-pg's replica sends it, and its socket ended; `kill` does the same to a
 * connection between statements. Each connection keeps the statements it was
 * sent, in order, simple and parsed alike.
 */

export interface FakeConnection {
  socket: Socket;
  statements: string[];
}

export interface FakePostgres {
  port: number;
  connections: FakeConnection[];
  /** Ends a connection as the replica does: its FATAL, then the socket ends. */
  kill(connection: FakeConnection): void;
  close(): Promise<void>;
}

function message(type: string, body: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0, "latin1");
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}

const cstr = (s: string) => Buffer.from(s + "\0");

function int16(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeInt16BE(n);
  return b;
}

function int32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
}

const FATAL = message(
  "E",
  Buffer.concat([cstr("SFATAL"), cstr("VFATAL"), cstr("C40001"), cstr("Mterminating connection due to conflict with recovery"), Buffer.from("\0")]),
);

/** The one row `select <n>` reads, or null for a statement with none. */
function rowOf(text: string): string | null {
  return /^\s*select (\d+)\b/i.exec(text)?.[1] ?? null;
}

/** One text column named `n`. */
const ROW_DESCRIPTION = message("T", Buffer.concat([int16(1), cstr("n"), int32(0), int16(0), int32(25), int16(-1), int32(-1), int16(0)]));

function dataRow(value: string): Buffer {
  const v = Buffer.from(value);
  return message("D", Buffer.concat([int16(1), int32(v.length), v]));
}

function complete(text: string, rows: number): Buffer {
  const verb = text.trim().split(/\s+/)[0].toUpperCase();
  return message("C", cstr(verb === "SELECT" ? `SELECT ${rows}` : verb));
}

export function fakePostgres(): Promise<FakePostgres> {
  const connections: FakeConnection[] = [];
  const server: Server = createServer((socket) => {
    const connection: FakeConnection = { socket, statements: [] };
    connections.push(connection);
    socket.on("error", () => {});
    let buffer = Buffer.alloc(0);
    let started = false;
    let inTx = false;
    const statements = new Map<string, string>();
    const portals = new Map<string, string>();
    const ready = () => message("Z", Buffer.from(inTx ? "T" : "I"));
    const track = (text: string) => {
      if (/^\s*begin/i.test(text)) inTx = true;
      if (/^\s*(commit|rollback)/i.test(text)) inTx = false;
    };
    socket.on("data", (data) => {
      buffer = Buffer.concat([buffer, data]);
      for (;;) {
        if (socket.destroyed || socket.writableEnded) return;
        if (!started) {
          if (buffer.length < 4 || buffer.length < buffer.readInt32BE(0)) return;
          buffer = buffer.subarray(buffer.readInt32BE(0));
          started = true;
          socket.write(Buffer.concat([message("R", int32(0)), message("K", Buffer.concat([int32(connections.length), int32(0)])), ready()]));
          continue;
        }
        if (buffer.length < 5 || buffer.length < buffer.readInt32BE(1) + 1) return;
        const type = String.fromCharCode(buffer[0]);
        const body = buffer.subarray(5, buffer.readInt32BE(1) + 1);
        buffer = buffer.subarray(buffer.readInt32BE(1) + 1);
        const strings = body.toString("utf8").split("\0");
        if (type === "Q" || type === "P") {
          const text = type === "Q" ? strings[0] : strings[1];
          connection.statements.push(text);
          if (/\bdie\b/.test(text)) return kill(connection);
          if (type === "P") {
            statements.set(strings[0], text);
            socket.write(message("1"));
            continue;
          }
          track(text);
          const row = rowOf(text);
          socket.write(Buffer.concat([...(row ? [ROW_DESCRIPTION, dataRow(row)] : []), complete(text, row ? 1 : 0), ready()]));
        } else if (type === "B") {
          portals.set(strings[0], statements.get(strings[1]) ?? "");
          socket.write(message("2"));
        } else if (type === "D") {
          const text = (body[0] === 83 ? statements : portals).get(body.toString("utf8", 1).split("\0")[0]) ?? "";
          const shape = rowOf(text) ? ROW_DESCRIPTION : message("n");
          socket.write(body[0] === 83 ? Buffer.concat([message("t", int16(0)), shape]) : shape);
        } else if (type === "E") {
          const text = portals.get(strings[0]) ?? "";
          track(text);
          const row = rowOf(text);
          socket.write(Buffer.concat([...(row ? [dataRow(row)] : []), complete(text, row ? 1 : 0)]));
        } else if (type === "S") {
          socket.write(ready());
        } else if (type === "C") {
          socket.write(message("3"));
        } else if (type === "X") {
          socket.end();
          return;
        }
      }
    });
  });
  function kill(connection: FakeConnection) {
    connection.socket.end(FATAL);
  }
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({
        port: (server.address() as { port: number }).port,
        connections,
        kill,
        close: () =>
          new Promise<void>((done) => {
            for (const c of connections) c.socket.destroy();
            server.close(() => done());
          }),
      }),
    ),
  );
}
