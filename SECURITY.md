# Security

Please use [GitHub private vulnerability reporting](https://github.com/Xiao-Yang6666/TernTTY/security/advisories/new) for confidential reports. 请勿在公开 Issue 中发布敏感信息。

Include the affected release, platform, expected behavior, observed behavior and a minimal example using fictional data. Remove passwords, API tokens, private keys, hostnames, terminal history and backup files.

## Trust boundaries

- MCP controls apply only to requests routed through TernTTY. Limit the underlying SSH account separately. Review command requests and target hosts before approval.
- Verify a plugin author's signing key before first use. Signatures identify a key and do not guarantee a plugin's conclusions.
- Backup encryption covers exported archives. Local settings and command snippets may contain sensitive text. Do not store secrets in snippets or share an in-use portable directory.
- Verify release file checksums and keep a separate copy of your backup password. Desktop releases currently lack publisher certificates.
