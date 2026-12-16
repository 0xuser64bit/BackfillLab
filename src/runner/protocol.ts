/**
 * Minimal PostgreSQL v3 wire-protocol framing and decoding: just enough to
 * relay bytes unchanged while observing statements and transaction
 * boundaries. See https://www.postgresql.org/docs/current/protocol.html.
 */

/** Codes of the untyped messages a client may send before authentication. */
export const SSL_REQUEST_CODE = 80_877_103;
export const GSSENC_REQUEST_CODE = 80_877_104;
export const CANCEL_REQUEST_CODE = 80_877_102;

/** One complete protocol message. */
export interface WireMessage {
  /**
   * Message type byte as a character, or `""` for the untyped messages of the
   * startup phase (startup, SSL/GSS negotiation, cancel requests).
   */
  readonly type: string;
  /** For untyped messages: the request code (protocol version or special code). */
  readonly code?: number;
  /** The message's raw bytes, including type byte and length. */
  readonly raw: Buffer;
  /** The payload after the type byte and length. */
  readonly body: Buffer;
}

/**
 * Splits a byte stream into complete messages, buffering partial ones.
 *
 * Client streams start untyped (startup phase); server streams are typed
 * from the first byte.
 */
export class MessageReader {
  #buffer: Buffer = Buffer.alloc(0);
  #untyped: boolean;

  constructor(direction: "client" | "server") {
    this.#untyped = direction === "client";
  }

  /** Bytes received but not yet part of a complete message. */
  get pendingBytes(): number {
    return this.#buffer.length;
  }

