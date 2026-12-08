import { useEffect, useEffectEvent, useRef, useState } from "react";
import { EditorSheet } from "@/components/form-fields";
import { buttonVariants } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { call, send } from "@/lib/api";
import type { ResponseBody } from "@/lib/api";
import { invalidateSecrets } from "@/features/password-managers/api";
import { invalidateProviders } from "./api";

const oauthPath = "/v1/providers/soma/oauth";
const sessionPath = (id: string) =>
  `${oauthPath}/${encodeURIComponent(id)}` as const;

function cancel(sessionId: string) {
  void send<"cancelSomaOAuth">(sessionPath(sessionId), "DELETE").catch(
    () => {},
  );
}

function verificationLink(value: string) {
  const url = new URL(value);

  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Soma returned an unsafe sign-in URL. Try again.");
  }

  return url.href;
}

export function SomaLogin({
  baseUrl: initialBaseUrl,
  onClose,
}: {
  baseUrl: string;
  onClose: () => void;
}) {
  const [baseUrl, setBaseUrl] = useState(initialBaseUrl);
  const [attempt, setAttempt] = useState<{ baseUrl: string } | null>(null);
  const [session, setSession] = useState<ResponseBody<"startSomaOAuth"> | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stop = useRef<() => void>(() => {});
  const connected = useEffectEvent(() => {
    onClose();
    void Promise.all([invalidateProviders(), invalidateSecrets()]);
  });

  useEffect(() => {
    if (!attempt) {
      return;
    }

    let active = true;
    stop.current = () => {
      active = false;
    };

    const start = async () => {
      let id: string | undefined;
      try {
        const result = await call("startSomaOAuth", oauthPath, "POST", attempt);
        if (!active) {
          cancel(result.id);
          return;
        }
        id = result.id;
        const verificationUri = verificationLink(result.verificationUri);
        if (result.expiresAt <= Date.now()) {
          throw new Error("This sign-in code has expired. Try again.");
        }
        setSession({ ...result, verificationUri });
      } catch (error_) {
        if (id !== undefined) {
          cancel(id);
        }
        if (active) {
          setBusy(false);
          setError(
            error_ instanceof Error
              ? error_.message
              : "Sign-in failed. Try again.",
          );
        }
      }
    };
    void start();

    return () => {
      active = false;
    };
  }, [attempt]);

  useEffect(() => {
    if (!session) {
      return;
    }

    let active = true;
    let configured = false;
    let pollTimer: ReturnType<typeof setTimeout>;
    const cleanup = () => {
      if (!active) {
        return;
      }
      active = false;
      clearTimeout(pollTimer);
      clearTimeout(expiryTimer);
      if (!configured) {
        cancel(session.id);
      }
    };
    stop.current = cleanup;
    const fail = (message: string) => {
      if (!active) {
        return;
      }
      cleanup();
      setSession(null);
      setBusy(false);
      setError(message);
    };
    const poll = async () => {
      if (!active) {
        return;
      }
      if (Date.now() >= session.expiresAt) {
        fail("This sign-in code has expired. Try again.");
        return;
      }
      try {
        const response = await call(
          "pollSomaOAuth",
          sessionPath(session.id),
          "POST",
        );
        if (!active) {
          return;
        }
        if (response.configured) {
          configured = true;
          cleanup();
          connected();
          return;
        }
        pollTimer = setTimeout(() => void poll(), session.interval * 1000);
      } catch (error_) {
        if (active) {
          fail(
            error_ instanceof Error
              ? error_.message
              : "Sign-in failed. Try again.",
          );
        }
      }
    };
    const expiryTimer = setTimeout(
      () => fail("This sign-in code has expired. Try again."),
      Math.max(0, session.expiresAt - Date.now()),
    );
    pollTimer = setTimeout(() => void poll(), session.interval * 1000);

    return () => {
      cleanup();
      clearTimeout(pollTimer);
      clearTimeout(expiryTimer);
    };
  }, [session]);

  return (
    <EditorSheet
      title="Connect Soma"
      description="Sign in to your Soma server to connect its models."
      error={error}
      submitLabel={
        busy
          ? session
            ? "Waiting for sign-in…"
            : "Starting…"
          : error
            ? "Try again"
            : "Sign in"
      }
      submitDisabled={busy || !baseUrl.trim()}
      onSubmit={() => {
        if (busy || !baseUrl.trim()) {
          return;
        }
        setError(null);
        setSession(null);
        setBusy(true);
        setAttempt({ baseUrl: baseUrl.trim() });
      }}
      onClose={() => {
        stop.current();
        onClose();
      }}
    >
      <Field data-disabled={busy}>
        <FieldLabel htmlFor="soma-server-url">Server URL</FieldLabel>
        <Input
          id="soma-server-url"
          type="url"
          required
          value={baseUrl}
          disabled={busy}
          placeholder="http://127.0.0.1:7662"
          onChange={(event) => setBaseUrl(event.target.value)}
        />
      </Field>
      {session && (
        <>
          <Field>
            <FieldLabel htmlFor="soma-user-code">Sign-in code</FieldLabel>
            <Input id="soma-user-code" value={session.userCode} readOnly />
            <FieldDescription>
              Open Soma and confirm this code. This sheet closes when sign-in is
              complete.
            </FieldDescription>
          </Field>
          <a
            className={buttonVariants({ variant: "outline" })}
            href={session.verificationUri}
            target="_blank"
            rel="noopener noreferrer"
          >
            Open Soma to sign in
          </a>
        </>
      )}
    </EditorSheet>
  );
}
