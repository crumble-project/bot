import { expect } from "bun:test";
import { axonTest as test } from "../../test/support/axon-runtime";
import {
  open,
  until,
  SETTLE_MS,
  SETTLING_TEST_MS,
} from "../../test/support/jobs";

test(
  "stopping a waiting job cancels its delivery",
  async () => {
    const { gates, say } = await open("desktop");

    await say("start a");
    await until(() => gates.started.includes("a"));
    await say("start b");
    await say("stop b");

    gates.release("a");
    await Bun.sleep(SETTLE_MS);
    expect(gates.started).toEqual(["a"]);
  },
  SETTLING_TEST_MS,
);