  push(chunk: Buffer): WireMessage[] {
    this.#buffer =
      this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
    const messages: WireMessage[] = [];
    let offset = 0;

    for (;;) {
      const message = this.#untyped
        ? readUntyped(this.#buffer, offset)
        : readTyped(this.#buffer, offset);
      if (message === undefined) {
        break;
      }
      offset += message.raw.length;
      messages.push(message);
      if (
        this.#untyped &&
        message.code !== SSL_REQUEST_CODE &&
        message.code !== GSSENC_REQUEST_CODE
      ) {
        // A startup or cancel request ends the untyped phase. SSL and GSS
        // negotiation requests are followed by another untyped message.
        this.#untyped = false;
      }
    }

    this.#buffer = this.#buffer.subarray(offset);
    return messages;
  }
}

function readUntyped(buffer: Buffer, offset: number): WireMessage | undefined {
  if (buffer.length - offset < 8) {
    return undefined;
  }
  const length = buffer.readInt32BE(offset);
  assertLength(length, 8);
  if (buffer.length - offset < length) {
    return undefined;
  }
  const raw = buffer.subarray(offset, offset + length);
  return {
    type: "",
    code: raw.readInt32BE(4),
    raw,
    body: raw.subarray(8),
  };
}

function readTyped(buffer: Buffer, offset: number): WireMessage | undefined {
  if (buffer.length - offset < 5) {
    return undefined;
  }
  const length = buffer.readInt32BE(offset + 1);
  assertLength(length, 4);
  if (buffer.length - offset < length + 1) {
    return undefined;
  }
  const raw = buffer.subarray(offset, offset + length + 1);
  return {
    type: String.fromCharCode(raw[0] ?? 0),
    raw,
    body: raw.subarray(5),
  };
}

function assertLength(length: number, minimum: number): void {
  // A corrupt or non-PostgreSQL stream must fail loudly, not be mis-framed.
  if (length < minimum || length > 1_073_741_824) {
    throw new ProtocolError(`Invalid message length ${length}`);
  }
}

/** The byte stream is not valid PostgreSQL protocol. */
export class ProtocolError extends Error {
  override readonly name = "ProtocolError";
}

/** Reads a NUL-terminated UTF-8 string starting at `offset`. */
export function readCString(
  buffer: Buffer,
  offset: number,
): { value: string; next: number } {
  const end = buffer.indexOf(0, offset);
  if (end === -1) {
    throw new ProtocolError("Unterminated string in message");
  }
  return { value: buffer.toString("utf8", offset, end), next: end + 1 };
}

/** Client `Query` ('Q'): the SQL text. */
export function decodeQuery(message: WireMessage): string {
  return readCString(message.body, 0).value;
}

/** Client `Parse` ('P'): prepared statement name and SQL text. */
export function decodeParse(message: WireMessage): {
  statement: string;
  sql: string;
} {
  const statement = readCString(message.body, 0);
  const sql = readCString(message.body, statement.next);
  return { statement: statement.value, sql: sql.value };
}

/** Client `Bind` ('B'): destination portal and source statement names. */
export function decodeBind(message: WireMessage): {
  portal: string;
  statement: string;
} {
  const portal = readCString(message.body, 0);
  const statement = readCString(message.body, portal.next);
  return { portal: portal.value, statement: statement.value };
}

/** Client `Execute` ('E'): the portal to run. */
export function decodeExecute(message: WireMessage): string {
  return readCString(message.body, 0).value;
}

/** Client `Close` ('C'): whether a statement or portal is closed, and its name. */
export function decodeClose(message: WireMessage): {
  target: "statement" | "portal";
  name: string;
} {
  const target = message.body[0] === 0x53 ? "statement" : "portal";
  return { target, name: readCString(message.body, 1).value };
}

/** Server `CommandComplete` ('C'): the command tag, for example `UPDATE 42`. */
export function decodeCommandComplete(message: WireMessage): string {
  return readCString(message.body, 0).value;
}

/** Server `ReadyForQuery` ('Z'): `I` idle, `T` in transaction, `E` failed transaction. */
export function decodeReadyForQuery(message: WireMessage): "I" | "T" | "E" {
  const status = String.fromCharCode(message.body[0] ?? 0);
  if (status !== "I" && status !== "T" && status !== "E") {
    throw new ProtocolError(`Unknown transaction status "${status}"`);
  }
  return status;
}

/** Server `BackendKeyData` ('K'): the server process id. */
export function decodeBackendKeyData(message: WireMessage): number {
  return message.body.readInt32BE(0);
}

/** Server `ErrorResponse` ('E'): SQLSTATE code and message. */
export function decodeErrorResponse(message: WireMessage): {
  code: string;
  message: string;
} {
  let code = "";
  let text = "";
  let offset = 0;
  while (offset < message.body.length && message.body[offset] !== 0) {
    const field = String.fromCharCode(message.body[offset] ?? 0);
    const value = readCString(message.body, offset + 1);
    if (field === "C") {
      code = value.value;
    } else if (field === "M") {
      text = value.value;
    }
    offset = value.next;
  }
  return { code, message: text };
}

/** Encodes a typed message; used by tests and by the proxy's own replies. */
export function encodeMessage(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write(type, 0, 1, "latin1");
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
}

/** Encodes a NUL-terminated string. */
export function cString(value: string): Buffer {
  return Buffer.concat([Buffer.from(value, "utf8"), Buffer.from([0])]);
}

/** Encodes a simple `Query` message, e.g. to substitute a statement. */
export function encodeQuery(sql: string): Buffer {
  return encodeMessage("Q", cString(sql));
}

/** Encodes an unnamed or named `Parse` message with no parameter type OIDs. */
export function encodeParse(statement: string, sql: string): Buffer {
  const parameterTypes = Buffer.alloc(2);
  return encodeMessage(
    "P",
    Buffer.concat([cString(statement), cString(sql), parameterTypes]),
  );
}

/**
 * Rewrites a `Bind` message to supply no parameters or result formats. Used
 * when the statement it binds to was substituted with one that takes none.
 */
export function bindWithoutParameters(message: WireMessage): Buffer {
  const { portal, statement } = decodeBind(message);
  return encodeMessage(
    "B",
    Buffer.concat([cString(portal), cString(statement), Buffer.alloc(6)]),
  );
}
