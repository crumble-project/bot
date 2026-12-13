# The workspace template: every bot's workspace boots this NixOS system.
# `nix build .#packages.<system>.default` turns it into a directory with
# root.raw (the ext4 root disk) and crumble-template.json (its manifest).
# The server builds it in a builder VM; see src/workspaces/template-builder.ts.
{
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/ff8c1669a92f2e940794464130164ea73ed8c9a6"; # nixos-26.11

  outputs =
    { self, nixpkgs }:
    let
      # Must match GUEST_CONTRACT in workspace-image/guest.ts.
      contract = 2;
      systems = [
        "aarch64-linux"
        "x86_64-linux"
      ];
      template =
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          workspace = nixpkgs.lib.nixosSystem {
            specialArgs = {
              inherit nixpkgs;
              crumbleContract = contract;
            };
            modules = [
              ./workspace.nix
              ./desktop.nix
              { nixpkgs.hostPlatform = system; }
            ];
          };
          toplevel = workspace.config.system.build.toplevel;
          rootDisk = pkgs.callPackage "${nixpkgs}/nixos/lib/make-ext4-fs.nix" {
            storePaths = [ toplevel ];
            volumeLabel = "nixos";
            # /sbin/init follows the system profile, so the guest's own
            # `nixos-rebuild`-style switches survive reboots.
            populateImageCommands = ''
              mkdir -p ./files/sbin ./files/etc ./files/workspace ./files/nix/var/nix/profiles
              ln -s ${toplevel} ./files/nix/var/nix/profiles/system
              ln -s /nix/var/nix/profiles/system/init ./files/sbin/init
              touch ./files/etc/NIXOS
            '';
          };
          manifest = pkgs.writeText "crumble-template.json" (
            builtins.toJSON {
              inherit contract system;
              toplevel = "${toplevel}";
            }
          );
        in
        {
          inherit workspace;
          packages = {
            inherit toplevel rootDisk;
            cua-driver = pkgs.callPackage ./cua-driver.nix { };
            default = pkgs.runCommand "crumble-workspace-template" { } ''
              mkdir $out
              ln -s ${rootDisk} $out/root.raw
              cp ${manifest} $out/crumble-template.json
            '';
          };
        };
      each = nixpkgs.lib.genAttrs systems template;
    in
    {
      nixosConfigurations = nixpkgs.lib.mapAttrs' (
        system: t: nixpkgs.lib.nameValuePair "workspace-${system}" t.workspace
      ) each;
      packages = nixpkgs.lib.mapAttrs (_: t: t.packages) each;
    };
}
