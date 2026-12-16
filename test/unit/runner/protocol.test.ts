import { describe, expect, it } from "vitest";
import {
  bindWithoutParameters,
  cString,
  decodeBackendKeyData,
  decodeBind,
  decodeErrorResponse,
  decodeParse,
  decodeQuery,
  decodeReadyForQuery,
  encodeMessage,
  encodeParse,
  encodeQuery,
  GSSENC_REQUEST_CODE,
  MessageReader,
  ProtocolError,
  SSL_REQUEST_CODE,
  type WireMessage,
} from "../../../src/runner/protocol.ts";
import { client, server } from "../../support/wire.ts";

/** The message at `index`, failing the test if the reader produced fewer. */
function at(messages: readonly WireMessage[], index: number): WireMessage {
  const message = messages[index];
  if (message === undefined) {
    throw new Error(`Expected a message at index ${index}`);
  }
  return message;
}

describe("MessageReader", () => {
  it("reassembles messages split across arbitrary chunk boundaries", () => {
    const stream = Buffer.concat([
      server.commandComplete("UPDATE 3"),
      server.ready("I"),
      server.commandComplete("SELECT 1"),
    ]);
    const reader = new MessageReader("server");
    const types: string[] = [];

    for (const byte of stream) {
      for (const message of reader.push(Buffer.from([byte]))) {
        types.push(message.type);
      }
    }

    expect(types).toEqual(["C", "Z", "C"]);
    expect(reader.pendingBytes).toBe(0);
  });

  it("returns each message's exact raw bytes so they can be relayed unchanged", () => {
    const first = server.commandComplete("INSERT 0 1");
    const second = server.ready("T");
    const reader = new MessageReader("server");

    const messages = reader.push(Buffer.concat([first, second]));

    expect(messages.map((message) => message.raw)).toEqual([first, second]);
  });

  it("reads the untyped startup phase, including SSL negotiation, then typed messages", () => {
    const reader = new MessageReader("client");

    const messages = reader.push(
      Buffer.concat([
        client.sslRequest(),
        client.startup(),
        client.query("SELECT 1"),
      ]),
    );

    expect(messages.map((message) => [message.type, message.code])).toEqual([
      ["", SSL_REQUEST_CODE],
      ["", 196_608],
      ["Q", undefined],
    ]);
    expect(decodeQuery(at(messages, 2))).toBe("SELECT 1");
  });

  it("rejects a stream that is not PostgreSQL protocol", () => {
    const reader = new MessageReader("server");

    expect(() => reader.push(Buffer.from("HTTP/1.1 200 OK\r\n"))).toThrow(
      ProtocolError,
    );
  });
});

describe("protocol violations", () => {
  it("rejects a typed message whose length is below the minimum", () => {
    const bogus = Buffer.from([0x43, 0, 0, 0, 3]);

    expect(() => new MessageReader("server").push(bogus)).toThrow(
      ProtocolError,
    );
  });

  it("rejects an untyped startup message with an impossible length", () => {
    const bogus = Buffer.from([0, 0, 0, 4, 0, 3, 0, 0]);

    expect(() => new MessageReader("client").push(bogus)).toThrow(
      ProtocolError,
    );
  });

  it("rejects an unknown transaction status", () => {
    const message = at(new MessageReader("server").push(server.ready("I")), 0);
    const corrupt = { ...message, body: Buffer.from("X") };

    expect(() => decodeReadyForQuery(corrupt)).toThrow(ProtocolError);
  });

  it("keeps the startup phase untyped after a GSS encryption request", () => {
    const messages = new MessageReader("client").push(
      Buffer.concat([client.gssencRequest(), client.startup()]),
    );

    expect(messages.map((message) => message.code)).toEqual([
      GSSENC_REQUEST_CODE,
      196_608,
    ]);
  });
});

describe("message encoders", () => {
  it("encodes a replacement simple query with its own length", () => {
    const raw = encodeQuery("SELECT 1");
    const [message] = new MessageReader("server").push(raw);

    expect(message?.type).toBe("Q");
    expect(decodeQuery(message as WireMessage)).toBe("SELECT 1");
  });

  it("encodes an unnamed prepared statement with no parameter types", () => {
    const raw = encodeParse("", "SELECT $1");
    const [message] = new MessageReader("server").push(raw);

    expect(message?.type).toBe("P");
    expect(decodeParse(message as WireMessage)).toEqual({
      statement: "",
      sql: "SELECT $1",
    });
    // No parameter type OIDs follow the SQL string.
    expect(message?.body.subarray(-2)).toEqual(Buffer.from([0, 0]));
  });

  it("rewrites a bound statement to take no parameters", () => {
    const int16 = (value: number) => {
      const buffer = Buffer.alloc(2);
      buffer.writeInt16BE(value);
      return buffer;
    };
    const int32 = (value: number) => {
      const buffer = Buffer.alloc(4);
      buffer.writeInt32BE(value);
      return buffer;
    };
    const original = new MessageReader("server").push(
      encodeMessage(
        "B",
        Buffer.concat([
          cString("portal_1"),
          cString("stmt_1"),
          int16(1),
          int16(0),
          int16(1),
          int32(4),
          Buffer.from("1234"),
          int16(1),
          int16(0),
        ]),
      ),
    )[0] as WireMessage;

    const rewritten = new MessageReader("server").push(
      bindWithoutParameters(original),
    )[0] as WireMessage;

    expect(rewritten.type).toBe("B");
    expect(decodeBind(rewritten)).toEqual({
      portal: "portal_1",
      statement: "stmt_1",
    });
    expect(rewritten.body.subarray(-6)).toEqual(Buffer.alloc(6));
  });
});

describe("message decoders", () => {
  it("decode the fields BackfillLab relies on", () => {
    const parse = at(
      new MessageReader("server").push(
        client.parse("stmt_1", "UPDATE t SET a = $1"),
      ),
      0,
    );
    const replies = new MessageReader("server").push(
      Buffer.concat([
        server.backendKeyData(4242),
        server.ready("E"),
        server.error("23505", "duplicate key value"),
      ]),
    );

    expect(decodeParse(parse)).toEqual({
      statement: "stmt_1",
      sql: "UPDATE t SET a = $1",
    });
    expect(decodeBackendKeyData(at(replies, 0))).toBe(4242);
    expect(decodeReadyForQuery(at(replies, 1))).toBe("E");
    expect(decodeErrorResponse(at(replies, 2))).toEqual({
      code: "23505",
      message: "duplicate key value",
    });
  });
});
