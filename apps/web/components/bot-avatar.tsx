import { useLayoutEffect, useMemo, useRef } from "react";
import type { CSSProperties } from "react";
import { renderAvatarSvg } from "open-bot-avatar";
import type {
  AvatarMark,
  AvatarState,
  AvatarStateDefinition,
} from "open-bot-avatar";
import { mountAvatar } from "open-bot-avatar/dom";
import type { AvatarMaterial, MountedAvatar } from "open-bot-avatar/dom";
import { materials } from "open-bot-avatar/materials";
import type { BotAvatarDefinition } from "@crumble/server/contract/avatar";
import { cn } from "@/lib/utils";

export type BotState = AvatarState | "question";

const TAU = Math.PI * 2;

const round = (value: number) => {
  const rounded = Math.round(value * 100) / 100;

  return (Object.is(rounded, -0) ? 0 : rounded).toString();
};

const circlePath = (r: number) =>
  `M${round(r)} 0A${round(r)} ${round(r)} 0 1 1 ${round(-r)} 0A${round(r)} ${round(r)} 0 1 1 ${round(r)} 0Z`;

const questionHookPath = (u: number) => {
  const ro = 0.28 * u;
  const ri = 0.105 * u;
  const hs = (ro - ri) / 2;
  const cy = 0.03375 * u;
  const y0 = -cy;
  const stemY = 0.26 * u - cy;

  return [
    `M${round(-ro)} ${round(y0)}`,
    `A${round(ro)} ${round(ro)} 0 1 1 ${round(ro)} ${round(y0)}`,
    `C${round(ro)} ${round(0.15 * u - cy)} ${round(hs)} ${round(0.14 * u - cy)} ${round(hs)} ${round(stemY)}`,
    `A${round(hs)} ${round(hs)} 0 0 1 ${round(-hs)} ${round(stemY)}`,
    `C${round(-hs)} ${round(0.1 * u - cy)} ${round(ri)} ${round(0.12 * u - cy)} ${round(ri)} ${round(y0)}`,
    `A${round(ri)} ${round(ri)} 0 1 0 ${round(-ri)} ${round(y0)}`,
    `A${round(hs)} ${round(hs)} 0 0 1 ${round(-ro)} ${round(y0)}Z`,
  ].join("");
};

const QUESTION_MARK: AvatarMark = {
  id: "question",
  parts({ unit: u, time: t, still }) {
    const hookW = 0.56 * u;
    const hookH = 0.6275 * u;
    const dot = 0.105 * u;
    const gap = 0.09 * u;
    const total = hookH + gap + 2 * dot;
    const p = still ? 1 : (((t % 2.8) + 2.8) % 2.8) / 2.8;
    const phase = p < 0.35 ? p / 0.35 : 0;
    const bob = still || p >= 0.35 ? 0 : Math.sin(Math.PI * phase);
    const turn = still || p >= 0.35 ? 0 : 0.14 * Math.sin(TAU * phase);
    const lift = -0.06 * u * bob;
    const hookY = -total / 2 + hookH / 2;
    const dotY = total / 2 - dot;

    return [
      {
        shape: "question-hook",
        d: questionHookPath(u),
        box: { x: -hookW / 2, y: -hookH / 2, w: hookW, h: hookH },
        x: 0,
        y: hookY + lift,
        turn,
        scale: 1,
      },
      {
        shape: "question-dot",
        d: circlePath(dot),
        box: { x: -dot, y: -dot, w: 2 * dot, h: 2 * dot },
        x: 0,
        y: dotY + lift * 0.45,
        turn,
        scale: 1,
        round: true,
      },
    ];
  },
};

const QUESTION_STATE: AvatarStateDefinition = {
  id: "question",
  pose: () => ({
    sy: 1.02,
    sx: 0.99,
    marks: [{ mark: QUESTION_MARK, weight: 1 }],
  }),
};

const avatarState = (state: BotState): AvatarState | AvatarStateDefinition =>
  state === "question" ? QUESTION_STATE : state;

export type AvatarBot = { id: string; avatar: BotAvatarDefinition };

export function botColor(bot: AvatarBot) {
  return bot.avatar.color;
}

export function botStyle(color: string): CSSProperties {
  return { "--bot": color };
}

export function botMaterial(look: BotAvatarDefinition): AvatarMaterial {
  return materials[look.material ?? "flat"];
}

function useMountedAvatar(
  mounted: boolean,
  still: boolean,
  look: BotAvatarDefinition,
  material: AvatarMaterial,
  state: BotState,
) {
  const host = useRef<HTMLSpanElement>(null);
  const avatar = useRef<MountedAvatar | null>(null);
  const latest = useRef(state);

  useLayoutEffect(() => {
    if (!mounted || !host.current) {
      return;
    }

    const instance = mountAvatar(host.current, {
      ...look,
      state: avatarState(latest.current),
      material,
      still,
      reducedMotion: "system",
      followPointer: !still,
      label: "",
    });

    avatar.current = instance;

    return () => {
      instance.destroy();
      avatar.current = null;
    };
  }, [mounted, still, look, material]);

  useLayoutEffect(() => {
    latest.current = state;
    avatar.current?.update({ state: avatarState(state) });
  }, [state]);

  return host;
}

export function BotAvatar({
  bot,
  size = 28,
  state = "idle",
  live = false,
  className,
}: {
  bot: AvatarBot;
  size?: number;
  state?: BotState;
  live?: boolean;
  className?: string;
}) {
  const look = bot.avatar;

  const still = !live;
  const material = botMaterial(look);
  const mounted = live || material !== "flat";
  const host = useMountedAvatar(mounted, still, look, material, state);

  const svg = useMemo(
    () =>
      !mounted
        ? renderAvatarSvg(look.definition, {
            color: look.color,
            eyeColor: look.eyeColor,
            state: avatarState(state),
            reducedMotion: true,
          })
        : "",
    [mounted, look, state],
  );

  return (
    <span
      aria-hidden="true"
      data-state={state}
      className={cn("inline-block shrink-0", className)}
      style={{ width: size, height: size }}
    >
      {!mounted ? (
        <img
          alt=""
          width={size}
          height={size}
          src={`data:image/svg+xml,${encodeURIComponent(svg)}`}
        />
      ) : (
        <span ref={host} className="block size-full" />
      )}
    </span>
  );
}
