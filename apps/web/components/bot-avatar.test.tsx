import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { materialIds } from "open-bot-avatar";
import { materials } from "open-bot-avatar/materials";
import { botMaterial } from "./bot-avatar";
import { act } from "react";
import { defaultAvatarDefinition } from "@crumble/server/contract/avatar";

test.each(materialIds)(
  "resolves %s to its renderer at 32 pixels",
  (material) => {
    const look = { ...defaultAvatarDefinition("material"), material };
    expect(botMaterial(look, 32)).toBe(materials[material]);
  },
);

test.each(materialIds)("draws %s flat below 32 pixels", (material) => {
  const look = { ...defaultAvatarDefinition("material"), material };
  expect(botMaterial(look, 31)).toBe("flat");
});

test("draws avatars without a material flat", () => {
  expect(botMaterial(defaultAvatarDefinition("material"), 80)).toBe("flat");
});

test("static and live avatars update geometry, moods and colors, and honor reduced motion", async () => {
  const window = new Window();
  const globals = Object.getOwnPropertyDescriptors(globalThis);
  const frames = new Map<number, FrameRequestCallback>();
  const changes = new Set<() => void>();

  const media = {
    matches: false,
    addEventListener: (_: string, fn: () => void) => changes.add(fn),
  };

  let nextFrame = 0;

  const values = {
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
    await act(async () => root.render(<BotAvatar bot={bot} />));
    const idle = container.querySelector("img")!.src;
    expect(decodeURIComponent(idle)).toContain("<path");
    expect(decodeURIComponent(idle)).toContain("#38bdf8");
    expect(frames.size).toBe(0);
    await act(async () => root.render(<BotAvatar bot={bot} state="working" />));
    expect(container.querySelector("img")!.src).not.toBe(idle);
    await act(async () => root.render(<BotAvatar bot={bot} state="blocked" />));
    const blocked = decodeURIComponent(container.querySelector("img")!.src);
    await act(async () =>
      root.render(<BotAvatar bot={bot} state="question" />),
    );
    const question = decodeURIComponent(container.querySelector("img")!.src);
    expect(question).not.toBe(blocked);
    expect(question).not.toBe(idle);
    expect(question).toMatch(/d="M[^"]+C[^"]+"/);
    await act(async () => root.render(<BotAvatar bot={bot} live />));
    await tick();
    expect(container.querySelector("[data-avatar-scene]")).not.toBeNull();
    expect(frames.size).toBe(1);
    const neutral = container.innerHTML;
    await act(async () =>
      root.render(<BotAvatar bot={bot} live state="working" />),
    );
    await tick();
    expect(container.innerHTML).not.toBe(neutral);
    expect(container.querySelector('[data-state="working"]')).not.toBeNull();
    media.matches = true;

    for (const fn of changes) {
      fn();
    }

    for (let i = 0; i < 4 && frames.size; i++) {
      await tick();
    }
    expect(frames.size).toBe(0);
    const reduced = container.innerHTML;
    await tick();
    expect(container.innerHTML).toBe(reduced);
    media.matches = false;

    for (const fn of changes) {
      fn();
    }
    await tick();
    expect(frames.size).toBe(1);

    const next = {
      ...bot,
      avatar: {
        ...defaultAvatarDefinition("other"),
        color: "#abc",
        eyeColor: "#def",
      },
    };

    await act(async () => root.render(<BotAvatar bot={next} />));
    expect(container.querySelector("img")!.src).not.toBe(idle);
    expect(decodeURIComponent(container.querySelector("img")!.src)).toContain(
      "#aabbcc",
    );
    expect(decodeURIComponent(container.querySelector("img")!.src)).toContain(
      "#ddeeff",
    );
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
