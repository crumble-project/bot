import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { materialIds } from "@crumble/server/shared/mascot";
import { fluffy, glass } from "@orbiq-one/bot-mascot/mount";
import { botMaterial } from "./bot-avatar";
import { act } from "react";
import { defaultAvatarDefinition } from "@crumble/server/contract/avatar";

test.each(materialIds)("resolves %s to its renderer", (material) => {
  const look = { ...defaultAvatarDefinition("material"), material };
  expect(botMaterial(look)).toBe(
    { flat: "flat" as const, fluffy, glass }[material],
  );
});

test("draws avatars without a material flat", () => {
  expect(botMaterial(defaultAvatarDefinition("material"))).toBe("flat");
});

test("live animation stops for reduced motion and resumes when the preference clears", async () => {
  const window = new Window();
  const globals = Object.getOwnPropertyDescriptors(globalThis);
  const frames = new Map<number, FrameRequestCallback>();
  const changes = new Set<() => void>();

  const media = {
    matches: false,
    removeEventListener: (_: string, fn: () => void) => changes.delete(fn),
    addEventListener: (_: string, fn: () => void) => changes.add(fn),
  };

  let nextFrame = 0;

  class Context {
    setTransform() {}
    clearRect() {}
    fill() {}
    beginPath() {}
    moveTo() {}
    arcTo() {}
    closePath() {}
  }
  Object.defineProperty(window.HTMLCanvasElement.prototype, "getContext", {
    value: () => new Context(),
    configurable: true,
  });
  const values = {
    CanvasRenderingContext2D: Context,
    Path2D: class {},
    window,
    document: window.document,
    getComputedStyle: window.getComputedStyle.bind(window),
    matchMedia: () => media,
    requestAnimationFrame: (fn: FrameRequestCallback) => {
      frames.set(++nextFrame, fn);

      return nextFrame;
    },
    cancelAnimationFrame: (id: number) => frames.delete(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  };

  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const { BotAvatar } = await import("./bot-avatar");
  const container = document.createElement("div");
  const root = createRoot(container);

  const look = { ...defaultAvatarDefinition("test"), color: "#38bdf8" };

  const bot = { id: "test", avatar: look };

  let now = performance.now();

  const tick = async () =>
    act(async () => {
      now += 100;
      const pending = [...frames.values()];
      frames.clear();

      for (const fn of pending) {
        fn(now);
      }
    });

  try {
    await act(async () => root.render(<BotAvatar bot={bot} live />));
    await tick();
    expect(frames.size).toBe(1);
    media.matches = true;

    for (const fn of changes) {
      fn();
    }

    for (let i = 0; i < 4 && frames.size; i++) {
      await tick();
    }
    expect(frames.size).toBe(0);
    media.matches = false;

    for (const fn of changes) {
      fn();
    }
    await tick();
    expect(frames.size).toBe(1);
  } finally {
    await act(async () => root.unmount());
    expect(frames.size).toBe(0);

    for (const key of Object.keys(values)) {
      if (globals[key]) {
        Object.defineProperty(globalThis, key, globals[key]);
      } else {
        Reflect.deleteProperty(globalThis, key);
      }
    }

    await window.happyDOM.close();
  }
});
