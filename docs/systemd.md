# User service

[Template](../examples/bridge-delivery.service) for a dedicated Linux worker. It is not installed or enabled by Bridge. Keep disabled for EIRONA. The unit contains --apply and is intended only after acceptance. Set the actual absolute WorkingDirectory and PATH for node, git, gh, codex, zip, unzip, flock, bwrap and optional rclone. The configured service account must have its own authorized login. No credentials in the unit. BRIDGE_ISOLATED_WORKER is deliberately unset. Only declare it after verifying the isolated execution environment. Use the same XDG_STATE_HOME for CLI and service.

```bash
install -Dm644 examples/bridge-delivery.service "$HOME/.config/systemd/user/bridge-delivery.service"
systemd-analyze --user verify "$HOME/.config/systemd/user/bridge-delivery.service"
systemctl --user daemon-reload
systemctl --user status bridge-delivery.service
journalctl --user -u bridge-delivery.service -n 40
```

Only after owner activation, use `systemctl --user enable --now bridge-delivery.service`. An enabled service polls every two minutes while active. SIGTERM is forwarded to the worker. Restart on failure waits 90 seconds. A paused project stays paused.

```bash
systemctl --user stop bridge-delivery.service
systemctl --user disable bridge-delivery.service
rm -- "$HOME/.config/systemd/user/bridge-delivery.service"
systemctl --user daemon-reload
```

Removal leaves the database, worktrees, approvals and artifacts intact.
