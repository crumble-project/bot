import { z } from "zod";

const resultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), text: z.string() }),
  z.object({ kind: z.literal("none") }),
]);

export type PdfResult =
  | { kind: "text"; text: string }
  | { kind: "none" }
  | { kind: "failed"; reason: string };

export type PdfLimits = { ms: number; memoryMib: number };

export type PdfRuntime = {
  workerCommand: ReadonlyArray<string>;
  sampleRss: (pid: number, signal?: AbortSignal) => Promise<number | null>;
  beforeInput?: (signal: AbortSignal) => Promise<void>;
  onResultFrame?: () => void;
};

const MAX_STDOUT_BYTES = 64 * 1024 * 1024;

function validLimits(limits: PdfLimits): boolean {
  return (
    Number.isFinite(limits.ms) &&
    limits.ms > 0 &&
    Number.isFinite(limits.memoryMib) &&
    limits.memoryMib > 0
  );
}

function parseFrame(buffer: Buffer): PdfResult {
  const delimiter = buffer.indexOf(10);

  if (delimiter === -1 || delimiter !== buffer.length - 1) {
    return { kind: "failed", reason: "Invalid PDF extraction output" };
  }

  try {
    const json: unknown = JSON.parse(
      new TextDecoder().decode(buffer.subarray(0, delimiter)),
    );
    const parsed = resultSchema.safeParse(json);

    return parsed.success
      ? parsed.data
      : { kind: "failed", reason: "Invalid PDF extraction output" };
  } catch {
    return { kind: "failed", reason: "PDF extraction failed" };
  }
}

export async function runPdfExtraction(
  bytes: Uint8Array,
  limits: PdfLimits,
  runtime: PdfRuntime,
): Promise<PdfResult> {
  if (!validLimits(limits)) {
    return { kind: "failed", reason: "Invalid extraction limits" };
  }

  let reason: string | undefined;
  let child: Bun.Subprocess<"pipe", "pipe", "ignore"> | undefined;
  const monitor = new AbortController();
  const { promise: firstSample, resolve: resolveSample } =
    Promise.withResolvers<void>();

  const fail = (message: string) => {
    reason ??= message;
    monitor.abort();
    resolveSample();
    child?.kill();
  };

  const timer = setTimeout(() => fail("PDF extraction timed out"), limits.ms);

  try {
    const running = Bun.spawn([...runtime.workerCommand], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });

    child = running;

    const watch = (async () => {
      while (!reason && running.exitCode === null) {
        const rss = await runtime.sampleRss(running.pid, monitor.signal);
        resolveSample();

        if (reason) {
          break;
        }

        if (rss === null) {
          if (running.exitCode === null) {
            fail("PDF memory measurement unavailable");
          }
          break;
        }

        if (rss > limits.memoryMib * 1024 * 1024) {
          fail("PDF memory limit exceeded");
          break;
        }

        if (running.exitCode === null) {
          await Bun.sleep(25);
        }
      }
    })().catch(() => {
      resolveSample();

      if (running.exitCode === null) {
        fail("PDF memory measurement unavailable");
      }
    });

    const read = (async (): Promise<PdfResult | undefined> => {
      const reader = running.stdout.getReader();
      const chunks: Array<Uint8Array> = [];
      let size = 0;

      while (true) {
        const { value, done } = await reader.read();

        if (done) {
          break;
        }
        size += value.byteLength;

        if (size > MAX_STDOUT_BYTES) {
          fail("PDF output limit exceeded");
          return;
        }
        chunks.push(value);
      }

      if (size === 0) {
        return;
      }

      const parsed = parseFrame(Buffer.concat(chunks));

      if (parsed.kind === "failed") {
        fail(parsed.reason);
        return;
      }

      runtime.onResultFrame?.();

      return parsed;
    })().catch(() => {
      fail("PDF extraction failed");
      return undefined;
    });

    await firstSample;

    if (!reason && runtime.beforeInput) {
      await runtime.beforeInput(monitor.signal);
    }

    if (!reason) {
      try {
        await running.stdin.write(bytes);
        await running.stdin.end();
      } catch {
        fail("PDF extraction failed");
      }
    }

    const [code, frame] = await Promise.all([running.exited, read, watch]);

    if (reason) {
      return { kind: "failed", reason };
    }

    if (code !== 0 || !frame) {
      return { kind: "failed", reason: "PDF extraction failed" };
    }

    return frame;
  } catch {
    return { kind: "failed", reason: reason ?? "PDF extraction failed" };
  } finally {
    clearTimeout(timer);
    monitor.abort();
    child?.kill();
  }
}
