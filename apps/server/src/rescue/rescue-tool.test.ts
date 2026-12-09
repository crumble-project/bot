import { afterEach, expect, test } from "bun:test";
import { rescueFixture } from "../../test/support/rescue";
import type { RescueFixture } from "../../test/support/rescue";
import { until } from "../../test/support/until";
import { rescueTaskAction } from "./rescue-tool";
import type { RescueTaskInput } from "./rescue-tool";

const fixtures: Array<RescueFixture> = [];

afterEach(() => {
  while (fixtures.length) {
    fixtures.pop()!.close();
  }
});

async function delegated() {
  const fixture = await rescueFixture();
  fixtures.push(fixture);
  await fixture.delegate(fixture.ada.id);

  const act = (agentId: string, input: Omit<RescueTaskInput, "taskId">) =>
    fixture.run(
      rescueTaskAction(fixture.rescue, fixture.hub, agentId, {
        taskId: fixture.taskId,
        ...input,
      }),
    );

  return { ...fixture, act };
}

test("state returns the driver, whether the agent is running, and its last reply", async () => {
  const fixture = await delegated();

  fixture.broker.emit({
    type: "operation_started",
    operation_id: "op1",
    kind: "prompt",
    request_id: 4,
  });
  fixture.broker.emit({
    type: "event",
    source: "root",
    operation_id: "op1",
    kind: "assistant",
    data: {
      message: {
        role: "assistant",
        blocks: [{ type: "text", text: "All 42 tests pass." }],
        stop_reason: "stop",
      },
    },
  });
  fixture.broker.setState({
    running: true,
    operation_id: "op1",
    live: null,
  });

  const running = await fixture.act(fixture.ada.id, { action: "state" });

  expect(running).toContain("Driver: bot");
  expect(running).toContain(`running operation "op1"`);
  expect(running).toContain("All 42 tests pass.");
  expect(fixture.broker.rpcs()).toEqual([
    { id: expect.any(Number), method: "state", epoch: 1 },
  ]);

  fixture.broker.setState({ running: false, operation_id: null, live: null });

  expect(await fixture.act(fixture.ada.id, { action: "state" })).toContain(
    "idle",
  );
});

test("send starts a prompt when the agent is idle and steers when it is running", async () => {
  const fixture = await delegated();

  const started = await fixture.act(fixture.ada.id, {
    action: "send",
    text: 'Run "bun test" with $HOME\n-x',
  });

  expect(started).toContain("op1");

  fixture.broker.setState({
    running: true,
    operation_id: "op1",
    live: null,
  });

  await fixture.act(fixture.ada.id, {
    action: "send",
    text: "Only the migration tests.",
  });

  expect(
    fixture.broker
      .rpcs()
      .filter((req) => req.method !== "state")
      .map(({ method, epoch, params }) => ({ method, epoch, params })),
  ).toEqual([
    {
      method: "prompt",
      epoch: 1,
      params: { text: 'Run "bun test" with $HOME\n-x' },
    },
    {
      method: "steer",
      epoch: 1,
      params: { operation_id: "op1", text: "Only the migration tests." },
    },
  ]);
});

test("answer sends the open question's ID with the chosen indexes or the text", async () => {
  const fixture = await delegated();

  expect(
    await fixture.act(fixture.ada.id, { action: "answer", selected: [0] }),
  ).toContain("no open question");

  fixture.broker.emit({
    type: "question",
    operation_id: "op1",
    question_id: "q1",
    header: "Format",
    question: "Which format?",
    choices: [{ label: "Text", description: "Plain text" }],
    multi: false,
  });

  await fixture.act(fixture.ada.id, { action: "answer", selected: [0] });

  fixture.broker.emit({
    type: "question_closed",
    operation_id: "op1",
    question_id: "q1",
    reason: "answered",
  });
  fixture.broker.emit({
    type: "question",
    operation_id: "op1",
    question_id: "q2",
    header: "Name",
    question: "Which name?",
    choices: [],
    multi: false,
  });

  await fixture.act(fixture.ada.id, { action: "answer", text: "migrate.ts" });

  expect(
    fixture.broker.rpcs().map(({ method, epoch, params }) => ({
      method,
      epoch,
      params,
    })),
  ).toEqual([
    {
      method: "answer",
      epoch: 1,
      params: { question_id: "q1", selected: [0] },
    },
    {
      method: "answer",
      epoch: 1,
      params: { question_id: "q2", text: "migrate.ts" },
    },
  ]);
});

