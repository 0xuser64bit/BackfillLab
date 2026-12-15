import { cString, encodeMessage } from "../../src/runner/protocol.ts";

/**
 * Builders for raw PostgreSQL protocol messages, so protocol handling can be
 * unit-tested byte for byte without a server.
 */

function int16(value: number): Buffer {
  const buffer = Buffer.alloc(2);
  buffer.writeInt16BE(value);
  return buffer;
}

function int32(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32BE(value);
  return buffer;
}

function untyped(code: number, body: Buffer = Buffer.alloc(0)): Buffer {
  return Buffer.concat([int32(body.length + 8), int32(code), body]);
}

export const client = {
  startup: (user = "app", database = "db") =>
    untyped(
      196_608,
      Buffer.concat([
        cString("user"),
        cString(user),
        cString("database"),
        cString(database),
        Buffer.from([0]),
      ]),
    ),
  sslRequest: () => untyped(80_877_103),
  gssencRequest: () => untyped(80_877_104),
  query: (sql: string) => encodeMessage("Q", cString(sql)),
  parse: (statement: string, sql: string) =>
    encodeMessage(
      "P",
      Buffer.concat([cString(statement), cString(sql), int16(0)]),
    ),
  bind: (portal: string, statement: string) =>
    encodeMessage(
      "B",
      Buffer.concat([
        cString(portal),
        cString(statement),
        int16(0),
        int16(0),
        int16(0),
      ]),
    ),
  execute: (portal = "") =>
    encodeMessage("E", Buffer.concat([cString(portal), int32(0)])),
  sync: () => encodeMessage("S", Buffer.alloc(0)),
  close: (target: "S" | "P", name: string) =>
    encodeMessage("C", Buffer.concat([Buffer.from(target), cString(name)])),
};

export const server = {
  backendKeyData: (pid: number, secret = 7) =>
    encodeMessage("K", Buffer.concat([int32(pid), int32(secret)])),
  commandComplete: (tag: string) => encodeMessage("C", cString(tag)),
  ready: (status: "I" | "T" | "E") => encodeMessage("Z", Buffer.from(status)),
  error: (code: string, message: string) =>
    encodeMessage(
      "E",
      Buffer.concat([
        Buffer.from("S"),
        cString("ERROR"),
        Buffer.from("C"),
        cString(code),
        Buffer.from("M"),
        cString(message),
        Buffer.from([0]),
      ]),
    ),
  parseComplete: () => encodeMessage("1", Buffer.alloc(0)),
  bindComplete: () => encodeMessage("2", Buffer.alloc(0)),
};
