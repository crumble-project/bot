import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Effect } from "effect";
import { z } from "zod";
import { agentInput } from "../../src/contract/agents";
import { RESCUE_DRIVERS } from "../../src/contract/rescue";
import type { RescueDriver } from "../../src/contract/rescue";
import { createRescueControlHub } from "../../src/rescue/control-hub";
import type {
  BrokerJson,
  ControlTunnelSession,
  RescueControlHubService,
} from "../../src/rescue/control-hub";
import type { CoreServices } from "../../src/app/core-layer";
import { testRescue } from "./api";
import { takeNotices } from "./notices";
import { Store } from "./store";

const brokerRequest = z.object({
  id: z.number(),
  method: z.string(),
  role: z.enum(["watch", "driver"]).optional(),
  driver: z.enum(RESCUE_DRIVERS).optional(),
  expected_epoch: z.number().optional(),
  epoch: z.number().optional(),
  params: z.json().optional(),
});

type BrokerRequest = z.infer<typeof brokerRequest>;

export function fakeBroker(hub: RescueControlHubService, gliaTaskId: string) {
  const requests: Array<BrokerRequest> = [];
  let driver: RescueDriver = "user";
  let epoch = 0;
  let session: ControlTunnelSession | undefined;
  let connection = 0;
  let leaseHolder: number | null = null;
  let connectedAt = 0;
  let state: BrokerJson = { running: false, operation_id: null, live: null };

  const deliver = (message: BrokerJson) => {
    if (session) {
      hub.handleMessage(session, JSON.stringify(message));
    }
  };

  const reply = (from: number, req: BrokerRequest): Array<BrokerJson> => {
    if (req.method === "attach") {
      if (
        req.role === "driver" &&
        req.driver === driver &&
        req.expected_epoch === epoch &&
        leaseHolder === null
      ) {
        leaseHolder = from;
      }

      return [{ id: req.id, result: { driver, epoch, state } }];
    }

    if (req.method === "take_control") {
      if (req.expected_epoch !== epoch || req.driver === undefined) {
        return [
          {
            id: req.id,
            error: { code: "epoch_conflict", message: "stale", driver, epoch },
          },
        ];
      }

      driver = req.driver;
      epoch += 1;
      leaseHolder = from;

      return [
        { id: req.id, result: { driver, epoch } },
        { type: "control_changed", driver, epoch },
      ];
    }

    if (req.method === "state") {
      return [{ id: req.id, result: state }];
    }

    if (req.epoch !== epoch || leaseHolder !== from) {
      return [
        {
          id: req.id,
          error: { code: "not_driver", message: "no lease", driver, epoch },
        },
      ];
    }

    if (req.method === "prompt") {
      return [{ id: req.id, result: { operation_id: "op1" } }];
    }

    return [{ id: req.id, result: {} }];
  };

  const connect = () => {
    connection += 1;
    connectedAt = requests.length;
    const from = connection;

    session = hub.register(gliaTaskId, {
      send: (data) => {
        const req = brokerRequest.parse(JSON.parse(data));
        requests.push(req);
        queueMicrotask(() => {
          for (const message of reply(from, req)) {
            deliver(message);
          }
        });
      },
      close: () => {},
    });

    return session;
  };

  connect();

  return {
    requests,
    connect,
    get session() {
      return session;
    },
    get epoch() {
      return epoch;
    },
    setState: (next: BrokerJson) => {
      state = next;
    },
    emit: (frame: BrokerJson) => deliver({ type: "axon_event", frame }),
    giveControl: (next: RescueDriver) => {
      driver = next;
      epoch += 1;
      leaseHolder = -1;
      deliver({ type: "control_changed", driver, epoch });
    },
    drop: () => {
      if (leaseHolder === connection) {
        leaseHolder = null;
      }

      if (session) {
        hub.handleClose(session);
      }
    },
    get requestsSinceConnect() {
      return requests.slice(connectedAt);
    },
    rpcs: () =>
      requests.filter(
        (req) => req.method !== "attach" && req.method !== "take_control",
      ),
  };
}

export const sampleRescueTask = (gliaTaskId: string) => ({
  gliaTaskId,
  title: "Fix flaky migration",
  repo: "crumble-project/bot",
  branch: "fix/rescue",
  baseRev: "deadbeef1234",
  cwd: "/workspace/repo",
});

export async function rescueFixture() {
  const dir = mkdtempSync(join(tmpdir(), "crumble-rescue-drive-"));
  const store = new Store(dir);
  const hub = createRescueControlHub();
  const rescue = testRescue(store.runtime, hub);
  const notices = takeNotices(store);
  const ada = store.createAgent(agentInput.parse({ name: "Ada" }));
  const bert = store.createAgent(agentInput.parse({ name: "Bert" }));

  const run = <A, E>(effect: Effect.Effect<A, E, CoreServices>) =>
    store.runtime.runPromise(effect);

  const issued = await run(rescue.issueConnectionToken("laptop"));
  const principal = rescue.authenticate(issued.token);

  if (!principal) {
    throw new Error("The connection token did not authenticate");
  }

  const gliaTaskId = `glia-${crypto.randomUUID()}`;
  const created = await run(
    rescue.createTask(principal, sampleRescueTask(gliaTaskId)),
  );

  if (!created) {
    throw new Error("The rescue task was not created");
  }

  const broker = fakeBroker(hub, gliaTaskId);

  const delegate = (botId: string, instruction?: string) =>
    run(
      rescue.delegate(created.id, {
        botId,
        expectedEpoch: broker.epoch,
        ...(instruction !== undefined && { instruction }),
      }),
    );

  const task = async () =>
    (await run(rescue.listTasks)).find((each) => each.id === created.id);

  return {
    hub,
    rescue,
    notices: notices.notices,
    ada,
    bert,
    run,
    gliaTaskId,
    taskId: created.id,
    broker,
    delegate,
    task,
    close: () => {
      notices.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export type RescueFixture = Awaited<ReturnType<typeof rescueFixture>>;