test("abort aborts the running operation", async () => {
  const fixture = await delegated();

  expect(await fixture.act(fixture.ada.id, { action: "abort" })).toContain(
    "idle",
  );

  fixture.broker.setState({
    running: true,
    operation_id: "op7",
    live: null,
  });

  await fixture.act(fixture.ada.id, { action: "abort" });

  expect(
    fixture.broker
      .rpcs()
      .filter((req) => req.method !== "state")
      .map(({ method, epoch, params }) => ({ method, epoch, params })),
  ).toEqual([{ method: "abort", epoch: 1, params: { operation_id: "op7" } }]);
});

test("send works again after the tunnel reconnected", async () => {
  const fixture = await delegated();

  fixture.broker.drop();
  fixture.broker.connect();
  await fixture.run(fixture.rescue.watchTunnel(fixture.gliaTaskId));

  const started = await fixture.act(fixture.ada.id, {
    action: "send",
    text: "Carry on.",
  });

  expect(started).toContain("op1");
  expect(
    fixture.broker
      .rpcs()
      .filter((req) => req.method === "prompt")
      .map(({ epoch, params }) => ({ epoch, params })),
  ).toEqual([{ epoch: 1, params: { text: "Carry on." } }]);
});

test("a send the broker refuses for want of the lease says the connection is not ready", async () => {
  const fixture = await delegated();

  fixture.broker.drop();
  fixture.broker.connect();

  const refused = await fixture.act(fixture.ada.id, {
    action: "send",
    text: "Carry on.",
  });

  expect(refused).toContain("not ready");
  expect(refused).not.toContain("took control");
});

test("a bot that does not hold the task is refused without task details", async () => {
  const fixture = await delegated();
  const before = fixture.broker.requests.length;

  for (const input of [
    { action: "state" as const },
    { action: "send" as const, text: "Delete everything." },
    { action: "abort" as const },
  ]) {
    const refused = await fixture.act(fixture.bert.id, input);

    expect(refused).toContain("not handed to you");

    for (const detail of [
      "Fix flaky migration",
      "crumble-project/bot",
      "fix/rescue",
      fixture.gliaTaskId,
      "Driver",
    ]) {
      expect(refused).not.toContain(detail);
    }
  }

  const unknown = await fixture.run(
    rescueTaskAction(fixture.rescue, fixture.hub, fixture.bert.id, {
      taskId: "no-such-task",
      action: "state",
    }),
  );

  expect(unknown).toBe(await fixture.act(fixture.bert.id, { action: "state" }));
  expect(fixture.broker.requests).toHaveLength(before);
});

test("send after the user took control is refused and reaches no tunnel", async () => {
  const fixture = await delegated();

  await fixture.run(
    fixture.rescue.takeControl(fixture.taskId, {
      expectedEpoch: fixture.broker.epoch,
    }),
  );

  const before = fixture.broker.requests.length;

  const refused = await fixture.act(fixture.ada.id, {
    action: "send",
    text: "Keep going.",
  });

  expect(refused).toContain("user took control");
  expect(fixture.broker.requests).toHaveLength(before);

  await until(() =>
    fixture.notices.some((notice) => notice.text.includes("took control")),
  );
  await Bun.sleep(20);

  expect(
    fixture.notices.filter((notice) => notice.text.includes("took control")),
  ).toHaveLength(1);
});

test("a send the broker fences after control moved is refused with a clear message", async () => {
  const fixture = await delegated();

  fixture.broker.giveControl("user");

  await until(async () => (await fixture.task())?.driver === "user");

  fixture.broker.setState({ running: false, operation_id: null, live: null });

  const refused = await fixture.act(fixture.ada.id, {
    action: "send",
    text: "Keep going.",
  });

  expect(refused).toContain("user took control");
  expect(fixture.broker.rpcs()).toEqual([]);
});
