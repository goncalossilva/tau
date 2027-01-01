import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { isIP, type Socket } from "node:net";
import os from "node:os";
import { addAbortSignal, Transform } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import tls from "node:tls";
import { createGunzip, createGzip } from "node:zlib";

const LIFETIME = 120_000;
const CONNECT_TIMEOUT = 10_000;
const IDLE_TIMEOUT = 60_000;
const ACK_TIMEOUT = 60_000;
const TRANSFER_TIMEOUT = 300_000;
// Leave room for gzip overhead on an incompressible 256 MiB history.
const MAX_COMPRESSED_BYTES = 260 * 1024 * 1024;
const MAX_ADDRESSES = 32;
const IDENTITY = "tau-beam-1";
// One byte in each direction around a gzip stream: request a snapshot, then
// acknowledge that the entire tree has been saved on the receiving machine.
const CLAIM = "?";
const SAVED = "!";
// Only negotiate this forward-secret PSK suite. Both peers must prove possession of
// the token's random key; no certificates, certificate fallback or plaintext secrets.
const TLS = {
  minVersion: "TLSv1.2",
  maxVersion: "TLSv1.2",
  ciphers: "ECDHE-PSK-CHACHA20-POLY1305",
} as const;

interface Ticket {
  version: 1;
  expires: number;
  port: number;
  addresses: string[];
  key: string;
}

export async function send(
  snapshot: Iterable<string>,
  signal: AbortSignal,
  listening: (token: string) => void,
  transferring: () => void,
): Promise<void> {
  const key = randomBytes(32);
  const server = tls.createServer({
    ...TLS,
    handshakeTimeout: CONNECT_TIMEOUT,
    pskCallback: (_, identity) => (identity === IDENTITY ? key : null),
  });
  // Track TCP sockets too: some peers may never complete a TLS handshake.
  const connections = new Set<Socket>();
  server.maxConnections = 64;
  server.on("connection", (socket) => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
  });
  server.on("tlsClientError", (_, socket) => socket.destroy());

  try {
    signal.throwIfAborted();
    server.listen(0);
    await once(server, "listening", { signal });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Could not start Beam listener.");
    const ticket: Ticket = {
      version: 1,
      expires: Date.now() + LIFETIME,
      port: address.port,
      addresses: localAddresses(),
      key: key.toString("base64url"),
    };
    listening(Buffer.from(JSON.stringify(ticket)).toString("base64url"));
    const socket = await accept(server, signal, ticket.expires);
    server.close();
    using deadline = transferDeadline();
    const operation = AbortSignal.any([signal, deadline.signal]);
    try {
      operation.throwIfAborted();
      transferring();
      // No input is expected during upload. The transfer deadline covers this
      // phase; only start the receipt timer after the last write completes.
      await pipeline(snapshot, createGzip(), socket, { signal: operation });
      await confirm(socket, operation);
    } catch (error) {
      deadline.signal.throwIfAborted();
      throw error;
    }
  } finally {
    for (const socket of connections) socket.destroy();
    await server[Symbol.asyncDispose]();
  }
}

/** After a successful save, a lost receipt is not a failed download. */
export async function receive<T>(
  token: string,
  signal: AbortSignal,
  transferring: () => void,
  save: (chunks: AsyncIterable<Buffer>, signal: AbortSignal) => Promise<T>,
): Promise<{ value: T; status: "confirmed" | "unconfirmed" | "cancelled" }> {
  const ticket = parseTicket(token);
  const socket = await connect(ticket, signal);
  using deadline = transferDeadline();
  const operation = AbortSignal.any([signal, deadline.signal]);
  let saved: { value: T } | undefined;
  let acknowledging = false;
  try {
    operation.throwIfAborted();
    transferring();
    socket.setTimeout(IDLE_TIMEOUT, () => socket.destroy(new Error("Beam transfer stalled.")));
    socket.once("end", () => socket.setTimeout(0));
    // Several addresses can reach the same sender. Only claim the winning connection.
    socket.write(CLAIM);
    const result = await pipeline(
      socket,
      limitCompressedBytes(),
      createGunzip({ chunkSize: 256 * 1024 }),
      // Node supplies the pipeline's signal to destinations, but the types omit it.
      async (chunks, context?: { signal: AbortSignal }) => {
        const saving = context ? AbortSignal.any([operation, context.signal]) : operation;
        // Cancellation can race with the final rename. Keep the saved result
        // even when pipeline rejects after the destination has completed.
        saved = { value: await save(chunks, saving) };
        return saved;
      },
      { signal: operation },
    );
    operation.throwIfAborted();
    // Once the receipt goes out, even a late Esc must leave the saved copy intact.
    acknowledging = true;
    socket.end(SAVED);
    await finished(socket, { signal: deadline.signal, cleanup: true });
    return { ...result, status: "confirmed" };
  } catch (error) {
    if (saved)
      return { ...saved, status: signal.aborted && !acknowledging ? "cancelled" : "unconfirmed" };
    deadline.signal.throwIfAborted();
    throw error;
  } finally {
    socket.destroy();
  }
}

async function confirm(socket: tls.TLSSocket, signal: AbortSignal) {
  const unconfirmed = new Error(
    "The receiver didn’t confirm the transfer. Check the other Pi before retrying.",
  );
  const timer = setTimeout(() => socket.destroy(unconfirmed), ACK_TIMEOUT);
  try {
    for await (const ack of addAbortSignal(signal, socket)) {
      if (ack.toString() === SAVED) return;
      break;
    }
    throw unconfirmed;
  } finally {
    clearTimeout(timer);
  }
}

