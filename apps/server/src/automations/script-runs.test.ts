import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Context, Deferred, Effect, Exit, Layer, Scope } from "effect";
import { NodeWorkspaceEnv } from "../../test/support/node-workspace-env";
import { Store } from "../../test/support/store";
import { ExecutionError, err, ok } from "../workspaces/workspace-env";
import { until } from "../../test/support/until";
import { BotNotices } from "../bot-ports/bot-notices";
import { Credentials } from "../credentials/credentials";
import { agentInput } from "../contract/agents";
import { scheduleInput, type Schedule } from "../contract/schedules";
import type { ScriptRun } from "./script-run-repository";
import { BotWorkspaces, type Workspaces } from "../workspaces/workspace";
import { WORKSPACE_PATH } from "../../workspace-image/guest";
import { DesktopNotConfigured } from "../workspaces/workspace-errors";
import { ScriptRunRepository } from "./script-run-repository";
import { ScriptRuns, scriptRunRetention } from "./script-runs";
import type { ScriptEvent } from "../event-sources/event-payload";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

class DirectoryWorkspaces implements Workspaces {
  readonly desktop = false;
  readonly calls: Parameters<NodeWorkspaceEnv["exec"]>[] = [];
  readonly environments: { agentId: string; env: Record<string, string> }[] =
    [];
  readonly writes: { path: string; content: string }[] = [];
  active = 0;
  maxActive = 0;
  awake = 0;
  released = 0;

  constructor(readonly dir: string) {}

  env(agentId: string, shellEnv: Record<string, string> = {}) {
    this.environments.push({ agentId, env: shellEnv });
    const env = new NodeWorkspaceEnv({ cwd: this.dir, shellEnv });
    const exec = env.exec.bind(env);

    env.writeFile = async (path, content) => {
      this.writes.push({ path, content: String(content) });

      return ok(undefined);
    };

    env.exec = async (command, options, context) => {
      this.calls.push([command, options, context]);
      this.active++;
      this.maxActive = Math.max(this.maxActive, this.active);

      try {
        return await exec(command, { ...options, cwd: this.dir }, context);
      } finally {
        this.active--;
      }
    };

    return env;
  }

  axonGuest(_agentId: string) {
    return Effect.die("No Axon guest in script run tests");
  }

  sync(_agentId: string) {
    return Effect.void;
  }

  restart(_agentId: string) {
    return Effect.void;
  }

  remove(_agentId: string) {
    return Effect.void;
  }

  openDesktop(_agentId: string) {
    return Effect.fail(
      new DesktopNotConfigured({ message: "No bot desktop in this test" }),
    );
  }

  startDesktop(_agentId: string) {
    return Effect.void;
  }

  running(_agentId: string) {
    return false;
  }

  desktopRunning(_agentId: string) {
    return false;
  }

  outdated() {
    return [];
  }

  keepAwake(_agentId: string) {
    this.awake++;

    return () => {
      this.awake--;
      this.released++;
    };
  }
}

type Notice = { agentId: string; text: string; requestId: string };

