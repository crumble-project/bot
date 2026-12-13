import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import {
  DESKTOP_CHROME_APPS,
  DESKTOP_ENV,
  DESKTOP_ENV_FILE,
  DEFAULT_SKILLS_PATH,
  DESKTOP_PROGRAMS,
  DESKTOP_SOURCES,
  FILES_PROGRAM,
  GIT_TEMPLATE_DIR,
  GUEST_AXON,
  GUEST_FILES,
  PACKAGES_EXPRESSION,
  PACKAGES_PROFILE,
  TEMPLATE_SOURCE,
  TERMINAL_PROGRAM,
  VNC_PORT,
  WORKSPACE_PATH,
  envWords,
} from "../../workspace-image/guest";
import { axonGuestPath } from "./machine-workspaces";

const workspaceNix = readFileSync(
  path.join(TEMPLATE_SOURCE, "workspace.nix"),
  "utf8",
);

const startScript = readFileSync(
  path.join(DESKTOP_SOURCES, "desktop-start.sh"),
  "utf8",
);

const browserScript = readFileSync(
  path.join(DESKTOP_SOURCES, "browser.sh"),
  "utf8",
);

const chromiumDesktop = readFileSync(
  path.join(DESKTOP_SOURCES, "chromium.desktop"),
  "utf8",
);

test("the template puts Crumble's guest files where the server looks for them", () => {
  expect(workspaceNix).toContain(
    `ln -sfn \${./skills} ${DEFAULT_SKILLS_PATH}\n`,
  );
  expect(workspaceNix).toContain(`ln -sfn \${guestFiles} ${GUEST_FILES}\n`);
  expect(workspaceNix).toContain("cp -r ${./git-template} $out/git-template");
  expect(GIT_TEMPLATE_DIR).toBe(`${GUEST_FILES}/git-template`);
});

test("the template builds declared packages where the server's script looks for them", () => {
  expect(workspaceNix).toContain(
    `environment.etc."${PACKAGES_EXPRESSION.replace("/etc/", "")}".text`,
  );
  expect(workspaceNix).toContain(
    `environment.profiles = [ "${PACKAGES_PROFILE}" ];`,
  );
});

describe("the desktop start script matches the guest manifest", () => {
  test("paths and ports", () => {
    for (const text of [
      `here=${GUEST_FILES}\n`,
      `-rfbport ${VNC_PORT} `,
      `/dev/tcp/127.0.0.1/${VNC_PORT}`,
      `> ${DESKTOP_ENV_FILE}\n`,
      `. ${DESKTOP_ENV_FILE}\n`,
      `file://${WORKSPACE_PATH} `,
      `cd ${WORKSPACE_PATH} `,
    ])
      expect(startScript).toContain(text);
  });

  test("environment", () => {
    expect(startScript).toContain(
      `echo "export DISPLAY=:1 ${envWords(DESKTOP_ENV)}"`,
    );
  });

  test("the programs the computer_use tool names", () => {
    for (const app of DESKTOP_CHROME_APPS)
      expect(startScript).toContain(`nohup ${app} `);

    expect(DESKTOP_PROGRAMS).toContain(FILES_PROGRAM);
    expect(DESKTOP_PROGRAMS).toContain(TERMINAL_PROGRAM);
  });

  test("Chromium exposes a loopback DevTools endpoint on launch", () => {
    expect(browserScript).toContain("--remote-debugging-port=0");
    expect(browserScript).toContain(
      "rm -f /workspace/.desktop/chromium/DevToolsActivePort",
    );
    expect(chromiumDesktop).toContain("--remote-debugging-port=0");
  });
});

describe("axon guest binary configuration", () => {
  test("GUEST_AXON points to /usr/local/bin/axon and axonGuestPath validates CRUMBLE_AXON_GUEST_BIN", () => {
    expect(GUEST_AXON).toBe("/usr/local/bin/axon");
    expect(axonGuestPath({})).toBeUndefined();
    expect(
      axonGuestPath({ CRUMBLE_AXON_GUEST_BIN: "/nonexistent/axon-guest" }),
    ).toBeUndefined();

    const dir = mkdtempSync(path.join(tmpdir(), "crumble-axon-guest-"));

    try {
      expect(axonGuestPath({ CRUMBLE_AXON_GUEST_BIN: dir })).toBeUndefined();

      const binPath = path.join(dir, "axon");
      writeFileSync(binPath, "#!/bin/sh\nexit 0\n");

      expect(axonGuestPath({ CRUMBLE_AXON_GUEST_BIN: binPath })).toBe(binPath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
