# The bot desktop: Xvnc with XFCE, Chromium, and cua-driver, started by
# /opt/crumble/desktop-start.sh. Every workspace has it.
{ pkgs, ... }:
let
  # nixpkgs moves X and XFCE packages to the top level over time.
  pick = set: name: pkgs.${name} or pkgs.${set}.${name};
  xfce = pick "xfce";
  xorg = pick "xorg";
in
{
  environment.systemPackages = with pkgs; [
    tigervnc
    (xfce "xfwm4")
    (xfce "xfce4-panel")
    (xfce "xfdesktop")
    (xfce "xfconf")
    (xfce "thunar")
    (xfce "mousepad")
    (xfce "ristretto")
    (xfce "xfce4-terminal")
    chromium
    librsvg
    wmctrl
    xclip
    xdotool
    imagemagick
    socat
    dbus
    at-spi2-core
    (xorg "xprop")
    (xorg "xwininfo")
    (xorg "xdpyinfo")
    zenity
    nssTools
    adwaita-icon-theme
    hicolor-icon-theme
    (callPackage ./cua-driver.nix { })
  ];

  # at-spi-bus-launcher lives in libexec.
  environment.pathsToLink = [ "/libexec" ];

  fonts.packages = with pkgs; [
    dejavu_fonts
    noto-fonts-color-emoji
  ];

  # The session bus that dbus-launch starts finds these services.
  services.dbus.packages = [
    pkgs.at-spi2-core
    (xfce "xfconf")
  ];

  programs.gdk-pixbuf.modulePackages = [ pkgs.librsvg ];
}
