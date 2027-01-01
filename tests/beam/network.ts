import { Server, Socket } from "node:net";
import type { MockTracker } from "node:test";

// Keep real TCP and TLS, but never let a fixture listen on or dial a non-loopback interface.
export function restrictToLoopback(
  mock: MockTracker,
  reject: (operation: string) => never = (operation) => {
    throw new Error(`Unexpected external work: ${operation}`);
  },
) {
  const listen = Server.prototype.listen;
  const dial = Socket.prototype.connect;
  const loopback = (host: unknown) => host === "127.0.0.1" || host === "::1";
  mock.method(
    Server.prototype,
    "listen",
    function (this: Server, target: unknown, ...args: unknown[]) {
      if (typeof target === "number") {
        const host = typeof args[0] === "string" ? args.shift() : "127.0.0.1";
        if (loopback(host)) return Reflect.apply(listen, this, [target, host, ...args]);
      }
      if (target && typeof target === "object" && "port" in target) {
        const host = "host" in target ? target.host : "127.0.0.1";
        if (loopback(host)) return Reflect.apply(listen, this, [{ ...target, host }, ...args]);
      }
      return reject("listen outside TCP loopback");
    },
  );
  mock.method(Socket.prototype, "connect", function (this: Socket, ...args: unknown[]) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host = first && typeof first === "object" && "host" in first ? first.host : args[1];
    if (!loopback(host)) return reject(`connect ${String(host)}`);
    return Reflect.apply(dial, this, args);
  });
}
