import path from "node:path";

export const WORKSPACE_PATH = "/workspace";

export const DEFAULT_SKILLS_PATH = "/usr/local/share/crumble/skills";

export const PROTECT_DEFAULT_SKILLS = `set -eu
skills='${DEFAULT_SKILLS_PATH}'
mkdir -p "$skills"
mount --bind "$skills" "$skills"
mount -o remount,bind,ro "$skills"`;

export const PERSISTENT_SKILLS_PATH = `${WORKSPACE_PATH}/.agents/skills`;

export const PREPARE_SKILLS = `set -eu
home="\${HOME:?Workspace tools need HOME}"
case "$home" in /*) ;; *) echo 'HOME must be absolute' >&2; exit 1 ;; esac
skills="$home/.agents/skills"
persistent='${PERSISTENT_SKILLS_PATH}'
mkdir -p "$persistent" "$home/.agents"
if [ "$skills" = "$persistent" ]; then
  exit 0
fi
if [ -d "$skills" ] && [ ! -L "$skills" ]; then
  test ! -e "$skills.before-persistence"
  cp -an "$skills/." "$persistent/"
  mv "$skills" "$skills.before-persistence"
fi
if [ -L "$skills" ]; then
  test "$(readlink "$skills")" = "$persistent"
else
  ln -s "$persistent" "$skills"
fi`;

export const GUEST_FILES = "/opt/crumble";

export const GIT_TEMPLATE_DIR = `${GUEST_FILES}/git-template`;

export const DESKTOP_START = `${GUEST_FILES}/desktop-start.sh`;

export const DESKTOP_DISPLAY_ONLY = "--display";

export const DESKTOP_ENV_FILE = "/run/crumble-desktop.env";

export const VNC_PORT = 5900;

export const DESKTOP_CHROME_APPS = ["xfce4-panel", "xfdesktop"];

export const FILES_PROGRAM = "thunar";

export const TERMINAL_PROGRAM = "xfce4-terminal";

export const GUEST_DAEMON = "/usr/local/bin/pi-env";

export const GUEST_AXON = "/usr/local/bin/axon";

export const GUEST_CA_PATH =
  "/usr/local/share/ca-certificates/crumble-credentials.crt";

export const GUEST_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";

export const DESKTOP_SOURCES = path.join(import.meta.dir, "desktop");

export const TEMPLATE_SOURCE = import.meta.dir;

export const GUEST_CONTRACT = 2;

export const PACKAGES_EXPRESSION = "/etc/crumble/packages.nix";

export const PACKAGES_PROFILE = "/nix/var/nix/profiles/crumble-packages";

export const PACKAGES_APPLIED = "/var/lib/crumble/packages.json";

const PACKAGES_BUILD_SECONDS = 1200;

const NIX_READY = "systemd-tmpfiles-setup.service";

export const APPLY_PACKAGES = `set -eu
wanted=$1
unset NIX_PATH NIXPKGS_CONFIG NIXPKGS_ALLOW_UNFREE NIXPKGS_ALLOW_INSECURE NIXPKGS_ALLOW_BROKEN NIXPKGS_ALLOW_UNSUPPORTED_SYSTEM
mkdir -p ${path.posix.dirname(PACKAGES_APPLIED)}
exec 9>${PACKAGES_APPLIED}.lock
flock 9
waited=0
until [ "$(systemctl show --property=ActiveState --value ${NIX_READY} 2>/dev/null)" = active ]; do
  if [ $waited -ge 600 ]; then echo 'The workspace did not finish starting' >&2; exit 1; fi
  waited=$((waited + 1))
  sleep 0.1
done
if [ -e ${PACKAGES_PROFILE} ] && [ "$(cat ${PACKAGES_APPLIED} 2>/dev/null)" = "$wanted" ]; then
  exit 0
fi
out=$(timeout ${PACKAGES_BUILD_SECONDS} nix-build ${PACKAGES_EXPRESSION} --argstr packages "$wanted" --no-out-link --quiet)
nix-env --profile ${PACKAGES_PROFILE} --set "$out"
printf '%s' "$wanted" > ${PACKAGES_APPLIED}.tmp
mv ${PACKAGES_APPLIED}.tmp ${PACKAGES_APPLIED}`;

export const GUEST_CONTRACT_MARKER = "/etc/crumble-guest.json";

export const GUEST_PROGRAMS = [
  "bash",
  "bun",
  "chmod",
  "curl",
  "gcc",
  "gh",
  "git",
  "jq",
  "make",
  "mount",
  "node",
  "pdftotext",
  "python3",
  "rg",
  "sync",
  "unzip",
  "update-ca-certificates",
  "uv",
  "nix",
];

export const DESKTOP_PROGRAMS = [
  "Xvnc",
  "xfwm4",
  "xfce4-panel",
  "xfdesktop",
  "thunar",
  "mousepad",
  "ristretto",
  "xfce4-terminal",
  "chromium",
  "cua-driver",
  "wmctrl",
  "xclip",
  "xdotool",
  "xprop",
  "convert",
  "socat",
  "dbus-launch",
  "dbus-send",
  "zenity",
  "certutil",
];

export const BASE_ENV = {
  GH_NO_UPDATE_NOTIFIER: "1",
  GH_PROMPT_DISABLED: "1",
  NPM_CONFIG_UPDATE_NOTIFIER: "false",
};

export const DESKTOP_ENV = {
  CUA_DRIVER_RS_TELEMETRY_ENABLED: "0",
  DO_NOT_TRACK: "1",
};

export const envWords = (env: Record<string, string>) =>
  Object.entries(env)
    .map(([name, value]) => `${name}=${value}`)
    .join(" ");
