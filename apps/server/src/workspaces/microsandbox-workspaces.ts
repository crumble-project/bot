import { errorText } from "../shared/errors";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Effect } from "effect";
import {
  Sandbox,
  SandboxNotFoundError,
  Volume,
  VolumeNotFoundError,
} from "microsandbox";
import type { MountBuilder, NetworkBuilder, SandboxHandle } from "microsandbox";
import { z } from "zod";
import {
  DESKTOP_START,
  GUEST_AXON,
  TEMPLATE_SOURCE,
  WORKSPACE_PATH,
} from "../../workspace-image/guest";
import {
  MachineWorkspaces,
  NO_GUEST,
  axonGuestPath,
  bootStep,
  machineName,
  prepareGuest,
  untilBooted,
} from "./machine-workspaces";
import type {
  GuestFile,
  GuestOps,
  GuestSetup,
  MachineStream,
  MachineWorkspacesOptions,
  WorkspaceBackendOptions,
  WorkspaceMachine,
  WorkspaceSize,
  WorkspaceMachines,
} from "./machine-workspaces";
import type {
  MachineEvent,
  MachineProcess,
  MachineSpawnOptions,
} from "./machine-env";
import {
  TCP_THROUGH_PROXY,
  TCP_THROUGH_PROXY_VERSION,
} from "./microsandbox-network";
import { bundledTemplate, prebuiltTemplate } from "./template-builder";
import type { TemplateSource } from "./template-builder";
import {
  DesktopStartFailed,
  WorkspaceRemoveFailed,
  WorkspaceStopFailed,
  WorkspaceStreamFailed,
  WorkspaceSyncFailed,
} from "./workspace-errors";
import { startWorkspaceProxy } from "./workspace-proxy";
import type { WorkspaceInterceptor, WorkspaceProxy } from "./workspace-proxy";
import {
  GUEST_ENV,
  awaitGuest,
  createRootDisk,
  removeRootDisk,
  rootDiskPath,
} from "./workspace-template";

const DISK_MIB = 64 * 1024;

const MACHINE_SUFFIX = ".nixos";

export const TEMPLATE_BUILDER = "crumble.template-builder";

export type MicrosandboxWorkspacesOptions = Omit<
  MachineWorkspacesOptions,
  "desktopImage"
> &
  Pick<WorkspaceBackendOptions, "size" | "namePrefix" | "dataDir">;

export type MicrosandboxBackendOptions = MicrosandboxWorkspacesOptions &
  Pick<WorkspaceBackendOptions, "templateCacheDir">;

export function microsandboxWorkspacesFromEnv(
  env: Record<string, string | undefined>,
  options: MicrosandboxBackendOptions,
) {
  if (env["CRUMBLE_WORKSPACES"] !== "1") {
    return undefined;
  }

  const prebuilt = env["CRUMBLE_WORKSPACE_TEMPLATE"]?.trim();

  const template = prebuilt
    ? prebuiltTemplate(prebuilt)
    : bundledTemplate({
        source: TEMPLATE_SOURCE,
        cacheDir: options.templateCacheDir,
        builderName: TEMPLATE_BUILDER,
        log: (message) => Effect.runFork(Effect.logInfo(message)),
      });

  const { templateCacheDir: _templateCacheDir, ...rest } = options;

  return new MicrosandboxWorkspaces(template, rest);
}

export class MicrosandboxWorkspaces extends MachineWorkspaces {
  private readonly microsandbox: MicrosandboxMachines;

  constructor(
    template: TemplateSource,
    options: MicrosandboxWorkspacesOptions,
  ) {
    const machines = new MicrosandboxMachines(template, options);

    super(machines, template.id, { ...options, desktopImage: template.id });
    this.microsandbox = machines;
  }

  name(agentId: string) {
    return this.microsandbox.name(agentId);
  }
}

class MicrosandboxMachines implements WorkspaceMachines {
  readonly kind = "microsandbox";
  private readonly namePrefix: string;
  private readonly intercept:
    | ((agentId: string) => WorkspaceInterceptor)
    | undefined;
  private readonly size: () => WorkspaceSize;
  private readonly disks: string;

