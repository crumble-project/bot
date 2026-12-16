import { errorText } from "../shared/errors";
import { accessSync, constants, statSync } from "node:fs";
import { Effect, Exit, Fiber, Semaphore } from "effect";
import type { Scope } from "effect";
import {
  DESKTOP_DISPLAY_ONLY,
  VNC_PORT,
  WORKSPACE_PATH,
  GUEST_AXON,
  PREPARE_SKILLS,
  PROTECT_DEFAULT_SKILLS,
} from "../../workspace-image/guest";
import type {
  ClosableWorkspaces,
  DesktopStream,
  Workspaces,
} from "./workspace";
import {
  DesktopNotConfigured,
  DesktopNotEnabled,
  DesktopNotRunning,
  WorkspaceBootFailed,
  WorkspaceStreamFailed,
  WorkspacesClosed,
} from "./workspace-errors";
import type {
  DesktopOpenError,
  DesktopStartFailed,
  WorkspaceRemoveFailed,
  WorkspaceStartError,
  WorkspaceStopFailed,
  WorkspaceSyncFailed,
  WorkspaceUnreachable,
} from "./workspace-errors";
import { MachineEnv } from "./machine-env";
import type { WorkspaceEnv } from "./workspace-env";
import type {
  MachineProcess,
  MachineSpawn,
  MachineSpawnOptions,
} from "./machine-env";
import type { WorkspaceInterceptor } from "./workspace-proxy";
import { GUEST_ENV } from "./workspace-template";

const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

export type MachineStream = {
  write(data: Uint8Array): Promise<void>;
  end(): Promise<void>;
  output: AsyncIterable<Uint8Array>;
};

export interface WorkspaceMachine {
  readonly image: string;
  readonly isAlive: Effect.Effect<boolean, WorkspaceUnreachable>;
  readonly desktopReady: Effect.Effect<void, DesktopStartFailed>;
  stream(
    command: string,
    args: ReadonlyArray<string>,
  ): Effect.Effect<MachineStream, WorkspaceStreamFailed>;
  // A program with its stdout, stderr, and exit, for `WorkspaceEnv`.
  spawn(
    command: string,
    args: ReadonlyArray<string>,
    options: MachineSpawnOptions,
  ): Effect.Effect<MachineProcess, WorkspaceStreamFailed>;
  readonly sync: Effect.Effect<void, WorkspaceSyncFailed>;
  readonly stop: Effect.Effect<void, WorkspaceStopFailed>;
}

export type GuestFile = {
  path: string;
  content: string | Uint8Array;
  mode?: number;
};

export type GuestCommand = {
  step: string;
  command: string;
  optional?: boolean;
};

export type GuestSetup = {
  files: ReadonlyArray<GuestFile>;
  commands: ReadonlyArray<GuestCommand>;
};

export const NO_GUEST: GuestSetup = { files: [], commands: [] };

export type GuestOps = {
  readonly writeStep: string;
  files(desktop: boolean): Promise<Array<GuestFile>>;
  write(files: ReadonlyArray<GuestFile>): Promise<void>;
  run(command: string): Promise<void>;
  startDesktop(...args: Array<string>): Effect.Effect<void, DesktopStartFailed>;
  readonly concurrency: "unbounded" | 1;
};

export interface WorkspaceMachines {
  readonly kind: string;
  readonly proxyEnv?: Record<string, string> | undefined;
  boot(
    agentId: string,
    image: string,
    desktop: boolean,
    guest?: GuestSetup,
  ): Effect.Effect<WorkspaceMachine, WorkspaceBootFailed | DesktopStartFailed>;
  remove(agentId: string): Effect.Effect<void, WorkspaceRemoveFailed>;
}

export type WorkspaceSize = { cpus: number; memoryMib: number };

export type MachineWorkspacesOptions = {
  idleTimeoutMs?: number;
  desktopImage?: string;
  wantsDesktop?: (agentId: string) => boolean;
  guest?: (agentId: string) => Promise<GuestSetup>;
  intercept?: (agentId: string) => WorkspaceInterceptor;
};

export type WorkspaceBackendOptions = Omit<
  MachineWorkspacesOptions,
  "desktopImage"
