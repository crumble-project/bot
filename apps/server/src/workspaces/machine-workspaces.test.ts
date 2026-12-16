import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Deferred, Effect } from "effect";
import { GUEST_AXON, WORKSPACE_PATH } from "../../workspace-image/guest";
import {
  MachineWorkspaces,
  axonGuestCommand,
  prepareGuest,
  type GuestOps,
  type WorkspaceMachine,
  type WorkspaceMachines,
} from "./machine-workspaces";
import { DesktopStartFailed, WorkspaceStreamFailed } from "./workspace-errors";

const BASE = "base";
const DESKTOP = "desktop";

function fakeMachines(fail?: "desktop" | "stream") {
  const booted: string[] = [];
  const removed: string[] = [];
  const stopped: string[] = [];
  const streams: string[][] = [];
  const stopping = Deferred.makeUnsafe<void>();

  const machine = (image: string): WorkspaceMachine => ({
    image,
    isAlive: Effect.succeed(true),
    desktopReady: Effect.void,
    stream: (command, args) => {
      streams.push([command, ...args]);

      return fail === "stream"
        ? Effect.fail(
            new WorkspaceStreamFailed({
              message: `${command} did not start`,
              cause: "no socat",
            }),
          )
        : Effect.succeed({
            write: async () => undefined,
            end: async () => undefined,
            output: (async function* () {})(),
          });
    },
    sync: Effect.void,
    stop: Effect.sync(() => void stopped.push(image)).pipe(
      Effect.andThen(Deferred.succeed(stopping, undefined)),
    ),
  });

  const machines: WorkspaceMachines = {
    kind: "fake",
    boot: (_agentId, image) =>
      Effect.gen(function* () {
        booted.push(image);

        if (fail === "desktop" && image === DESKTOP)
          return yield* new DesktopStartFailed({
            message: "The bot desktop did not start: Xvnc died",
            cause: "Xvnc died",
          });

        return machine(image);
      }),
    remove: (agentId) =>
      Effect.sync(() => {
        removed.push(`${agentId} after ${stopped.length} stops`);
      }),
  };

  return { machines, booted, stopped, stopping, removed, streams };
}

const failureOf = <A, E extends { _tag: string }>(
  effect: Effect.Effect<A, E>,
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.flip,
      Effect.map((error) => error._tag),
    ),
  );

test("removing a workspace stops its running machine, then deletes it, also when no machine ever ran", async () => {
  const { machines, removed } = fakeMachines();

  const workspaces = new MachineWorkspaces(machines, BASE, {
    desktopImage: DESKTOP,
    wantsDesktop: () => true,
  });

  await Effect.runPromise(workspaces.startDesktop("bot"));
  await Effect.runPromise(workspaces.remove("bot"));
  await Effect.runPromise(workspaces.remove("idle"));

  expect(removed).toEqual(["bot after 1 stops", "idle after 1 stops"]);
  await Effect.runPromise(workspaces.close());
});

test("a server without a desktop image names that, without booting", async () => {
  const { machines, booted } = fakeMachines();
  const workspaces = new MachineWorkspaces(machines, BASE);

  expect(await failureOf(workspaces.openDesktop("bot"))).toBe(
    "DesktopNotConfigured",
  );
  expect(booted).toEqual([]);
});

test("a bot without the desktop tool gets no bot desktop, without booting", async () => {
  const { machines, booted } = fakeMachines();

  const workspaces = new MachineWorkspaces(machines, BASE, {
    desktopImage: DESKTOP,
  });

  expect(await failureOf(workspaces.openDesktop("bot"))).toBe(
    "DesktopNotEnabled",
  );
  expect(booted).toEqual([]);
});

test("a desktop that does not start fails the open, and the next open boots again", async () => {
  const { machines, booted } = fakeMachines("desktop");

  const workspaces = new MachineWorkspaces(machines, BASE, {
    desktopImage: DESKTOP,
    wantsDesktop: () => true,
  });

  expect(await failureOf(workspaces.openDesktop("bot"))).toBe(
    "DesktopStartFailed",
  );
  expect(await failureOf(workspaces.startDesktop("bot"))).toBe(
    "DesktopStartFailed",
  );
  expect(booted).toEqual([DESKTOP, DESKTOP]);
});

test("a VNC stream that does not open releases the machine for its idle stop", async () => {
  const { machines, stopped, stopping } = fakeMachines("stream");

  const workspaces = new MachineWorkspaces(machines, BASE, {
    desktopImage: DESKTOP,
    wantsDesktop: () => true,
    idleTimeoutMs: 0,
  });

  expect(await failureOf(workspaces.openDesktop("bot"))).toBe(
    "WorkspaceStreamFailed",
  );
  await Effect.runPromise(Deferred.await(stopping));
  expect(stopped).toEqual([DESKTOP]);
  await Effect.runPromise(workspaces.close());
});

