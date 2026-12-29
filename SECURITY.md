# Security

Run Crucible only in trusted repositories. Worktrees share a Git repository and host permissions. Review configuration, provider commands and verification scripts before running them. Provider calls may send code or attachments off-device and can incur charges. Use dedicated, narrowly scoped credentials.

Keep .crucible-runtime, environment files, transcripts, local paths, screenshots and tokens out of public reports. Revoke any exposed credential immediately through its issuer.

Use GitHub private vulnerability reporting if enabled. Otherwise open an issue requesting a private contact channel without exploit details, private data, or logs. For ordinary bugs provide a minimal synthetic example, platform and release version.