> & {
  size: () => WorkspaceSize;
  dataDir: string;
  templateCacheDir: string;
  namePrefix: string;
};

export function assertAgentId(agentId: string) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(agentId)) {
    throw new Error(`Invalid agent id: ${agentId}`);
  }
}

export function machineName(namePrefix: string, agentId: string) {
  assertAgentId(agentId);

  return `${namePrefix}-${agentId}`;
}

export const bootStep = <A>(step: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new WorkspaceBootFailed({
        message: `${step} failed: ${errorText(cause)}`,
        cause,
      }),
  });

export const ALLOW_OVERCOMMIT = "echo 1 > /proc/sys/vm/overcommit_memory";

const allowOvercommit = (
  agentId: string,
  run: (command: string) => Promise<void>,
) =>
  bootStep("Allowing memory overcommit", () => run(ALLOW_OVERCOMMIT)).pipe(
    Effect.catch((error) => Effect.logWarning(error.message, agentId)),
  );

export const prepareGuest = Effect.fn("prepareGuest")(function* (
  agentId: string,
  ops: GuestOps,
  setup: GuestSetup,
  desktop: boolean,
) {
  yield* Effect.all(
    [
      bootStep(ops.writeStep, async () =>
        ops.write([...(await ops.files(desktop)), ...setup.files]),
      ),
      allowOvercommit(agentId, (command) => ops.run(command)),
    ],
    { concurrency: ops.concurrency },
  );

  yield* bootStep("Preparing persistent own skills", () =>
    ops.run(PREPARE_SKILLS),
  );

  for (const { step, command, optional } of setup.commands) {
    const run = bootStep(step, () => ops.run(command));

    yield* optional
      ? run.pipe(
          Effect.catch((error) => Effect.logWarning(error.message, agentId)),
        )
      : run;
  }

  yield* bootStep("Protecting default skills", () =>
    ops.run(PROTECT_DEFAULT_SKILLS),
  );

  if (desktop) {
    yield* ops.startDesktop(DESKTOP_DISPLAY_ONLY);
  }
});

export const untilBooted = <A, E>(
  acquire: Effect.Effect<A, E>,
  release: (resource: A) => Promise<void>,
): Effect.Effect<A, E, Scope.Scope> =>
  Effect.acquireRelease(acquire, (resource, exit) =>
    Exit.isFailure(exit)
      ? Effect.promise(() => release(resource))
      : Effect.void,
  );

export const logFailure =
  (label: string, agentId: string) =>
  <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.asVoid,
      Effect.catchCause((cause) => Effect.logError(label, agentId, cause)),
    );

export function axonGuestPath(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const configured = env["CRUMBLE_AXON_GUEST_BIN"]?.trim();

  if (!configured) {
    return undefined;
  }

  try {
    accessSync(configured, constants.R_OK);

    return statSync(configured).isFile() ? configured : undefined;
  } catch {
    return undefined;
  }
}

export function axonGuestCommand(env: Record<string, string>) {
  return {
    command: "sh",
    args: [
      "-c",
      'cd "$0" && exec env -i "$@"',
      WORKSPACE_PATH,
      ...Object.entries(env).map(([key, value]) => `${key}=${value}`),
      GUEST_AXON,
      "guest",
    ],
  };
}

// Releases once the output ends or fails, or at once when the reader stops
// early: a process that exited can leave descendants holding its pipes, and a
// read still pending on them must not keep the machine awake. The source is
// closed after that read settles.
export function releasing<A>(
  output: AsyncIterable<A>,
  release: () => void,
): AsyncIterable<A> {
  const source = output[Symbol.asyncIterator]();
  const iterator: AsyncIterator<A> = {
    next: async () => {
      try {
        const step = await source.next();

        if (step.done) {
          release();
        }

        return step;
      } catch (error) {
        release();
        throw error;
      }
    },
    return: async () => {
      release();
      void source.return?.().catch(() => undefined);

      return { done: true, value: undefined };
    },
  };

  return { [Symbol.asyncIterator]: () => iterator };
}

type Running = {
  machine: WorkspaceMachine;
  desktopReady: Fiber.Fiber<void, DesktopStartFailed>;
};

class Workspace {
  readonly env: MachineEnv;
  running: Running | undefined;
  private holds = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly lock = Semaphore.makeUnsafe(1);

