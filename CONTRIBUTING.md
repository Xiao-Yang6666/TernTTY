# Contributing to TernTTY

欢迎提交小而完整的改动。界面当前使用简体中文，Issue 和 PR 可用中文或英文。

## Local checks

Install stable Rust, Node.js 22 and the [platform prerequisites](docs/guide.md#发行包构建).

```sh
npm ci
npm run build
node --test tests/extensions.test.mjs
python -B tests/docker_logs.py
cargo fmt --all --check
cargo test --workspace --locked
cargo clippy --workspace --locked --all-targets -- -D warnings
```

The UI suite (`node tests/ui.mjs`) uses Microsoft Edge with a mock backend. Run `npm run screenshots` to regenerate documentation screenshots with synthetic data. Some Rust tests need the OS credential store. Remote integration tests are ignored by default. Only run them on a machine you control and have designated for testing.

## Where to start

- **Themes and widgets** · [JSON format](extensions/README.md). Include a screenshot with fictional hostnames.
- **Tools** · [Rust SDK](https://github.com/Xiao-Yang6666/TernTTY-Plugins/blob/main/plugins/README.md). Use a community namespace and your own signing key stored outside this repository. Submit source and tests. Do not commit private keys or replace the release public key.
- **Core** · Terminal backends live in `src/terminal*.rs`. Agent decisions live in `src/policy.rs`. Storage and merge rules live in `src/store.rs` and `src/backup/`. Frontend source lives in `ui/`.

Explain the user-visible change, list the platforms tested and include a regression test when practical. Keep personal paths, tokens, SSH configuration, actual hostnames, backup archives and generated build directories out of commits. For confidential reports see [SECURITY.md](SECURITY.md).

Contributions are covered by the project [MITNC-1.0 license](LICENSE). By contributing, you agree that your submission remains subject to the license terms and the notice and flow-down requirements in Section 1.
