import { expect } from "bun:test";
import { axonTest as test } from "../../test/support/axon-runtime";
import {
  open,
  until,
  SETTLE_MS,
  SETTLING_TEST_MS,
} from "../../test/support/jobs";

test(
  "an exclusive job waits while another job of its kind works",
  async () => {
    const { gates, say } = await open("desktop");

    await say("start a");
    await until(() => gates.started.includes("a"));
    await say("start b");

    await Bun.sleep(SETTLE_MS);
    expect(gates.started).toEqual(["a"]);

    gates.release("a");
    await until(() => gates.started.includes("b"));
    gates.release("b");
  },
  SETTLING_TEST_MS,
);
