import assert from "node:assert/strict";
import { once } from "node:events";
import { connect, createServer, type Socket } from "node:net";
import os from "node:os";
import { pipeline } from "node:stream/promises";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import tls from "node:tls";
import { gunzipSync } from "node:zlib";
import { receive, send } from "../../extensions/beam/transport.js";
import { restrictToLoopback } from "./network.js";

const history = ["🥐\n", "A very long shopping list. ".repeat(20_000), "\n🥖\n"];
const expected = Buffer.from(history.join(""));
const ipv4 = "127.0.0.1";
const ipv6 = "::1";
const psk = {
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

describe("Beam transport", () => {
  let controller: AbortController;
  let pending: Promise<void>[];
  let unexpected: string[];

  beforeEach(() => {
    unexpected = [];
    restrictToLoopback(mock, (operation) => {
      unexpected.push(operation);
      throw new Error(`Unexpected external work: ${operation}`);
    });
    mock.method(os, "networkInterfaces", () => ({ loopback: [networkAddress(ipv4, true)] }));
    mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    controller = new AbortController();
    pending = [];
  });

  afterEach(async () => {
    controller.abort();
    await Promise.allSettled(pending);
    mock.timers.reset();
    mock.restoreAll();
    assert.deepEqual(unexpected, []);
  });

  test("rejects malformed tickets without dialing", async () => {
    const dial = mock.method(tls, "connect", () => assert.fail("Invalid ticket reached TLS"));
    const valid = {
      version: 1,
      expires: 0,
      port: 1,
      addresses: [ipv4],
      key: Buffer.alloc(32).toString("base64url"),
    };
    const invalid = {
      characters: "\\!",
      length: "a".repeat(4097),
      json: Buffer.from("no JSON").toString("base64url"),
      shape: encode(null),
      version: encode({ ...valid, version: 2 }),
      expiry: encode({ ...valid, expires: Number.MAX_SAFE_INTEGER + 1 }),
      port: encode({ ...valid, port: 65_536 }),
      address: encode({ ...valid, addresses: ["example.test"] }),
      scope: encode({ ...valid, addresses: ["fe80::1%lo0"] }),
      empty: encode({ ...valid, addresses: [] }),
      count: encode({ ...valid, addresses: Array(33).fill(ipv4) }),
      key: encode({ ...valid, key: "short" }),
    };
    for (const [field, token] of Object.entries(invalid)) {
      await assert.rejects(claim(token), /invalid Beam command/i, field);
    }
    assert.equal(dial.mock.callCount(), 0);
  });

  test("advertises actual loopback routes alongside external routes, including IPv6-only hosts", async () => {
    const external = [networkAddress("2001:db8::1", false), networkAddress("fe80::1", false)];
    const interfaces = mock.method(os, "networkInterfaces", () => ({
      external,
      loopback: [networkAddress(ipv4, true), networkAddress(ipv6, true)],
    }));
    assert.deepEqual((await offer()).ticket.addresses, [ipv4, ipv6, "2001:db8::1"]);
    interfaces.mock.mockImplementation(() => ({
      external,
      loopback: [networkAddress(ipv6, true)],
    }));
    assert.deepEqual((await offer()).ticket.addresses, [ipv6, "2001:db8::1"]);
  });

  test("rejects an incorrect key without consuming the offer and sends no history to the second claimant", async () => {
    const claimed = defer<void>();
    const { ticket, done } = await offer(history, claimed.resolve);
    // A receiver clock ahead of the sender must not mask the authentication failure.
    const wrong = encode({ ...ticket, expires: 1, key: Buffer.alloc(32).toString("base64url") });
    await assert.rejects(claim(wrong), /authentication/i);
    const winner = await openPeer(ticket);
    const loser = await openPeer(ticket);
    loser.allowHalfOpen = false;
    try {
      let lostBytes = 0;
      loser.on("data", (chunk: Buffer) => (lostBytes += chunk.length));
      const closed = waitForClose(loser);
      winner.write("?");
      await claimed.promise;
      loser.write("?");
      assert.deepEqual(
        gunzipSync(await readBytes(winner.iterator({ destroyOnReturn: false }))),
        expected,
      );
      winner.end("!");
      await Promise.all([done, closed]);
      assert.equal(lostBytes, 0);
    } finally {
      winner.destroy();
      loser.destroy();
    }
  });

  test("uses the working route and closes a competing TCP route held before TLS", async (t) => {
    const { ticket } = await offer();
    const held = defer<Socket>();
    const loser = createServer(held.resolve);
    try {
      loser.listen(ticket.port, ipv6);
      await once(loser, "listening");
    } catch (error) {
      if (!["EAFNOSUPPORT", "EADDRNOTAVAIL"].includes((error as NodeJS.ErrnoException).code ?? ""))
        throw error;
      return t.skip("IPv6 loopback is unavailable");
    }
    let peer: Socket | undefined;
    try {
      const receipt = claim(encode({ ...ticket, expires: 1, addresses: [ipv6, ipv4] }));
      void receipt.catch(() => {});
      peer = await held.promise;
      // A raw server never answers ClientHello. It must see EOF without a handshake timeout.
      const closed = waitForClose(peer);
      peer.resume();
      assert.deepEqual((await Promise.all([receipt, closed]))[0], expected);
    } finally {
      peer?.destroy();
      await loser[Symbol.asyncDispose]();
    }
  });

  test("expiry closes TCP peers already accepted by the server, without waiting for TLS", async () => {
    const accepted = defer<Socket>();
    const create = tls.createServer;
    mock.method(tls, "createServer", (options: tls.TlsOptions) =>
      create(options).once("connection", accepted.resolve),
    );
    const { token, ticket, done } = await offer();
    const client = connect(ticket.port, ipv4);
    try {
      const serverPeer = await accepted.promise;
      const closed = waitForClose(client);
      const expired = assert.rejects(done, /expired/i);
      mock.timers.tick(120_000);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(serverPeer.destroyed, true);
      await Promise.all([expired, closed]);
      await assert.rejects(claim(token), /reach the sender/i);
    } finally {
      client.destroy();
    }
  });

  test("an upload started just before offer expiry can run for longer than a minute", async () => {
    function* upload() {
      yield history[0];
      mock.timers.tick(61_000);
      yield* history.slice(1);
    }
    const { token, done } = await offer(upload());
    mock.timers.tick(119_000);
    assert.deepEqual(await claim(token), expected);
    await done;
  });

  test("times out awaiting a receipt after the upload, even if the peer stays connected", async () => {
    const { ticket, done } = await offer();
    const client = await openPeer(ticket);
    try {
      let settled = false;
      const rejected = assert.rejects(done, /didn’t confirm the transfer/i).finally(() => {
        settled = true;
      });
      void rejected.catch(() => {});
      client.write("?");
      assert.deepEqual(
        gunzipSync(await readBytes(client.iterator({ destroyOnReturn: false }))),
        expected,
      );
      mock.timers.tick(59_999);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(settled, false);
      mock.timers.tick(1);
      await rejected;
    } finally {
      client.destroy();
    }
  });

  for (const scenario of ["compressed size", "absolute deadline"] as const) {
    test(`limits the ${scenario} of an EOF-less gzip stream with no output`, async () => {
      const claimed = defer<tls.TLSSocket>();
      const key = Buffer.alloc(32, 1);
      await using server = tls.createServer({ ...psk, pskCallback: () => key }, (peer) => {
        peer.once("data", () => claimed.resolve(peer));
      });
      server.listen(0);
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const token = encode({
        version: 1,
        expires: 0,
        port: address.port,
        addresses: [ipv4],
        key: key.toString("base64url"),
      });
      let cleaned = false;
      const received = receive(
        token,
        controller.signal,
        () => {},
        async (chunks, signal) => {
          try {
            for await (const _chunk of chunks) assert.fail("Incomplete gzip header yielded output");
          } finally {
            await Promise.resolve();
            assert.equal(signal.aborted, true);
            cleaned = true;
          }
        },
      );
      const rejected = assert.rejects(
        received,
        scenario === "compressed size" ? /exceeds 260 MiB/ : /took too long/,
      );
      void rejected.catch(() => {});
      const peer = await claimed.promise;
      try {
        // FNAME marks a NUL-terminated filename. Keep sending non-NUL bytes without EOF.
        peer.write(Buffer.from([0x1f, 0x8b, 8, 8, 0, 0, 0, 0, 0, 0]));
        if (scenario === "compressed size") {
          // The receiver may close while the last slab is still queued on this peer.
          await pipeline(filename(), peer, { end: false }).catch((error: NodeJS.ErrnoException) => {
            if (!["ECONNRESET", "EPIPE", "ERR_STREAM_PREMATURE_CLOSE"].includes(error.code ?? ""))
              throw error;
          });
        } else {
          mock.timers.tick(299_999);
          assert.equal(cleaned, false);
          mock.timers.tick(1);
        }
        await rejected;
        assert.equal(cleaned, true);
      } finally {
        peer.destroy();
        await Promise.allSettled([received]);
      }
    });
  }

  test("cancelling while receiving does not acknowledge a partial session", async () => {
    const { token, done } = await offer();
    const receiver = new AbortController();
    await Promise.all([
      assert.rejects(done),
      assert.rejects(
        claim(token, () => receiver.abort(), receiver.signal),
        { name: "AbortError" },
      ),
    ]);
  });

  async function offer(snapshot: Iterable<string> = history, transferring = () => {}) {
    const { promise: listening, resolve: announce } = defer<string>();
    const done = send(snapshot, controller.signal, announce, transferring);
    pending.push(done);
    const token = await Promise.race([listening, done.then(() => assert.fail("No offer"))]);
    const ticket: Ticket = JSON.parse(Buffer.from(token, "base64url").toString());
    return { token, ticket, done };
  }

  async function claim(command: string, receiving = () => {}, signal = controller.signal) {
    const result = await receive(
      command,
      signal,
      () => {},
      (chunks) => readBytes(chunks, receiving),
    );
    assert.equal(result.status, "confirmed");
    return result.value;
  }
});

function encode(ticket: unknown) {
  return Buffer.from(JSON.stringify(ticket)).toString("base64url");
}

function networkAddress(address: string, internal: boolean): os.NetworkInterfaceInfo {
  const common = { address, internal, netmask: "", cidr: null, mac: "" };
  return address.includes(":")
    ? { ...common, family: "IPv6", scopeid: 0 }
    : { ...common, family: "IPv4" };
}

/** A raw protocol peer lets tests control which messages cross a real TLS connection. */
async function openPeer({ port, key }: Ticket) {
  const peer = tls.connect({
    ...psk,
    host: ipv4,
    port,
    pskCallback: () => ({ identity: "tau-beam-1", psk: Buffer.from(key, "base64url") }),
    checkServerIdentity: () => undefined,
  });
  peer.allowHalfOpen = true;
  try {
    await once(peer, "secureConnect");
    return peer;
  } catch (error) {
    peer.destroy();
    throw error;
  }
}

async function readBytes(chunks: AsyncIterable<Buffer>, reading = () => {}) {
  const bytes: Buffer[] = [];
  for await (const chunk of chunks) {
    if (!bytes.length) reading();
    bytes.push(chunk);
  }
  return Buffer.concat(bytes);
}

function defer<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settled) => (resolve = settled));
  return { promise, resolve };
}

function waitForClose(socket: Socket) {
  return new Promise<void>((resolve, reject) => {
    socket.once("close", () => resolve());
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "ECONNRESET") reject(error);
    });
  });
}

/** Reuse one slab so exercising the wire limit doesn't allocate the entire payload. */
function* filename() {
  const slab = Buffer.alloc(1024 * 1024, 65);
  for (let i = 0; i < 261; i++) yield slab;
}
