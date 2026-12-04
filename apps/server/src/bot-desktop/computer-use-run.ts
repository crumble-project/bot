import { errorText } from "../shared/errors";
import type { Context } from "@earendil-works/chord";
import type { ComputerUseResult } from "./computer-use";
import { dispatch, effectOf } from "./computer-use-actions";
import { normalize } from "./computer-use-args";
import type { ComputerUseArgs } from "./computer-use-args";
import { forgetScreen, textResult } from "./computer-use-state";
import type { ComputerUseState } from "./computer-use-state";
import { restoreFilled, scrubFilled } from "./computer-use-login";

const STALE =
  "Control changed hands: the owner used the bot desktop and handed it back. The screen may have changed and element numbers are stale. Capture before acting.";

async function controlTurn(
  state: ComputerUseState,
  action: string,
  context: Context,
): Promise<string | undefined> {
  if (!state.gate) {
    return undefined;
  }

  const lease = await state.gate.untilBot(context);

  const changed =
    state.lastChanges !== undefined && lease.changes !== state.lastChanges;

  state.lastChanges = lease.changes;

  if (!changed) {
    return undefined;
  }

  forgetScreen(state);

  return effectOf(action) === "observe" ? undefined : STALE;
}

export async function runAction(
  state: ComputerUseState,
  raw: ComputerUseArgs,
  context: Context,
): Promise<ComputerUseResult> {
  const stale = await controlTurn(state, raw.action, context);

  if (stale) {
    return textResult(stale, true);
  }

  try {
    await restoreFilled(state);

    return scrubFilled(state, await dispatch(state, normalize(raw), context));
  } catch (error) {
    return textResult(`error: ${errorText(error)}`, true);
  }
}