  constructor(
    private readonly owner: MachineWorkspaces,
    readonly agentId: string,
    private readonly idleTimeoutMs: number,
  ) {
    this.env = this.envWith(undefined);
  }

  envWith(shellEnv: Record<string, string> | undefined) {
    return new MachineEnv({
      id: `${this.owner.kind}:${this.agentId}`,
      cwd: WORKSPACE_PATH,
      home: GUEST_ENV.HOME,
      spawn: this.spawn,
      shellEnv,
    });
  }

  private exclusive<A, E>(task: Effect.Effect<A, E>) {
    return Semaphore.withPermit(this.lock, Effect.uninterruptible(task));
  }

  private readonly start = Effect.fn("Workspace.start")(function* (
    this: Workspace,
    displayOnly: boolean,
  ) {
    const running = yield* this.exclusive(this.boot());

    if (displayOnly) {
      return running;
    }

    yield* Fiber.join(running.desktopReady).pipe(
      Effect.onError(() =>
        this.exclusive(
          Effect.suspend(() =>
            this.running === running ? this.teardown() : Effect.void,
          ),
        ).pipe(
          logFailure("Stopping a workspace whose desktop failed", this.agentId),
        ),
      ),
    );

    return running;
  });

  private readonly boot = Effect.fn("Workspace.boot")(function* (
    this: Workspace,
  ) {
    const image = this.owner.imageFor(this.agentId);

    const desktop = this.owner.desktopImageName();

    if (
      this.running &&
      (this.running.machine.image === image ||
        (image !== desktop && this.running.machine.image !== desktop)) &&
      (yield* this.running.machine.isAlive)
    ) {
      return this.running;
    }

    if (this.running) {
      yield* this.teardown();
    }

    const booted = yield* this.owner.boot(this.agentId, image);

    this.running = booted;
    this.armIdleTimer();

    return booted;
  });

  // Boots the machine when needed and holds it awake until the process ends.
  // Rejects with the tagged error of the boot, or `WorkspaceStreamFailed`
  // when the program did not start.
  private readonly spawn: MachineSpawn = async (command, args, options) => {
    const release = this.hold();

    try {
      const process = await Effect.runPromise(
        this.start(false).pipe(
          Effect.flatMap((running) =>
            running.machine.spawn(command, args, options),
          ),
        ),
      );

      return {
        pid: process.pid,
        write: (data) => process.write(data),
        end: () => process.end(),
        kill: () => process.kill(),
        events: releasing(process.events, release),
      };
    } catch (error) {
      release();
      throw error;
    }
  };

  readonly openStream = Effect.fn("Workspace.openStream")(function* (
    this: Workspace,
    command: string,
    args: ReadonlyArray<string>,
  ): Effect.fn.Return<MachineStream, WorkspaceStreamFailed> {
    const release = this.hold();

    const stream = yield* this.start(false).pipe(
      Effect.mapError(
        (error) =>
          new WorkspaceStreamFailed({ message: error.message, cause: error }),
      ),
      Effect.flatMap((running) => running.machine.stream(command, args)),
      Effect.onError(() => Effect.sync(release)),
    );

    return {
      write: (data) => stream.write(data),
      end: () => stream.end(),
      output: releasing(stream.output, release),
    } satisfies MachineStream;
  });

  sync() {
    return this.exclusive(
      Effect.suspend(() => this.running?.machine.sync ?? Effect.void),
    );
  }

  stop(force: boolean) {
    return Effect.suspend(() => {
      clearTimeout(this.idleTimer);

      return this.exclusive(
        Effect.suspend(() => {
          if (!this.running || (!force && this.holds > 0)) {
            return Effect.void;
          }

          return this.teardown();
        }),
      );
    });
  }

  hold() {
    this.holds += 1;
    clearTimeout(this.idleTimer);

    let released = false;

    return () => {
      if (released) {
        return;
      }

      released = true;
      this.holds -= 1;
      this.armIdleTimer();
    };
  }

