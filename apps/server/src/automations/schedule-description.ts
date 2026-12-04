import cronstrue from "cronstrue";
import { hasBareWeekdayStep } from "../contract/cron";
import type { Schedule } from "../contract/schedules";

function cronText(cron: string) {
  const fields = cron.trim().split(/\s+/);

  const days =
    fields.length === 6 ? [fields[3], fields[5]] : [fields[2], fields[4]];

  if (
    ((fields.length === 5 || fields.length === 6) &&
      days.every((day) => day !== "*" && day !== "?")) ||
    hasBareWeekdayStep(cron)
  ) {
    return cron;
  }

  try {
    return cronstrue.toString(cron, { use24HourTimeFormat: true });
  } catch {
    return cron;
  }
}

function timingDescription(
  schedule: Pick<
    Schedule,
    "cron" | "runAt" | "eventSourceId" | "timezone" | "nextRunAt" | "enabled"
  >,
  sourceName?: string,
) {
  if (schedule.eventSourceId) {
    return sourceName ? `On event · ${sourceName}` : "On event";
  }

  if (schedule.cron) {
    return `${cronText(schedule.cron)} (${schedule.timezone})`;
  }

  if (!schedule.runAt) {
    return "Once";
  }

  const date = new Date(schedule.runAt);

  const at = partsOf(date, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: schedule.timezone,
  });

  const text = `${at.month} ${at.day}, ${at.year} at ${at.hour}:${at.minute} ${at.dayPeriod}`;

  return `${date.getTime() < Date.now() && !schedule.nextRunAt ? "Ran" : "Once,"} ${text} (${schedule.timezone})`;
}

function nextRunLabel(
  schedule: Pick<Schedule, "enabled" | "nextRunAt" | "timezone">,
  now: Date,
) {
  if (!schedule.enabled || !schedule.nextRunAt) {
    return "—";
  }

  const next = new Date(schedule.nextRunAt);
  const minutes = Math.round((next.getTime() - now.getTime()) / 60_000);

  if (next.getTime() - now.getTime() < 86_400_000) {
    const relative = new Intl.RelativeTimeFormat("en-US", { numeric: "auto" });

    return minutes < 60
      ? relative.format(Math.max(minutes, 0), "minute")
      : relative.format(Math.round(minutes / 60), "hour");
  }

  const at = partsOf(next, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: schedule.timezone,
  });

  return `${at.weekday}, ${at.month} ${at.day} at ${at.hour}:${at.minute} ${at.dayPeriod}`;
}

function partsOf(date: Date, options: Intl.DateTimeFormatOptions) {
  const parts = new Intl.DateTimeFormat("en-US", options).formatToParts(date);

  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((item) => item.type === type)?.value ?? "";

  return {
    weekday: part("weekday"),
    month: part("month"),
    day: part("day"),
    year: part("year"),
    hour: part("hour"),
    minute: part("minute"),
    dayPeriod: part("dayPeriod"),
  };
}

export function scheduleDescription<
  T extends Pick<
    Schedule,
    "cron" | "runAt" | "eventSourceId" | "timezone" | "nextRunAt" | "enabled"
  >,
>(schedule: T, sourceName?: string, now = new Date()) {
  const description = timingDescription(schedule, sourceName);

  return {
    ...schedule,
    description,
    nextRunLabel: nextRunLabel(schedule, now),
    timing: `${schedule.enabled ? "" : "Paused · "}${description}`,
  };
}
