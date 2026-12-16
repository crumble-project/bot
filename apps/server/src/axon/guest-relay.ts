import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const BRIDGE_PATH = path.join(import.meta.dir, "guest-bridge.ts");

const MAX_TOKEN_LINE = 256;

export type GuestStream = {
  write(data: Uint8Array): Promise<void>;
  end(): Promise<void>;
  output: AsyncIterable<Uint8Array>;
};

export type OpenGuest = (agentId: string) => Promise<GuestStream>;

export interface GuestRelay {
  grant(agentId: string): { command: Array<string>; revoke(): void };
  close(): Promise<void>;
}

type Grant = { agentId: string; sockets: Set<net.Socket> };

export async function startGuestRelay(open: OpenGuest): Promise<GuestRelay> {
  const dir = await mkdtemp(path.join(tmpdir(), "crumble-axon-guest-"));
  await chmod(dir, 0o700);

  const socketPath = path.join(dir, "guest.sock");
  const grants = new Map<string, Grant>();
  const sockets = new Set<net.Socket>();

  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    serveConnection(socket, grants, open);
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }

  return {
    grant(agentId) {
      const token = randomBytes(32).toString("hex");
      const grant: Grant = { agentId, sockets: new Set() };

      grants.set(token, grant);

      return {
        command: [process.execPath, BRIDGE_PATH, socketPath, token],
        revoke() {
          grants.delete(token);
          for (const socket of grant.sockets) {
            socket.destroy();
          }
        },
      };
    },
    async close() {
      grants.clear();
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise((resolve) => {
        server.close(resolve);
      });
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function serveConnection(
  socket: net.Socket,
  grants: Map<string, Grant>,
  open: OpenGuest,
) {
  let pending = Buffer.alloc(0);

  const onFirstData = (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);

    const newline = pending.indexOf(10);

    if (newline < 0) {
      if (pending.length > MAX_TOKEN_LINE) {
        socket.destroy();
      }
      return;
    }

    socket.off("data", onFirstData);
    socket.pause();

    const grant = grants.get(pending.subarray(0, newline).toString());

    if (!grant) {
      return void socket.destroy();
    }

    grant.sockets.add(socket);
    socket.on("close", () => grant.sockets.delete(socket));

    pipeGuest(grant.agentId, socket, open, pending.subarray(newline + 1)).catch(
      () => socket.destroy(),
    );
  };

  socket.on("data", onFirstData);
}

async function pipeGuest(
  agentId: string,
  socket: net.Socket,
  open: OpenGuest,
  rest: Buffer,
) {
  const guest = await open(agentId);

  let writes = Promise.resolve();
  let ended = false;

  const enqueue = (write: () => Promise<void>) => {
    writes = writes.then(write).catch(() => void socket.destroy());

    return writes;
  };

  const end = () => {
    if (!ended) {
      ended = true;
      void enqueue(() => guest.end());
    }
  };

  if (rest.length) {
    void enqueue(() => guest.write(rest));
  }

  socket.on("data", (data: Buffer) => {
    socket.pause();
    void enqueue(() => guest.write(data)).then(() => {
      if (!socket.destroyed) {
        socket.resume();
      }
    });
  });
  socket.on("end", end);
  socket.on("close", end);

  if (socket.destroyed) {
    end();
  } else {
    socket.resume();
  }

  for await (const data of guest.output) {
    if (socket.destroyed) {
      continue;
    }
    if (!socket.write(data)) {
      await Promise.race([once(socket, "drain"), once(socket, "close")]);
    }
  }

  socket.end();
}
