# cua-driver, the desktop automation driver desktop jobs use. Upstream ships
# glibc binaries only; autoPatchelf points them at Nix's libraries.
{
  lib,
  stdenv,
  fetchurl,
  autoPatchelfHook,
  libx11,
  libxi,
  libxkbcommon,
}:
let
  version = "0.38.0";
  # Checksums of the release tarballs, as published for v0.38.0.
  sources = {
    aarch64-linux = {
      arch = "arm64";
      sha256 = "80c9ae66bc7322052dd426c6133c96086b33894bf06c972bca8215384400b33d";
    };
    x86_64-linux = {
      arch = "x86_64";
      sha256 = "31ab9709dd91ce73677e49b9f3e75c6f0d3e4d9625c286c9e58262bfbea698dd";
    };
  };
  source = sources.${stdenv.hostPlatform.system};
in
stdenv.mkDerivation {
  pname = "cua-driver";
  inherit version;

  src = fetchurl {
    url = "https://github.com/trycua/cua/releases/download/cua-driver-rs-v${version}/cua-driver-rs-${version}-linux-${source.arch}-binary.tar.gz";
    inherit (source) sha256;
  };

  sourceRoot = ".";

  nativeBuildInputs = [ autoPatchelfHook ];
  buildInputs = [
    libx11
    libxi
    libxkbcommon
    stdenv.cc.cc.lib
  ];

  installPhase = ''
    runHook preInstall
    install -Dm755 cua-driver $out/bin/cua-driver
    install -Dm755 cua-cursor-theme $out/bin/cua-cursor-theme
    runHook postInstall
  '';

  meta = {
    description = "Desktop automation driver for computer-use agents";
    homepage = "https://github.com/trycua/cua";
    platforms = builtins.attrNames sources;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
  };
}
