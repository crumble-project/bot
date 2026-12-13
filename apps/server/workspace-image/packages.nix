# A bot's declared packages as one environment, from the template's pinned
# nixpkgs. The guest builds it with
# `nix-build /etc/crumble/packages.nix --argstr packages '["ripgrep"]'`.
# The argument is data: a JSON array of attribute paths such as
# "python3Packages.requests". Each must name a package; anything else, and
# the user's nixpkgs config and overlays, are ignored or refused.
{ nixpkgs, system }:
{ packages }:
let
  pkgs = import nixpkgs {
    inherit system;
    config = { };
    overlays = [ ];
  };
  inherit (pkgs) lib;
  resolve =
    name:
    let
      found = lib.attrByPath (lib.splitString "." name) null pkgs;
    in
    if lib.isDerivation found then
      found
    else
      throw "crumble: ${name} is not a package in the workspace's nixpkgs";
in
pkgs.buildEnv {
  name = "crumble-packages";
  paths = map resolve (builtins.fromJSON packages);
}