  private readonly desktopImage = Effect.fn("Workspace.desktopImage")(
    function* (this: Workspace) {
      const desktopImage = this.owner.desktopImageName();

      if (desktopImage === undefined) {
        return yield* new DesktopNotConfigured({
          message: "This server has no bot desktop image",
        });
      }

      if (this.owner.imageFor(this.agentId) !== desktopImage) {
        return yield* new DesktopNotEnabled({
          message: "The configured workspace image has no desktop",
        });
      }

      return desktopImage;
    },
  );

  startDesktop(): Effect.Effect<void, DesktopOpenError> {
    return this.desktopImage().pipe(Effect.andThen(this.start(true)));
  }

  readonly openDesktop = Effect.fn("Workspace.openDesktop")(function* (
    this: Workspace,
    passive: boolean,
  ): Effect.fn.Return<DesktopStream, DesktopOpenError> {
    const desktopImage = yield* this.desktopImage();

    if (passive) {
      return yield* this.connectDesktop(
        desktopImage,
        this.runningDesktop(desktopImage),
        () => {},
      );
    }

    const release = this.hold();

    return yield* this.connectDesktop(
      desktopImage,
      this.start(true),
      release,
    ).pipe(Effect.onError(() => Effect.sync(release)));
  });

  desktopRunning() {
    const desktopImage = this.owner.desktopImageName();

    return (
      desktopImage !== undefined && this.running?.machine.image === desktopImage
    );
  }

  private runningDesktop(desktopImage: string) {
    return Effect.suspend(() => {
      const running = this.running;

      return running?.machine.image === desktopImage
        ? Effect.succeed(running)
        : Effect.fail(
            new DesktopNotRunning({
              message: "The bot desktop is not running",
            }),
          );
    });
  }

  private readonly connectDesktop = Effect.fn("Workspace.connectDesktop")(
    function* (
      this: Workspace,
      desktopImage: string,
      machine: Effect.Effect<Running, DesktopOpenError>,
      release: () => void,
    ) {
      const running = yield* machine;

      if (running.machine.image !== desktopImage) {
        return yield* new DesktopNotEnabled({
          message: "The running workspace image has no desktop",
        });
      }

      const stream = yield* running.machine.stream("socat", [
        "-",
        `TCP:127.0.0.1:${VNC_PORT}`,
      ]);

      let writes = Promise.resolve();

      return {
        write: (data) => (writes = writes.then(() => stream.write(data))),
        output: stream.output,
        close: async () => {
          release();
          await stream.end().catch(() => {});
        },
      } satisfies DesktopStream;
    },
  );

  private armIdleTimer() {
    clearTimeout(this.idleTimer);

    if (!this.running || this.holds > 0) {
      return;
    }

    this.idleTimer = setTimeout(
      () =>
        void Effect.runFork(
          this.stop(false).pipe(
            logFailure("Workspace idle stop failed", this.agentId),
          ),
        ),
      this.idleTimeoutMs,
    );
    this.idleTimer.unref();
  }

  private readonly teardown = Effect.fn("Workspace.teardown")(function* (
    this: Workspace,
  ) {
    const running = this.running;

    this.running = undefined;

    if (!running) {
      return;
    }

    yield* running.machine.stop;
  });
}

export class MachineWorkspaces implements Workspaces {
  private readonly workspaces = new Map<string, Workspace>();
  private readonly idleTimeoutMs: number;
  private readonly desktopImage: string | undefined;
  private readonly wantsDesktop: (agentId: string) => boolean;
  private readonly guest:
    | ((agentId: string) => Promise<GuestSetup>)
    | undefined;
  private closed = false;