  constructor(
    private readonly template: TemplateSource,
    options: MicrosandboxWorkspacesOptions,
  ) {
    this.size = options.size;
    this.intercept = options.intercept;
    this.namePrefix = options.namePrefix;
    this.disks = path.join(options.dataDir, "workspace-disks");
  }

  private volumeName(agentId: string) {
    return machineName(this.namePrefix, agentId);
  }

  name(agentId: string) {
    return `${this.volumeName(agentId)}${MACHINE_SUFFIX}`;
  }

  readonly boot = Effect.fn("MicrosandboxMachines.boot")(function* (
    this: MicrosandboxMachines,
    agentId: string,
    image: string,
    desktop: boolean,
    guest: GuestSetup = NO_GUEST,
  ) {
    const volume = this.volumeName(agentId);

    yield* bootStep("Opening the workspace volume", () => ensureVolume(volume));

    const intercept = this.intercept?.(agentId);
    const { sandbox, proxy } = yield* this.machine(agentId, image, intercept);

    yield* prepareGuest(agentId, this.ops(sandbox), guest, desktop);

    return new MicrosandboxMachine(sandbox, proxy, image, desktop);
  }, Effect.scoped);

  remove(agentId: string) {
    const volume = this.volumeName(agentId);
    const name = this.name(agentId);

    return Effect.tryPromise({
      try: async () => {
        await removeSandbox(name);
        await removeSandbox(volume);
        await removeRootDisk(rootDiskPath(this.disks, name));
        await removeVolume(volume);
      },
      catch: (cause) =>
        new WorkspaceRemoveFailed({
          message: `Removing the workspace failed: ${errorText(cause)}`,
          cause,
        }),
    });
  }

  private ops(sandbox: Sandbox): GuestOps {
    return {
      writeStep: "Installing the Axon guest",
      files: async () => {
        const axon = axonGuestPath();

        return axon
          ? [{ path: GUEST_AXON, content: await readFile(axon), mode: 0o755 }]
          : [];
      },
      write: (files) => writeFiles(sandbox, files),
      run: (command) => run(sandbox, command),
      startDesktop: (...args) => startDesktop(sandbox, args),
      concurrency: 1,
    };
  }

  private readonly machine = Effect.fn("MicrosandboxMachines.machine")(
    function* (
      this: MicrosandboxMachines,
      agentId: string,
      image: string,
      intercept: WorkspaceInterceptor | undefined,
    ) {
      const name = this.name(agentId);
      const resumed = yield* untilBooted(
        Effect.promise(() => resume(name)),
        stopSandbox,
      );

      const resumedProxy = resumed
        ? yield* this.resumedProxy(resumed, image, intercept)
        : undefined;

      if (resumed && resumedProxy) {
        yield* bootStep("Waiting for the guest", () => ready(resumed));

        return { sandbox: resumed, proxy: resumedProxy };
      }

      return yield* this.create(agentId, image, resumed, intercept);
    },
  );

  private readonly resumedProxy = Effect.fn(
    "MicrosandboxMachines.resumedProxy",
  )(function* (
    this: MicrosandboxMachines,
    sandbox: Sandbox,
    image: string,
    intercept: WorkspaceInterceptor | undefined,
  ) {
    const record = yield* Effect.promise(() => readMachineRecord(sandbox));

    const size = this.size();

    if (
      record?.image !== image ||
      record.network !== TCP_THROUGH_PROXY_VERSION ||
      record.cpus !== size.cpus ||
      record.memoryMib !== size.memoryMib
    ) {
      return;
    }

    return yield* untilBooted(
      Effect.promise(() =>
        startWorkspaceProxy({ intercept, port: record.proxyPort }).catch(
          () => undefined,
        ),
      ),
      closeProxy,
    );
  });