function open(
  options: {
    workspaces?: boolean;
    noticeFailure?: boolean;
    create?: (
      run: ScriptRun,
      create: Effect.Effect<void>,
    ) => Effect.Effect<void>;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "crumble-script-runs-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  cleanups.push(() => store.close());

  const agent = store.createAgent(
    agentInput.parse({ name: "Runner", tools: ["coding"] }),
  );

  const workspaces = new DirectoryWorkspaces(dir);
  const scope = store.run(Scope.make());
  const stop = () => store.runtime.runPromise(Scope.close(scope, Exit.void));
  cleanups.push(stop);
  const notices: Notice[] = [];

  store.run(
    BotNotices.use((botNotices) =>
      botNotices.handle((agentId, text, requestId) =>
        options.noticeFailure
          ? Effect.fail(new Error("notice unavailable"))
          : Effect.sync(() => notices.push({ agentId, text, requestId })),
      ),
    ).pipe(Scope.provide(scope)),
  );

  const repository = store.run(ScriptRunRepository);

  const context = store.run(
    Layer.buildWithScope(ScriptRuns.layer, scope).pipe(
      Effect.provideService(
        BotWorkspaces,
        options.workspaces === false ? undefined : workspaces,
      ),
      Effect.provideService(ScriptRunRepository, {
        ...repository,
        create: (run) =>
          options.create?.(run, repository.create(run)) ??
          repository.create(run),
      }),
    ),
  );

  const service = Context.get(context, ScriptRuns);

  const task = (command: string, patch: Partial<Schedule> = {}) =>
    store.createSchedule(
      scheduleInput.parse({
        agentId: agent.id,
        name: "Script task",
        kind: "script",
        command,
        runAt: "2099-01-01T00:00:00.000Z",
        notify: false,
        ...patch,
      }),
    );

  const start = (schedule: Schedule, event?: ScriptEvent) =>
    store.runtime.runPromise(service.start(schedule, event));

  const rows = (schedule: Schedule) =>
    store.run(repository.list(schedule.id, { limit: 20 }));

  const finished = async (schedule: Schedule) => {
    await until(
      () =>
        rows(schedule)[0]?.status !== "running" && rows(schedule).length > 0,
    );

    return rows(schedule)[0]!;
  };

  return {
    dir,
    store,
    agent,
    workspaces,
    stop,
    notices,
    service,
    repository,
    task,
    start,
    rows,
    finished,
  };
}

test("a successful no-change check stays in run history without reaching chat", async () => {
  const { task, start, finished, notices, stop } = open();
  const schedule = task("echo CRUMBLE_NO_CHANGE", { notify: true });
  await start(schedule);
  expect(await finished(schedule)).toMatchObject({
    status: "succeeded",
    output: "CRUMBLE_NO_CHANGE\n",
  });
  await stop();
  expect(notices).toEqual([]);
});

test.each([
  "true",
  "echo CRUMBLE_NO_CHANGE; exit 1",
  "echo warning >&2; echo CRUMBLE_NO_CHANGE",
])("the script result reaches chat for %s", async (command) => {
  const { task, start, finished, notices, stop } = open();
  const schedule = task(command, { notify: true });
  await start(schedule);
  const run = await finished(schedule);
  await stop();
  expect(notices[0]?.text).toContain(`Status: ${run.status}`);
});

function leftover(schedule: Schedule, startedAt: string): ScriptRun {
  return {
    id: crypto.randomUUID(),
    scheduleId: schedule.id,
    agentId: schedule.agentId,
    command: schedule.command!,
    status: "running",
    exitCode: null,
    output: "",
    droppedBytes: 0,
    error: null,
    startedAt,
    finishedAt: null,
  };
}

test("exit zero succeeds with combined output and uses workspace options and credentials", async () => {
  const { store, agent, workspaces, task, start, finished } = open();
  await store.runtime.runPromise(
    Credentials.use((credentials) =>
      credentials.save(agent.id, "SCRIPT_TOKEN", {
        hosts: ["example.invalid"],
        secret: { value: "test-only" },
      }),
    ),
  );

  const schedule = task(
    'printf "out:"; printf "%s" "$SCRIPT_TOKEN"; printf ":err" >&2',
  );

  const admitted = await start(schedule);
  expect(admitted.admitted).toBe(true);
  expect(admitted.run?.status).toBe("running");
  const run = await finished(schedule);
  expect(run).toMatchObject({
    status: "succeeded",
    exitCode: 0,
    error: null,
    droppedBytes: 0,
  });
  expect(run.output).toContain(":err");
  expect(run.output.replace(":err", "")).toMatch(
    /^out:crumble-credential-[0-9a-f]{48}$/,
  );
  expect(run.finishedAt).not.toBeNull();
  expect(workspaces.environments[0]?.agentId).toBe(agent.id);
  expect(workspaces.calls[0]?.[1]).toMatchObject({
    cwd: WORKSPACE_PATH,
    timeout: 600,
    window: { maxBytes: 65536, maxLines: 2000 },
  });
  expect(workspaces.awake).toBe(0);
  expect(workspaces.released).toBe(1);
});

test("a nonzero exit fails without retrying", async () => {
  const { workspaces, task, start, finished } = open();
  const schedule = task("printf failed; exit 3");
  await start(schedule);
  expect(await finished(schedule)).toMatchObject({
    status: "failed",
    exitCode: 3,
    output: "failed",
  });
  expect(workspaces.calls).toHaveLength(1);
});

test("a timeout stops a command that would run on", async () => {
  const { workspaces, task, start, finished } = open();
  const schedule = task("printf waiting; sleep 30", { timeoutSeconds: 1 });
  await start(schedule);
  expect(await finished(schedule)).toMatchObject({
    status: "timed_out",
    exitCode: null,
    output: "waiting",
  });
  expect(workspaces.awake).toBe(0);
}, 15_000);

test("a task cannot overlap itself and can start again after finishing", async () => {
  const { dir, task, start, finished, rows } = open();
  const schedule = task("while [ ! -f gate ]; do sleep 0.01; done");
  const starts = await Promise.all([start(schedule), start(schedule)]);
  expect(starts.map((result) => result.admitted)).toEqual([true, false]);
  expect(rows(schedule)).toHaveLength(1);
  writeFileSync(join(dir, "gate"), "");
  await finished(schedule);
  expect((await start(schedule)).admitted).toBe(true);
  await until(() => rows(schedule).every((row) => row.status === "succeeded"));
  expect(rows(schedule)).toHaveLength(2);
});

test("a fifth admitted run waits for an account permit", async () => {
  const { dir, workspaces, task, start, finished } = open();

  const schedules = Array.from({ length: 5 }, (_, i) =>
    task(`while [ ! -f gate-${i} ]; do sleep 0.01; done`),
  );

  for (const schedule of schedules.slice(0, 4)) await start(schedule);
  await until(() => workspaces.active === 4);
  expect((await start(schedules[4]!)).admitted).toBe(true);
  expect(workspaces.calls).toHaveLength(4);
  expect(workspaces.awake).toBe(4);
  writeFileSync(join(dir, "gate-0"), "");
  await until(() => workspaces.calls.length === 5);
  expect(workspaces.maxActive).toBe(4);

  for (let i = 1; i < 5; i++) writeFileSync(join(dir, `gate-${i}`), "");
  await Promise.all(schedules.map(finished));
});

test("large output keeps the last 64 KiB and counts dropped bytes", async () => {
  const { task, start, finished } = open();

  const schedule = task(
    "printf HEAD; head -c 100000 /dev/zero | tr '\\0' x; printf TAIL",
  );

  await start(schedule);
  const run = await finished(schedule);
  expect(run.status).toBe("succeeded");
  expect(Buffer.byteLength(run.output)).toBe(65536);
  expect(run.output.endsWith("TAIL")).toBe(true);
  expect(run.output).not.toContain("HEAD");
  expect(run.droppedBytes).toBe(100008 - 65536);
});

test("output also retains only the last 2000 lines", async () => {
  const { task, start, finished } = open();
  const schedule = task("seq 1 3000");
  await start(schedule);
  const run = await finished(schedule);
  expect(run.output.split("\n").filter(Boolean)).toHaveLength(2000);
  expect(run.output.startsWith("1001\n")).toBe(true);
  expect(run.output.endsWith("3000\n")).toBe(true);
  expect(run.droppedBytes).toBe(3893);
});

test("a notice closes its output fence without a blank line", async () => {
  const { notices, task, start, finished } = open();
  const schedule = task("echo hello", { notify: true });
  await start(schedule);
  await finished(schedule);
  await until(() => notices.length === 1);
  expect(notices[0]!.text.endsWith("```\nhello\n```")).toBe(true);
});

test("notify false stays silent and notify true posts once with a bounded tail", async () => {
  const { agent, notices, task, start, finished } = open();
  const silent = task("printf silent");
  await start(silent);
  await finished(silent);
  expect(notices).toEqual([]);

  const schedule = task(
    "printf HEAD; head -c 10000 /dev/zero | tr '\\0' x; printf TAIL",
    { notify: true },
  );

  const { run } = await start(schedule);
  await finished(schedule);
  await until(() => notices.length === 1);
  expect(notices[0]).toMatchObject({
    agentId: agent.id,
    requestId: `script:${schedule.id}:${run!.id}`,
  });

  const [name, gap1, status, gap2, exitCode, gap3, fence, output, closing] =
    notices[0]!.text.split("\n");

  expect([name, gap1, status, gap2, exitCode, gap3, fence, closing]).toEqual([
    schedule.name,
    "",
    "Status: succeeded",
    "",
    "Exit code: 0",
    "",
    "```",
    "```",
  ]);
  expect(Buffer.byteLength(output!)).toBe(8192);
  expect(output!.endsWith("TAIL")).toBe(true);
  expect(output).not.toContain("HEAD");
});

test("a failed notice does not fail the run or block the next admission", async () => {
  const { task, start, finished, rows } = open({ noticeFailure: true });
  const schedule = task("true", { notify: true });
  await start(schedule);
  expect((await finished(schedule)).status).toBe("succeeded");
  expect((await start(schedule)).admitted).toBe(true);
  await until(
    () =>
      rows(schedule).length === 2 &&
      rows(schedule).every((run) => run.status === "succeeded"),
  );
});

test("closing the layer interrupts commands and runs waiting for a permit", async () => {
  const { workspaces, task, start, stop, rows } = open();

  // `exec` keeps each command one process: a child the shell forks as the
  // kill reaches its process group can escape it and run on.
  const schedules = Array.from({ length: 5 }, () =>
    task("printf waiting; exec sleep 5"),
  );

  for (const schedule of schedules) await start(schedule);
  await until(() => workspaces.active === 4);
  await stop();

  for (const schedule of schedules)
    expect(rows(schedule)[0]).toMatchObject({
      status: "interrupted",
      exitCode: null,
      finishedAt: expect.any(String),
    });
  expect(workspaces.calls.every((call) => call[2].abortSignal?.aborted)).toBe(
    true,
  );
  expect(workspaces.awake).toBe(0);
  await until(() => workspaces.active === 0);
});

test("an immediate layer close still finalizes the admitted run", async () => {
  const { task, start, stop, rows } = open();
  const schedule = task("sleep 5");
  await start(schedule);
  await stop();
  expect(rows(schedule)[0]?.status).toBe("interrupted");
});

test("closing during create finalizes the row and refuses further admissions", async () => {
  const entered = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();

  const { store, task, start, stop, rows, workspaces } = open({
    create: (_run, create) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(entered, undefined);
        yield* Deferred.await(release);
        yield* create;
      }),
  });

  const schedule = task("sleep 5");
  const admission = start(schedule);
  await store.runtime.runPromise(Deferred.await(entered));
  const closing = stop();
  await store.runtime.runPromise(Deferred.succeed(release, undefined));
  const result = await admission;
  await closing;
  expect(rows(schedule)[0]?.status).toBe("interrupted");
  expect(result.admitted).toBe(false);
  expect(workspaces.calls).toHaveLength(0);
  expect(await start(schedule)).toEqual({ admitted: false });
  const other = task("true");
  expect(await start(other)).toEqual({ admitted: false });
  expect(rows(other)).toEqual([]);
});