function transferDeadline() {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error("Beam transfer took too long.")),
    TRANSFER_TIMEOUT,
  );
  return { signal: controller.signal, [Symbol.dispose]: () => clearTimeout(timer) };
}

function limitCompressedBytes() {
  let bytes = 0;
  return new Transform({
    transform(chunk: Buffer, _, done) {
      bytes += chunk.length;
      if (bytes > MAX_COMPRESSED_BYTES)
        done(new Error("Compressed Beam transfer exceeds 260 MiB."));
      else done(null, chunk);
    },
  });
}

function localAddresses(): string[] {
  const addresses = new Set<string>();
  const loopbacks = new Set<string>();
  for (const interfaces of Object.values(os.networkInterfaces())) {
    for (const entry of interfaces ?? []) {
      // A link-local IPv6 scope identifies an interface on this machine, not its peer.
      if ((entry.family === "IPv6" && entry.scopeid) || /^fe[89ab]/i.test(entry.address)) continue;
      if (!entry.internal) addresses.add(entry.address);
      else if (entry.address === "::1" || entry.address.startsWith("127."))
        loopbacks.add(entry.address);
    }
  }
  const usable = [...new Set([...loopbacks, ...addresses])].slice(0, MAX_ADDRESSES);
  return usable.length ? usable : ["127.0.0.1"];
}

function parseTicket(token: string): Ticket {
  const invalid = new Error("Invalid Beam command. Copy the full command from the sender.");
  if (token.length > 4096 || !/^[\w-]+$/.test(token)) throw invalid;
  let ticket: Ticket;
  try {
    ticket = JSON.parse(Buffer.from(token, "base64url").toString());
  } catch {
    throw invalid;
  }
  if (
    ticket?.version !== 1 ||
    !Number.isSafeInteger(ticket.expires) ||
    !Number.isInteger(ticket.port) ||
    ticket.port < 1 ||
    ticket.port > 65535 ||
    !Array.isArray(ticket.addresses) ||
    !ticket.addresses.length ||
    ticket.addresses.length > MAX_ADDRESSES ||
    !ticket.addresses.every((ip) => typeof ip === "string" && !ip.includes("%") && isIP(ip)) ||
    typeof ticket.key !== "string" ||
    !/^[\w-]{43}$/.test(ticket.key)
  )
    throw invalid;
  return ticket;
}

async function accept(
  server: tls.Server,
  signal: AbortSignal,
  expires: number,
): Promise<tls.TLSSocket> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let claimed = false;
    const abort = () => fail(signal.reason);
    const expire = () => fail(new Error("Beam expired. Run /beam to try again."));
    const timer = setTimeout(expire, Math.max(0, expires - Date.now()));
    function cleanup() {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      server.off("error", fail);
    }
    function fail(error: unknown) {
      cleanup();
      reject(error);
    }
    signal.addEventListener("abort", abort, { once: true });
    server.on("error", fail);
    server.on("secureConnection", (socket) => {
      socket.on("error", () => socket.destroy());
      const noClaim = () => socket.destroy();
      socket.setTimeout(CONNECT_TIMEOUT, noClaim);
      socket.once("data", (request) => {
        if (claimed || request.toString() !== CLAIM) return socket.destroy();
        if (Date.now() >= expires) return expire();
        claimed = true;
        socket.setTimeout(0);
        socket.off("timeout", noClaim);
        socket.pause();
        cleanup();
        resolve(socket);
      });
    });
  });
}

async function connect(ticket: Ticket, signal: AbortSignal): Promise<tls.TLSSocket> {
  signal.throwIfAborted();
  const key = Buffer.from(ticket.key, "base64url");
  const sockets = new Set<tls.TLSSocket>();
  const attempts = new AbortController();
  const connecting = AbortSignal.any([signal, attempts.signal]);
  const timer = setTimeout(() => attempts.abort(), CONNECT_TIMEOUT);
  try {
    const socket = await Promise.any(
      ticket.addresses.map(async (host) => {
        const peer = tls.connect({
          ...TLS,
          host,
          port: ticket.port,
          pskCallback: () => ({ identity: IDENTITY, psk: key }),
          checkServerIdentity: () => undefined, // PSK-only TLS has no certificate or hostname.
        });
        peer.allowHalfOpen = true; // Send the receipt after reading the complete stream.
        sockets.add(peer);
        await once(peer, "secureConnect", { signal: connecting });
        return peer;
      }),
    );
    sockets.delete(socket);
    return socket;
  } catch (error) {
    signal.throwIfAborted();
    if (
      error instanceof AggregateError &&
      error.errors.some((cause) => cause.code?.endsWith("ALERT_BAD_RECORD_MAC"))
    ) {
      throw new Error("Beam authentication failed. Copy a fresh command from the sender.");
    }
    // A closed offer and an unreachable sender can look identical. Only the sender knows expiry.
    const problem = attempts.signal.aborted
      ? "Timed out trying to reach the sender."
      : "Couldn't reach the sender.";
    throw new Error(
      `${problem}\n• The sender may no longer be listening.\n• Routing, NAT or a firewall may be blocking the connection.`,
    );
  } finally {
    clearTimeout(timer);
    attempts.abort();
    for (const socket of sockets) {
      // An already-scheduled socket error can outlive the cancelled secureConnect wait.
      socket.once("error", () => {});
      socket.destroy();
    }
  }
}