  private readonly create = Effect.fn("MicrosandboxMachines.create")(function* (
    this: MicrosandboxMachines,
    agentId: string,
    image: string,
    resumed: Sandbox | undefined,
    intercept: WorkspaceInterceptor | undefined,
  ) {
    const name = this.name(agentId);
    const volume = this.volumeName(agentId);

    if (resumed) {
      yield* Effect.promise(() => stopSandbox(resumed));
    }

    const template = yield* bootStep("Building the workspace template", () =>
      this.template.built(),
    );

    if (
      yield* bootStep("Stopping the previous machine", () => stopLegacy(volume))
    ) {
      yield* Effect.logWarning(
        `Kept ${agentId}'s previous Debian machine ${volume} stopped; programs installed outside ${WORKSPACE_PATH} remain on it`,
      );
    }

    const size = this.size();

    const proxy = yield* untilBooted(
      bootStep("Starting the workspace proxy", () =>
        startWorkspaceProxy({ intercept }),
      ),
      closeProxy,
    );

    const disk = rootDiskPath(this.disks, name);

    yield* bootStep("Preparing the root disk", () =>
      createRootDisk(template, disk),
    );

    const sandbox = yield* untilBooted(
      bootStep("Creating the sandbox", () =>
        Sandbox.builder(name)
          .image(disk)
          .init("auto")
          .envs(GUEST_ENV)
          .workdir(WORKSPACE_PATH)
          .cpus(size.cpus)
          .memory(size.memoryMib)
          .volume(WORKSPACE_PATH, (mount: InstanceType<typeof MountBuilder>) =>
            mount.named(volume),
          )
          .proxy((outbound) => outbound.httpConnect(proxy.address))
          .network((network: InstanceType<typeof NetworkBuilder>) =>
            network.policy(TCP_THROUGH_PROXY),
          )
          .replace()
          .create(),
      ),
      stopSandbox,
    );

    yield* bootStep("Waiting for the guest", () => ready(sandbox));

    const machineRecord: MachineRecord = {
      image,
      proxyPort: Number(proxy.address.split(":")[1]),
      network: TCP_THROUGH_PROXY_VERSION,
      ...size,
    };

    yield* bootStep("Recording the machine's image", async () => {
      await sandbox.fs().write(MACHINE_FILE, JSON.stringify(machineRecord));
      await flush(sandbox);
    });

    return { sandbox, proxy };
  });
}

class MicrosandboxMachine implements WorkspaceMachine {
  constructor(
    private readonly sandbox: Sandbox,
    private readonly proxy: WorkspaceProxy,
    readonly image: string,
    private readonly desktop: boolean,
  ) {}

  get desktopReady() {
    return this.desktop ? startDesktop(this.sandbox, []) : Effect.void;
  }

  get isAlive() {
    return Effect.promise(() => this.alive());
  }

  stream(command: string, args: ReadonlyArray<string>) {
    return this.spawn(command, args, {}).pipe(
      Effect.map((process): MachineStream => ({
        write: (data) => process.write(data),
        end: () => process.end(),
        output: stdout(process.events),
      })),
    );
  }

  spawn(
    command: string,
    args: ReadonlyArray<string>,
    options: MachineSpawnOptions,
  ) {
    return Effect.tryPromise({
      try: () => this.open(command, args, options),
      catch: (cause) =>
        new WorkspaceStreamFailed({
          message: `${command} did not start: ${errorText(cause)}`,
          cause,
        }),
    });
  }

  get sync() {
    return Effect.tryPromise({
      try: () => flush(this.sandbox),
      catch: (cause) =>
        new WorkspaceSyncFailed({
          message: `Syncing the workspace failed: ${errorText(cause)}`,
          cause,
        }),
    });
  }

  get stop() {
    return Effect.tryPromise({
      try: async () => {
        try {
          if (await this.alive()) {
            await flush(this.sandbox);
          }
        } finally {
          await this.sandbox.stop().catch(() => undefined);
          await this.proxy.close();
        }
      },
      catch: (cause) =>
        new WorkspaceStopFailed({
          message: `Stopping the sandbox failed: ${errorText(cause)}`,
          cause,
        }),
    });
  }

  private alive() {
    return this.sandbox.ping().then(
      () => true,
      () => false,
    );
  }