  constructor(
    private readonly machines: WorkspaceMachines,
    private readonly image: string,
    options: MachineWorkspacesOptions = {},
  ) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.desktopImage = options.desktopImage;
    this.wantsDesktop = options.wantsDesktop ?? (() => false);
    this.guest = options.guest;
  }

  get kind() {
    return this.machines.kind;
  }

  desktopImageName() {
    return this.desktopImage;
  }

  get desktop() {
    return this.desktopImage !== undefined;
  }

  imageFor(agentId: string) {
    return this.desktopImage && this.wantsDesktop(agentId)
      ? this.desktopImage
      : this.image;
  }

  openDesktop(agentId: string, options: { passive?: boolean } = {}) {
    return Effect.suspend(() =>
      this.workspace(agentId).openDesktop(options.passive === true),
    );
  }

  running(agentId: string) {
    return this.workspaces.get(agentId)?.running !== undefined;
  }

  desktopRunning(agentId: string) {
    return this.workspaces.get(agentId)?.desktopRunning() ?? false;
  }

  outdated() {
    return [...this.workspaces.values()].flatMap((workspace) =>
      workspace.running &&
      workspace.running.machine.image !== this.imageFor(workspace.agentId)
        ? [workspace.agentId]
        : [],
    );
  }

  startDesktop(agentId: string) {
    return Effect.suspend(() => this.workspace(agentId).startDesktop());
  }

  keepAwake(agentId: string) {
    return this.workspace(agentId).hold();
  }

  env(agentId: string, shellEnv?: Record<string, string>): WorkspaceEnv {
    const workspace = this.workspace(agentId);

    return shellEnv && Object.keys(shellEnv).length
      ? workspace.envWith({ ...this.machines.proxyEnv, ...shellEnv })
      : workspace.env;
  }

  axonGuest(agentId: string, shellEnv: Record<string, string> = {}) {
    return Effect.suspend(() => {
      if (!axonGuestPath()) {
        return Effect.fail(
          new WorkspaceStreamFailed({
            message:
              "The Axon guest is not provisioned; set CRUMBLE_AXON_GUEST_BIN",
            cause: undefined,
          }),
        );
      }

      const { command, args } = axonGuestCommand({
        ...GUEST_ENV,
        ...this.machines.proxyEnv,
        ...shellEnv,
      });

      return this.workspace(agentId).openStream(command, args);
    });
  }

  restart(agentId: string) {
    return Effect.suspend(
      () => this.workspaces.get(agentId)?.stop(true) ?? Effect.void,
    );
  }

  readonly remove = Effect.fn("MachineWorkspaces.remove")(function* (
    this: MachineWorkspaces,
    agentId: string,
  ) {
    yield* Effect.suspend(
      () => this.workspaces.get(agentId)?.stop(true) ?? Effect.void,
    ).pipe(logFailure("Stopping a removed workspace", agentId));

    this.workspaces.delete(agentId);
    yield* this.machines.remove(agentId);
  });

  sync(agentId: string) {
    return Effect.suspend(
      () => this.workspaces.get(agentId)?.sync() ?? Effect.void,
    );
  }

  readonly close = Effect.fn("MachineWorkspaces.close")(function* (
    this: MachineWorkspaces,
  ): Effect.fn.Return<void, WorkspaceStopFailed> {
    this.closed = true;

    const exits = yield* Effect.forEach(
      [...this.workspaces.values()],
      (workspace) => Effect.exit(workspace.stop(true)),
      { concurrency: "unbounded" },
    );

    const failed = exits.find(Exit.isFailure);

    if (failed) {
      return yield* Effect.failCause(failed.cause);
    }
  });

  readonly boot = Effect.fn("MachineWorkspaces.boot")(function* (
    this: MachineWorkspaces,
    agentId: string,
    image: string,
  ): Effect.fn.Return<Running, WorkspaceStartError> {
    if (this.closed) {
      return yield* new WorkspacesClosed({
        message: "The account's workspaces are closed",
      });
    }

    const guest = this.guest;

    const setup = guest
      ? yield* bootStep("Reading the bot's credential authority", () =>
          guest(agentId),
        )
      : NO_GUEST;

    const machine = yield* this.machines.boot(
      agentId,
      image,
      image === this.desktopImage,
      setup,
    );

    const desktopReady = yield* Effect.forkDetach(machine.desktopReady);

    return { machine, desktopReady };
  });

  private workspace(agentId: string) {
    assertAgentId(agentId);

    let workspace = this.workspaces.get(agentId);

    if (!workspace) {
      workspace = new Workspace(this, agentId, this.idleTimeoutMs);
      this.workspaces.set(agentId, workspace);
    }

    return workspace;
  }
}

export const acquireWorkspaces = (
  make: () => ClosableWorkspaces | undefined,
): Effect.Effect<ClosableWorkspaces | undefined, never, Scope.Scope> =>
  Effect.acquireRelease(Effect.sync(make), (workspaces) =>
    workspaces ? Effect.orDie(workspaces.close()) : Effect.void,
  );
