#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(awk -F'"' '/"version":/ {print $4;exit}' tauri.conf.json)
arch=$(dpkg --print-architecture)
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
mkdir -p release "$dir"/{DEBIAN,usr/{bin,lib/terntty/extensions,share/{applications,icons/hicolor/128x128/apps,polkit-1/actions}}}
install -m755 "${CARGO_TARGET_DIR:-target}/release/terntty" "$dir/usr/lib/terntty/terntty"
strip "$dir/usr/lib/terntty/terntty"
ln -s ../lib/terntty/terntty "$dir/usr/bin/terntty"
install -m644 extensions/*.{tern,json,md} "$dir/usr/lib/terntty/extensions/"
install -d "$dir/usr/share/doc/terntty"
install -m644 LICENSE "$dir/usr/share/doc/terntty/copyright"
install -m644 NOTICE "$dir/usr/share/doc/terntty/"
install -m644 icons/icon.png "$dir/usr/share/icons/hicolor/128x128/apps/terntty.png"
install -m644 packaging/app.terntty.policy "$dir/usr/share/polkit-1/actions/"
cat > "$dir/usr/share/applications/terntty.desktop" <<EOF
[Desktop Entry]
Name=TernTTY
Comment=SSH and local terminals
Exec=/usr/bin/terntty
Icon=terntty
Type=Application
Terminal=false
Categories=System;TerminalEmulator;Network;
EOF
cat > "$dir/DEBIAN/control" <<EOF
Package: terntty
Version: $version
Section: utils
Priority: optional
Architecture: $arch
Maintainer: TernTTY Contributors <64801272+Xiao-Yang6666@users.noreply.github.com>
Depends: libc6 (>= 2.35), libgtk-3-0, libwebkit2gtk-4.1-0, libayatana-appindicator3-1, libdbus-1-3, openssh-client, zenity, policykit-1 | polkitd, pkexec | policykit-1, gnome-keyring | org.freedesktop.secrets
Description: TernTTY desktop terminal with SSH, SFTP and local approval controls
EOF
chmod 755 "$dir"
dpkg-deb --build --root-owner-group "$dir" "release/TernTTY-$version-Linux-$arch.deb"