  private async open(
    command: string,
    args: ReadonlyArray<string>,
    { cwd, env }: MachineSpawnOptions,
  ): Promise<MachineProcess> {
    const exec = await this.sandbox.execStreamWith(command, (options) => {
      options.args([...args]).stdinPipe();

      if (cwd !== undefined) {
        options.cwd(cwd);
      }

      return env ? options.envs(env) : options;
    });

    const stdin = await exec.takeStdin();

    if (!stdin) {
      throw new Error(`${command} has no stdin`);
    }

    const first = await exec.recv();
    const pid = first?.kind === "started" ? first.pid : 0;

    async function* events(): AsyncGenerator<MachineEvent> {
      let event = first?.kind === "started" ? await exec.recv() : first;

      for (; event; event = await exec.recv()) {
        if (event.kind !== "started") {
          yield event.kind === "exited"
            ? event
            : { kind: event.kind, data: new Uint8Array(event.data) };
        }
      }
    }

    return {
      pid,
      write: (data) => stdin.write(data),
      end: () => stdin.close(),
      kill: () => exec.kill(),
      events: events(),
    };
  }
}

async function* stdout(events: AsyncIterable<MachineEvent>) {
  for await (const event of events) {
    if (event.kind === "stdout") {
      yield event.data;
    }
  }
}

const ready = (sandbox: Sandbox) =>
  awaitGuest(async (command, args) => {
    const result = await sandbox.exec(command, args);

    return { ok: result.success, stdout: result.stdout() };
  });

const stopSandbox = async (sandbox: Sandbox | undefined) => {
  await sandbox?.stop().catch(() => undefined);
};

const closeProxy = async (proxy: WorkspaceProxy | undefined) => {
  await proxy?.close();
};

const startDesktop = (sandbox: Sandbox, args: ReadonlyArray<string>) =>
  Effect.tryPromise({
    try: () => run(sandbox, [DESKTOP_START, ...args].join(" ")),
    catch: (cause) =>
      new DesktopStartFailed({
        message: `The bot desktop did not start: ${errorText(cause)}`,
        cause,
      }),
  });

async function ensureVolume(name: string) {
  try {
    await Volume.get(name);
  } catch (error) {
    if (!(error instanceof VolumeNotFoundError)) {
      throw error;
    }

    await Volume.builder(name).disk().size(DISK_MIB).create();
  }
}

const MACHINE_FILE = "/etc/crumble-workspace.json";
const STOP_TIMEOUT_MS = 10_000;

const machineRecord = z.object({
  image: z.string(),
  proxyPort: z.number().int(),
  network: z.number().int(),
  cpus: z.number().int(),
  memoryMib: z.number().int(),
});

type MachineRecord = z.infer<typeof machineRecord>;

const stopHandle = async (handle: SandboxHandle) => {
  if (handle.status !== "stopped" && handle.status !== "created") {
    await handle.stopWithTimeout(STOP_TIMEOUT_MS).catch(() => handle.kill());
  }
};

async function stopLegacy(name: string) {
  try {
    await stopHandle(await Sandbox.get(name));

    return true;
  } catch (error) {
    if (error instanceof SandboxNotFoundError) {
      return false;
    }

    throw error;
  }
}

async function removeSandbox(name: string) {
  try {
    await stopHandle(await Sandbox.get(name));
    await Sandbox.remove(name);
  } catch (error) {
    if (!(error instanceof SandboxNotFoundError)) {
      throw error;
    }
  }
}

async function removeVolume(name: string) {
  try {
    await Volume.remove(name);
  } catch (error) {
    if (!(error instanceof VolumeNotFoundError)) {
      throw error;
    }
  }
}

async function resume(name: string): Promise<Sandbox | undefined> {
  try {
    await stopHandle(await Sandbox.get(name));

    return await (await Sandbox.get(name)).start();
  } catch {
    return undefined;
  }
}

async function readMachineRecord(
  sandbox: Sandbox,
): Promise<MachineRecord | undefined> {
  try {
    const text = Buffer.from(await sandbox.fs().read(MACHINE_FILE)).toString(
      "utf8",
    );

    return machineRecord.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}

async function writeFiles(sandbox: Sandbox, files: ReadonlyArray<GuestFile>) {
  for (const { path: file, content, mode } of files) {
    await sandbox.fs().write(file, content);

    if (mode !== undefined) {
      await run(sandbox, `chmod ${mode.toString(8)} ${file}`);
    }
  }
}

async function run(sandbox: Sandbox, command: string) {
  const result = await sandbox.exec("/bin/sh", ["-c", command]);

  if (!result.success) {
    throw new Error(`${command} failed: ${result.stderr() || result.stdout()}`);
  }
}

const flush = (sandbox: Sandbox) => run(sandbox, "sync");