test("recover interrupts leftover running rows", async () => {
  const { store, service, repository, task, rows } = open();
  const schedule = task("true");
  store.run(repository.create(leftover(schedule, "2026-10-26T00:00:00.000Z")));
  await store.runtime.runPromise(service.recover);
  expect(rows(schedule)[0]).toMatchObject({
    status: "interrupted",
    finishedAt: expect.any(String),
  });
});

test("runs past their retention go without anyone reading them", async () => {
  const { store, repository, task } = open();
  const schedule = task("true");
  const now = Date.now();
  const old = leftover(schedule, new Date(now - 91 * 86400000).toISOString());
  const kept = leftover(schedule, new Date(now - 89 * 86400000).toISOString());

  for (const run of [old, kept]) store.run(repository.create(run));

  await store.runtime.runPromise(
    Layer.build(scriptRunRetention).pipe(
      Effect.andThen(
        Effect.promise(() =>
          until(
            () =>
              store.run(repository.list(schedule.id, { limit: 20 })).length ===
              1,
          ),
        ),
      ),
      Effect.scoped,
    ),
  );

  expect(store.run(repository.list(schedule.id, { limit: 20 }))).toEqual([
    kept,
  ]);
});

test("list forwards paging", async () => {
  const { store, service, repository, task } = open();
  const schedule = task("true");
  const now = Date.now();
  const first = leftover(schedule, new Date(now - 86400000).toISOString());
  const last = leftover(schedule, new Date(now).toISOString());

  for (const run of [first, last]) store.run(repository.create(run));
  expect(
    await store.runtime.runPromise(service.list(schedule.id, { limit: 1 })),
  ).toEqual([last]);
  expect(
    await store.runtime.runPromise(
      service.list(schedule.id, { limit: 20, before: last.id }),
    ),
  ).toEqual([first]);
});

