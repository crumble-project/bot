# A bot workspace as a NixOS system. Microsandbox supplies the kernel
# (libkrunfw) and agentd, so this is container-style NixOS: no kernel, no
# bootloader, no initrd. agentd hands PID 1 to /sbin/init, then stage 2 and systemd.
#
# Crumble's guest contract (checked at every boot, see /etc/crumble-guest.json):
# /bin/sh and /bin/bash; chmod, git, mount and sync on PATH; writable
# /usr/local/bin and /usr/local/share/ca-certificates; an update-ca-certificates
# that adds the certificates there to /etc/ssl/certs/ca-certificates.crt;
# default skills in /usr/local/share/crumble/skills; Crumble's guest files,
# including the git template, in /opt/crumble; flock, and
# /etc/crumble/packages.nix, which builds a bot's declared packages from the
# pinned nixpkgs into a profile on PATH.
{
  pkgs,
  nixpkgs,
  crumbleContract,
  ...
}:
let
  # Debian's update-ca-certificates, for Crumble's credential authority.
  # The NixOS bundle lives in the read-only store, so a combined copy is bound
  # over it until the next boot; Crumble installs the authority at every boot.
  updateCaCertificates = pkgs.writeShellApplication {
    name = "update-ca-certificates";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.util-linux
    ];
    text = ''
      shopt -s nullglob
      bundle=$(readlink -f /etc/ssl/certs/ca-certificates.crt)
      while findmnt --mountpoint "$bundle" >/dev/null; do umount "$bundle"; done
      combined=/run/crumble-ca-certificates.crt
      cat "$bundle" > "$combined.tmp"
      for cert in /usr/local/share/ca-certificates/*.crt; do
        printf '\n' >> "$combined.tmp"
        cat "$cert" >> "$combined.tmp"
      done
      chmod 644 "$combined.tmp"
      mv "$combined.tmp" "$combined"
      mount --bind "$combined" "$bundle"
    '';
  };

  # /opt/crumble: the desktop scripts and settings, and the git template.
  guestFiles = pkgs.runCommand "crumble-guest-files" { } ''
    mkdir -p $out
    cp -r ${./desktop}/. $out/
    cp -r ${./git-template} $out/git-template
    chmod -R u+w $out
    chmod 755 $out/*.sh $out/git-template/hooks/*
  '';
in
{
  boot.isContainer = true;

  # Load the store registration written by make-ext4-fs on first boot, so
  # `nix` inside the guest knows the paths baked into the image. The image only
  # fits its closure; Crumble sizes the disk file, and the guest grows ext4
  # online into it on every boot (a no-op once grown).
  boot.postBootCommands = ''
    ${pkgs.e2fsprogs}/bin/resize2fs "$(${pkgs.util-linux}/bin/findmnt -no SOURCE /)" || true
    if [ -f /nix-path-registration ]; then
      ${pkgs.nix}/bin/nix-store --load-db < /nix-path-registration && rm /nix-path-registration
    fi
  '';

  # Crumble writes its helpers and credential authority here right after
  # activation, before systemd is up.
  system.activationScripts.crumbleGuest = ''
    mkdir -p /usr/local/bin /usr/local/share/ca-certificates /usr/local/share/crumble /opt
    ln -sfn ${pkgs.bashInteractive}/bin/bash /bin/bash
    ln -sfn ${./skills} /usr/local/share/crumble/skills
    ln -sfn ${guestFiles} /opt/crumble
  '';

  environment.etc."crumble-guest.json".text = builtins.toJSON { contract = crumbleContract; };

  # agentd configures eth0 and resolv.conf before the handoff; keep NixOS off them.
  networking.hostName = "";
  networking.useDHCP = false;
  networking.resolvconf.enable = false;
  networking.firewall.enable = false;

  # libkrun puts console=hvc0 on the kernel cmdline; in container mode no udev
  # device ever appears, so this getty would hold multi-user.target forever.
  systemd.units."serial-getty@hvc0.service".enable = false;

  # Bots install tools with Nix from the same nixpkgs the template pins.
  nix.settings = {
    experimental-features = [
      "nix-command"
      "flakes"
    ];
    sandbox = false;
  };
  nix.registry.nixpkgs.flake = nixpkgs;
  nix.nixPath = [ "nixpkgs=${nixpkgs}" ];

  # A bot's declared packages; see packages.nix and APPLY_PACKAGES in guest.ts.
  # Login shells, such as the desktop terminal's, find them after the user's
  # own profile and before the system's.
  environment.etc."crumble/packages.nix".text = ''
    import ${./packages.nix} {
      nixpkgs = ${nixpkgs};
      system = "${pkgs.stdenv.hostPlatform.system}";
    }
  '';
  environment.profiles = [ "/nix/var/nix/profiles/crumble-packages" ];

  # Prebuilt Linux binaries that bots download (npm, pip, release tarballs)
  # expect a glibc loader at the usual path.
  programs.nix-ld.enable = true;

  environment.systemPackages = with pkgs; [
    bashInteractive
    bun
    cacert
    curl
    file
    gcc
    gh
    git
    gnumake
    jq
    nodejs
    openssh
    poppler-utils
    procps
    python3
    ripgrep
    unzip
    uv
    xz
    updateCaCertificates
  ];

  system.stateVersion = "26.11";
}
