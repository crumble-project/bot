import type { z } from "zod";
import { Context, Effect, Layer, Redacted } from "effect";
import { Conflict, NotFound, InvalidInput } from "../shared/errors";
import type { AppError } from "../shared/errors";
import { SettingsRepository } from "../shared/settings-repository";
import { nowIso } from "../shared/time";
import { createSource, deleteSource } from "./doorstep-client";
import { EventConsumers, EventRepository } from "./event-repository";
import type { EventSource } from "./event-repository";
import type { RelayStatusResponse } from "../contract/event-sources";
import { EventRelay, RELAY_URL_SETTING } from "./event-relay";
import { Secrets } from "../secrets/secrets";
import { ProductDatabase, atomic } from "../shared/product-database";
import { signingKey, signingSecretKey } from "./signatures";
import type { eventSourceInput } from "../contract/event-sources";
import type { SecretStatus } from "../contract/secrets";

type SourceInput = z.infer<typeof eventSourceInput>;
export type ListedEventSource = EventSource & {
  usedBy: number;
  signingSecret: SecretStatus;
};

export class EventSources extends Context.Service<
  EventSources,
  {
    readonly relay: Effect.Effect<RelayStatusResponse>;
    readonly setRelayUrl: (
      url: string | null,
    ) => Effect.Effect<RelayStatusResponse>;
    readonly list: Effect.Effect<Array<ListedEventSource>>;
    readonly create: (
      input: string | SourceInput,
    ) => Effect.Effect<ListedEventSource & { address: string }, AppError>;
    readonly update: (
      id: string,
      input: SourceInput,
    ) => Effect.Effect<ListedEventSource, AppError>;
    readonly remove: (id: string) => Effect.Effect<void, AppError>;
  }
>()("crumble/event-sources/EventSources") {
  static readonly layer = Layer.effect(
    EventSources,
    Effect.gen(function* () {
      const secrets = yield* Secrets;
      const db = yield* ProductDatabase;
      const settings = yield* SettingsRepository;
      const events = yield* EventRepository;
      const consumers = yield* EventConsumers;
      const relay = yield* EventRelay;

      const setRelayUrl = Effect.fn("EventSources.setRelayUrl")(function* (
        url: string | null,
      ) {
        if (url) {
          yield* settings.set(RELAY_URL_SETTING, url);
        } else {
          yield* settings.delete(RELAY_URL_SETTING);
        }
        yield* relay.tick;

        return yield* relay.status;
      });

      const describe = Effect.fnUntraced(function* (source: EventSource) {
        return {
          ...source,
          usedBy: yield* consumers.usage(source.id),
          signingSecret: yield* secrets.status(signingSecretKey(source.id)),
        };
      });

      const configureSignature = Effect.fnUntraced(function* (
        id: string,
        input: SourceInput,
        previous?: EventSource,
      ) {
        const scheme =
          input.signatureScheme === undefined
            ? (previous?.signatureScheme ?? null)
            : input.signatureScheme;
        if (!scheme) {
          if (input.signingSecret) {
            return yield* new InvalidInput({
              message: "Choose a signature scheme for the signing secret.",
            });
          }
          yield* secrets.delete(signingSecretKey(id));
          return null;
        }
        const validate = (value: Redacted.Redacted) =>
          signingKey(scheme, Redacted.value(value))
            ? Effect.void
            : Effect.fail(
                new InvalidInput({
                  message: "Invalid signing secret for the selected scheme.",
                }),
              );
        if (input.signingSecret) {
          yield* secrets
            .save(signingSecretKey(id), input.signingSecret, validate)
            .pipe(
              Effect.mapError(
                () =>
                  new InvalidInput({
                    message:
                      "Could not save an available signing secret for the selected scheme.",
                  }),
              ),
            );
        } else {
          const saved = yield* secrets
            .read(signingSecretKey(id))
            .pipe(Effect.catchCause(() => Effect.succeed(undefined)));
          if (!saved) {
            return yield* new InvalidInput({
              message: "Provide an available signing secret.",
            });
          }
          yield* validate(saved);
        }
        return scheme;
      });

      const list = Effect.gen(function* () {
        return yield* Effect.forEach(yield* events.listSources, describe);
      });

      const create = Effect.fn("EventSources.create")(function* (
        value: string | SourceInput,
      ) {
        const input = typeof value === "string" ? { name: value } : value;
        if (!input.signatureScheme && input.signingSecret) {
          return yield* new InvalidInput({
            message: "Choose a signature scheme for the signing secret.",
          });
        }
        if (input.signatureScheme && !input.signingSecret) {
          return yield* new InvalidInput({
            message: "Provide a signing secret.",
          });
        }
        const created = yield* createSource(yield* relay.access);
        const source = yield* atomic(db)(
          Effect.gen(function* () {
            const signatureScheme = yield* configureSignature(
              created.id,
              input,
            );
            const source = {
              id: created.id,
              name: input.name,
              createdAt: yield* nowIso,
              signatureScheme,
              rejectedCount: 0,
            };
            yield* events.addSource(source);
            return source;
          }),
        ).pipe(Effect.tapError(() => deleteSourceEffect(created.id)));
        return { ...(yield* describe(source)), address: created.url };
      });

      const deleteSourceEffect = Effect.fnUntraced(
        function* (id: string) {
          yield* deleteSource(yield* relay.access, id);
        },
        (effect) => Effect.ignore(effect),
      );

      const update = Effect.fn("EventSources.update")(function* (
        id: string,
        input: SourceInput,
      ) {
        return yield* atomic(db)(
          Effect.gen(function* () {
            const source = yield* events.getSource(id);
            if (!source) {
              return yield* new NotFound({ message: "Event source not found" });
            }
            const signatureScheme = yield* configureSignature(
              id,
              input,
              source,
            );
            const updated = { ...source, name: input.name, signatureScheme };
            yield* events.updateSource(id, {
              name: updated.name,
              signatureScheme,
            });
            return yield* describe(updated);
          }),
        );
      });

      const remove = Effect.fn("EventSources.remove")(function* (id: string) {
        if (!(yield* events.getSource(id))) {
          return yield* new NotFound({ message: "Event source not found" });
        }
        const usedBy = yield* consumers.usage(id);

        if (usedBy > 0) {
          return yield* new Conflict({
            message: `Used by ${usedBy} ${usedBy === 1 ? "automation" : "automations"}`,
          });
        }
        yield* deleteSource(yield* relay.access, id);
        yield* atomic(db)(
          Effect.gen(function* () {
            yield* events.removeSource(id);
            yield* secrets.delete(signingSecretKey(id));
          }),
        );
      });

      return EventSources.of({
        relay: relay.status,
        setRelayUrl,
        list,
        create,
        update,
        remove,
      });
    }),
  );
}