test("a passive viewer watches a running bot desktop without booting or holding it, and so does a running check", async () => {
  const { machines, booted, stopped, stopping } = fakeMachines();

  const workspaces = new MachineWorkspaces(machines, BASE, {
    desktopImage: DESKTOP,
    wantsDesktop: () => true,
    idleTimeoutMs: 0,
  });

  const passive = workspaces.openDesktop("bot", { passive: true });

  expect(await failureOf(passive)).toBe("DesktopNotRunning");
  expect(workspaces.running("bot")).toBe(false);
  expect(booted).toEqual([]);

  const release = workspaces.keepAwake("bot");

  await Effect.runPromise(workspaces.startDesktop("bot"));
  expect(workspaces.desktopRunning("bot")).toBe(true);
  expect(workspaces.running("bot")).toBe(true);

  const stream = await Effect.runPromise(passive);

  release();
  await Effect.runPromise(Deferred.await(stopping));
  expect(stopped).toEqual([DESKTOP]);
  expect(booted).toEqual([DESKTOP]);
  expect(workspaces.desktopRunning("bot")).toBe(false);
  expect(workspaces.running("bot")).toBe(false);
  await stream.close();
  await Effect.runPromise(workspaces.close());
});

test("closed workspaces boot nothing more", async () => {
  const { machines, booted } = fakeMachines();

  const workspaces = new MachineWorkspaces(machines, BASE, {
    desktopImage: DESKTOP,
    wantsDesktop: () => true,
  });

  await Effect.runPromise(workspaces.close());
  expect(await failureOf(workspaces.startDesktop("bot"))).toBe(
    "WorkspacesClosed",
  );
  expect(booted).toEqual([]);
});

describe("the Axon guest", () => {
  const withGuestBin = async <A>(run: () => Promise<A>) => {
    const dir = await mkdtemp(path.join(tmpdir(), "axon-guest-bin-"));
    const bin = path.join(dir, "axon");
    await writeFile(bin, "");
    process.env["CRUMBLE_AXON_GUEST_BIN"] = bin;

    try {
      return await run();
    } finally {
      delete process.env["CRUMBLE_AXON_GUEST_BIN"];
      await rm(dir, { recursive: true, force: true });
    }
  };

  test("the command runs the guest in the workspace with only the given environment", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "axon-guest-command-"));
    await writeFile(path.join(dir, "guest"), "pwd\nenv\n");
    process.env["CRUMBLE_TEST_CANARY"] = "leaked";

    try {
      const { command, args } = axonGuestCommand({
        PATH: "/usr/bin:/bin",
        TOKEN: "two words; $(not run)",
      });
      const local = args.map((arg) =>
        arg === WORKSPACE_PATH ? dir : arg === GUEST_AXON ? "/bin/sh" : arg,
      );
      const output = Bun.spawnSync([command, ...local]).stdout.toString();

      expect(output.split("\n")[0]).toBe(await realpath(dir));
      expect(output).toContain("TOKEN=two words; $(not run)");
      expect(output).not.toContain("CRUMBLE_TEST_CANARY");
    } finally {
      delete process.env["CRUMBLE_TEST_CANARY"];
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an unprovisioned guest binary fails without booting", async () => {
    const { machines, booted } = fakeMachines();
    const workspaces = new MachineWorkspaces(machines, BASE);

    expect(await failureOf(workspaces.axonGuest("bot"))).toBe(
      "WorkspaceStreamFailed",
    );
    expect(booted).toEqual([]);
  });

  test("a guest stream boots the workspace and holds it awake until its output ends", async () => {
    const { machines, booted, streams, stopped, stopping } = fakeMachines();
    const workspaces = new MachineWorkspaces(machines, BASE, {
      idleTimeoutMs: 0,
    });

    const stream = await withGuestBin(() =>
      Effect.runPromise(workspaces.axonGuest("bot", { TOKEN: "placeholder" })),
    );

    expect(booted).toEqual([BASE]);
    expect(streams[0]?.[0]).toBe("sh");
    expect(streams[0]).toContain("TOKEN=placeholder");
    expect(streams[0]?.slice(-2)).toEqual([GUEST_AXON, "guest"]);

    await Bun.sleep(10);
    expect(stopped).toEqual([]);

    for await (const _ of stream.output) {
      continue;
    }

    await Effect.runPromise(Deferred.await(stopping));
    expect(stopped).toEqual([BASE]);
    await Effect.runPromise(workspaces.close());
  });
});

describe("preparing the guest", () => {
  const ops = (ran: Array<string>): GuestOps => ({
    writeStep: "Writing files",
    files: async () => [],
    write: async () => undefined,
    run: async (command) => {
      ran.push(command);

      if (command.startsWith("fail")) throw new Error("exit 1");
    },
    startDesktop: () => Effect.void,
    concurrency: 1,
  });

  const setup = (optional: boolean) => ({
    files: [],
    commands: [
      { step: "Installing packages", command: "fail-packages", optional },
      { step: "After", command: "after" },
    ],
  });

  test("a failed optional step lets the boot go on", async () => {
    const ran: Array<string> = [];

    await Effect.runPromise(prepareGuest("bot", ops(ran), setup(true), false));

    expect(ran).toContain("after");
  });

  test("a failed required step fails the boot", async () => {
    expect(
      await failureOf(prepareGuest("bot", ops([]), setup(false), false)),
    ).toBe("WorkspaceBootFailed");
  });
});
