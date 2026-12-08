import { useEffect, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { WebAuthnAbortService } from "@simplewebauthn/browser";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { resetSession, returnPath } from "@/lib/session";
import { useIdentity } from "@/lib/identity";
import {
  authClient,
  INVITE_HEADER,
  passkeyDone,
  passkeysAvailable,
} from "@/lib/auth-client";

type Mode = "sign-in" | "sign-up";

type Credentials = { email: string; password: string; name: string };

const MODE_COPY = {
  "sign-in": {
    submit: "Sign in",
    switch: "Create an account",
    other: "sign-up",
    autoComplete: "current-password",
    emailAutoComplete: passkeysAvailable ? "email webauthn" : "email",
  },
  "sign-up": {
    submit: "Create account",
    switch: "Already have an account? Sign in",
    other: "sign-in",
    autoComplete: "new-password",
    emailAutoComplete: "email",
  },
} as const;

const invite = new URLSearchParams(location.search).get("invite") ?? undefined;

function enter(migration = false) {
  resetSession();
  window.location.assign(
    migration
      ? "/settings/general"
      : returnPath(new URLSearchParams(location.search).get("next")),
  );
}

function usePasskeySignIn(mode: Mode, migration: boolean) {
  const [attempt, setAttempt] = useState(0);

  const signIn = useMutation({
    mutationFn: async () => passkeyDone(await authClient.signIn.passkey()),
    onSuccess: (done) => (done ? enter(migration) : setAttempt((n) => n + 1)),
    onError: () => setAttempt((n) => n + 1),
  });

  useEffect(() => {
    if (mode !== "sign-in" || !passkeysAvailable) {
      return;
    }
    let cancelled = false;

    void (async () => {
      const available =
        await PublicKeyCredential.isConditionalMediationAvailable?.();

      if (!available || cancelled) {
        return;
      }

      try {
        if (passkeyDone(await authClient.signIn.passkey({ autoFill: true }))) {
          enter(migration);
        }
      } catch {}
    })();

    return () => {
      cancelled = true;
      WebAuthnAbortService.cancelCeremony();
    };
  }, [mode, attempt, migration]);

  return signIn;
}

function useConnect(mode: Mode, credentials: Credentials, migration: boolean) {
  const { email, password, name } = credentials;

  return useMutation({
    mutationFn: async () => {
      const result =
        mode === "sign-in"
          ? await authClient.signIn.email({ email, password })
          : await authClient.signUp.email({
              email,
              password,
              name,
              ...(invite && {
                fetchOptions: { headers: { [INVITE_HEADER]: invite } },
              }),
            });

      if (result.error) {
        throw new Error(result.error.message);
      }
    },
    onSuccess: () => enter(migration),
  });
}

function usePasskeySignUp(credentials: { email: string; name: string }) {
  const { email, name } = credentials;

  return useMutation({
    mutationFn: async () =>
      passkeyDone(
        await authClient.passkey.addPasskey({
          context: JSON.stringify({
            email: email.trim(),
            name: name.trim(),
            ...(invite && { invite }),
          }),
          createSession: true,
        }),
      ),
    onSuccess: (done) => done && enter(),
  });
}

function canConnect(mode: Mode, { email, password, name }: Credentials) {
  return Boolean(
    email.trim() && password && (mode !== "sign-up" || name.trim()),
  );
}

function PasskeyAction({
  migration,
  mode,
  credentials,
  onStart,
}: {
  migration: boolean;
  mode: Mode;
  credentials: { email: string; name: string };
  onStart: () => void;
}) {
  const signIn = usePasskeySignIn(mode, migration);
  const signUp = usePasskeySignUp(credentials);
  const action = mode === "sign-in" ? signIn : signUp;

  const ready =
    mode === "sign-in" ||
    Boolean(credentials.email.trim() && credentials.name.trim());

  if (!passkeysAvailable) {
    return null;
  }

  return (
    <>
      <Button
        type="button"
        variant="outline"
        disabled={!ready || action.isPending}
        onClick={() => {
          onStart();
          action.mutate();
        }}
      >
        {mode === "sign-in"
          ? "Sign in with a passkey"
          : "Create account with a passkey"}
      </Button>
      {action.error && <FieldError>{action.error.message}</FieldError>}
    </>
  );
}

function CredentialFields({
  mode,
  credentials: { email, password, name },
  onChange,
  error,
}: {
  mode: Mode;
  credentials: Credentials;
  onChange: (change: Partial<Credentials>) => void;
  error: Error | null;
}) {
  const copy = MODE_COPY[mode];
  const invalid = error ? true : undefined;

  return (
    <>
      {mode === "sign-up" && (
        <Field>
          <FieldLabel htmlFor="name">Name</FieldLabel>
          <Input
            id="name"
            autoComplete="name"
            value={name}
            onChange={(event) => onChange({ name: event.target.value })}
          />
        </Field>
      )}
      <Field data-invalid={invalid}>
        <FieldLabel htmlFor="email">Email</FieldLabel>
        <Input
          id="email"
          type="email"
          autoFocus
          autoComplete={copy.emailAutoComplete}
          aria-invalid={invalid}
          value={email}
          onChange={(event) => onChange({ email: event.target.value })}
        />
      </Field>
      <Field data-invalid={invalid}>
        <FieldLabel htmlFor="password">Password</FieldLabel>
        <Input
          id="password"
          type="password"
          autoComplete={copy.autoComplete}
          aria-invalid={invalid}
          value={password}
          onChange={(event) => onChange({ password: event.target.value })}
        />
        {error && <FieldError>{error.message}</FieldError>}
      </Field>
    </>
  );
}

export function Connect() {
  const identity = useIdentity();

  if (!identity.data) {
    return (
      <div className="mx-auto mt-[20vh] w-full max-w-xs px-4" role="status">
        {identity.error ? (
          <FieldGroup>
            <FieldError>Unable to load sign-in options.</FieldError>
            <Button onClick={() => void identity.refetch()}>Try again</Button>
          </FieldGroup>
        ) : (
          "Loading sign-in…"
        )}
      </div>
    );
  }

  return identity.data.authentik ? (
    <AuthentikConnect migration={identity.data.migration} />
  ) : (
    <LocalConnect />
  );
}

function AuthentikConnect({ migration }: { migration: boolean }) {
  const [linking, setLinking] = useState(false);
  const signIn = useMutation({
    mutationFn: async () => {
      const result = await authClient.signIn.social({
        provider: "authentik",
        callbackURL: returnPath(
          new URLSearchParams(location.search).get("next"),
        ),
        errorCallbackURL: "/connect?error=authentik",
      });

      if (result.error) {
        throw new Error(result.error.message);
      }
    },
  });

  if (migration && linking) {
    return <LocalConnect migration />;
  }

  return (
    <div className="mx-auto mt-[20vh] w-full max-w-xs px-4">
      <FieldGroup>
        <h1 className="font-heading text-xl font-semibold">Crumble</h1>
        <Button disabled={signIn.isPending} onClick={() => signIn.mutate()}>
          Sign in with Authentik
        </Button>
        {(signIn.error ||
          new URLSearchParams(location.search).has("error")) && (
          <FieldError>
            {signIn.error?.message ??
              "Authentik sign-in failed. Please try again."}
          </FieldError>
        )}
        {migration && (
          <Button variant="ghost" onClick={() => setLinking(true)}>
            Link an existing account
          </Button>
        )}
      </FieldGroup>
    </div>
  );
}

function LocalConnect({ migration = false }: { migration?: boolean }) {
  const [mode, setMode] = useState<Mode>(
    !migration && invite ? "sign-up" : "sign-in",
  );

  const [credentials, setCredentials] = useState({
    email: "",
    password: "",
    name: "",
  });

  const copy = MODE_COPY[mode];

  const connect = useConnect(mode, credentials, migration);
  const error = connect.error;

  return (
    <form
      className="mx-auto mt-[20vh] w-full max-w-xs px-4"
      onSubmit={(event) => {
        event.preventDefault();
        connect.mutate();
      }}
    >
      <FieldGroup>
        <h1 className="font-heading text-xl font-semibold">Crumble</h1>
        <CredentialFields
          mode={mode}
          credentials={credentials}
          onChange={(change) =>
            setCredentials((current) => ({ ...current, ...change }))
          }
          error={error}
        />
        <Button
          type="submit"
          disabled={!canConnect(mode, credentials) || connect.isPending}
        >
          {copy.submit}
        </Button>
        <PasskeyAction
          key={mode}
          migration={migration}
          mode={mode}
          credentials={credentials}
          onStart={connect.reset}
        />
        {!migration && (
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setMode(copy.other);
              connect.reset();
            }}
          >
            {copy.switch}
          </Button>
        )}
      </FieldGroup>
    </form>
  );
}
