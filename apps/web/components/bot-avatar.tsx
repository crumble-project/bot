import { useLayoutEffect, useMemo, useRef } from "react";
import type { CSSProperties } from "react";
import {
  WasmAvatar,
  WasmAvatarRenderer,
  dyeRampRgba,
  pointerGaze,
  renderAvatarSvg,
} from "@crumble/server/shared/mascot";
import { fluffy, glass, mountAvatar } from "@orbiq-one/bot-mascot/mount";
import type {
  AvatarMaterial,
  AvatarState,
  MountedAvatar,
} from "@orbiq-one/bot-mascot/mount";
import type { BotAvatarDefinition } from "@crumble/server/contract/avatar";
import { cn } from "@/lib/utils";

export type BotState = AvatarState | "question";

const mascot = { WasmAvatar, WasmAvatarRenderer, dyeRampRgba, pointerGaze };
const materials = { flat: "flat", fluffy, glass } as const;
const avatarState = (state: BotState): AvatarState =>
  state === "question" ? "idle" : state;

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

    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    const instance = mountAvatar(mascot, host.current, {
      ...look,
      state: avatarState(latest.current),
      material,
      still: still || motion.matches,
      reducedMotion: still || motion.matches,
      followPointer: !still,
      label: "",
    });

    avatar.current = instance;
    const updateMotion = () =>
      instance.update({ still: motion.matches, reducedMotion: motion.matches });
    if (!still) {
      motion.addEventListener("change", updateMotion);
    }

    return () => {
      if (!still) {
        motion.removeEventListener("change", updateMotion);
      }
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
  const mounted =
    (live || material !== "flat") &&
    typeof CanvasRenderingContext2D !== "undefined";
  const host = useMountedAvatar(mounted, still, look, material, state);

  const svg = useMemo(
    () =>
      !mounted
        ? renderAvatarSvg(
            JSON.stringify(look.definition),
            JSON.stringify({
              color: look.color,
              eyeColor: look.eyeColor,
              state: avatarState(state),
              reducedMotion: true,
            }),
          )
        : "",
    [mounted, look, state],
  );

  return (
    <span
      aria-hidden="true"
      data-state={state}
      className={cn("relative inline-block shrink-0", className)}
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
      {state === "question" && (
        <svg
          viewBox="0 0 16 20"
          className="absolute -top-1/8 right-0 h-2/5"
          fill="none"
          stroke={look.eyeColor}
          strokeWidth="3"
          strokeLinecap="round"
        >
          <path d="M3 7a5 5 0 1 1 7 4q-2 1-2 2M8 17v.1" />
        </svg>
      )}
    </span>
  );
}