test("no workspaces records a failed run and posts its result", async () => {
  const { notices, task, start, finished } = open({ workspaces: false });
  const schedule = task("true", { notify: true });
  await start(schedule);
  expect(await finished(schedule)).toMatchObject({
    status: "failed",
    error: "workspace unavailable",
    exitCode: null,
  });
  expect(notices.map((notice) => notice.text)).toEqual([
    "Script task\n\nStatus: failed\n\nExit code: none\n\nError: workspace unavailable",
  ]);
});

test("environment output omissions are counted with the retained tail", async () => {
  const { dir, workspaces, task, start, finished } = open();
  workspaces.env = () => {
    const env = new NodeWorkspaceEnv({ cwd: dir });
    env.exec = async (_command, options, context) => {
      options?.onOutput?.("x".repeat(65537) + "TAIL", context, {
        stream: "stdout",
        skipped: { bytes: 200000, newlines: 0, endsWithNewline: false },
      });

      return ok({ exitCode: 0 });
    };

    return env;
  };

  const schedule = task("unused");
  await start(schedule);
  const run = await finished(schedule);
  expect(run.output).toBe("x".repeat(65532) + "TAIL");
  expect(run.droppedBytes).toBe(200005);
});

test("an execution error result records its message", async () => {
  const { dir, workspaces, task, start, finished } = open();
  workspaces.env = () => {
    const env = new NodeWorkspaceEnv({ cwd: dir });
    env.exec = async () =>
      err(new ExecutionError("spawn_error", "shell failed"));

    return env;
  };

  const schedule = task("unused");
  await start(schedule);
  expect(await finished(schedule)).toMatchObject({
    status: "failed",
    error: "shell failed",
    exitCode: null,
  });
});

