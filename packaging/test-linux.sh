#!/usr/bin/env bash
set -euo pipefail

# Resolve the installed toolchain before changing HOME for the test session.
export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}"
export RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}"

test_root=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/tern-rust-tests.XXXXXXXX")
trap 'rm -rf -- "$test_root"' EXIT
export HOME="$test_root/home"
export XDG_RUNTIME_DIR="$test_root/run"
export XDG_DATA_HOME="$HOME/.local/share"
export XDG_CONFIG_HOME="$HOME/.config"
export XDG_CACHE_HOME="$HOME/.cache"
unset GNOME_KEYRING_CONTROL
install -d -m 700 "$HOME" "$XDG_RUNTIME_DIR"

dbus-run-session -- bash -e -o pipefail -c '
  # The password only unlocks the disposable keyring for this test run.
  printf %s tern-rust-tests | gnome-keyring-daemon --unlock --components=secrets >/dev/null
  exec cargo test --locked "$@"
' bash "$@"