test("a workspace exception records its message and releases keepAwake", async () => {
  const { workspaces, task, start, finished } = open();
  workspaces.env = () => {
    throw new Error("workspace boot failed");
  };

  const schedule = task("true");
  await start(schedule);
  expect(await finished(schedule)).toMatchObject({
    status: "failed",
    error: "workspace boot failed",
    exitCode: null,
  });
  expect(workspaces.awake).toBe(0);
  expect(workspaces.released).toBe(1);
});

test("an event script run gets the event in a file and its variables", async () => {
  const { workspaces, task, start, finished } = open();

  const schedule = task(
    'printf "%s|%s|%s" "$CRUMBLE_EVENT_ID" "$CRUMBLE_EVENT_SOURCE" "$CRUMBLE_EVENT_FILE"',
  );

  const record = {
    id: "01A",
    sourceId: "source-1",
    receivedAt: "2026-11-01T08:00:00.000Z",
    method: "POST",
    query: "a=1",
    headers: [["x-github-event", "issues"]] satisfies [string, string][],
    body: Buffer.from("{}").toString("base64"),
  };

  await start(schedule, { record, sourceName: "GitHub" });

  expect((await finished(schedule)).output).toBe(
    "01A|GitHub|/tmp/crumble-event-01A.json",
  );
  expect(workspaces.writes).toEqual([
    {
      path: "/tmp/crumble-event-01A.json",
      content: JSON.stringify({ ...record, sourceName: "GitHub" }),
    },
  ]);
});
