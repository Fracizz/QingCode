---
name: hubctl
description: Manage QingCode Hub with hubctl. Use when adding or switching local Hub configurations, checking connectivity to multiple Hubs, viewing or revoking devices, or creating, listing, or deactivating regular accounts on a server.
---

# QingCode Hub Management

Use `hubctl hub list` to verify names, addresses, and the current selection (asterisk). If hubctl is not installed, use `go run . ctl` in the repository's `apps/hub` directory instead of `hubctl`. See `hubctl --help` for all options.

- To check all statuses, use `hubctl status --all --json`. When some connections fail, still report the successful results.
- To check a specific Hub, use `hubctl devices list --hub NAME --json`. For a single operation, use `--hub NAME`; only use `hubctl hub use NAME` when the user asks to switch the default.
- To import and persist a configuration, use `hubctl hub add NAME --login-file FILE`. The first added Hub is selected automatically. `hubctl hub remove NAME --yes` deletes only the local configuration.
- Before revoking a device, verify the Hub it belongs to and the full device ID, then use `hubctl devices revoke ID --hub NAME --yes`.

## Managing Regular Accounts on a Server

When accessing a Hub server from the local machine, use the executable in its directory according to the `sshctl` skill by default. First use `sshctl search -s HOST` to confirm the target from the host inventory, then use `sshctl exec` to inspect the Hub instance and manage accounts. Use `sshctl scp` to upload management tools and retrieve login configuration files. Directly invoke `ssh` or `scp` only when the user explicitly requests it.

Verify the instance's data directory, management address, and Hub service user, then run the following commands on the target server as that service user. The locally selected Hub does not affect these commands.

```sh
hubctl users list --data DIR
hubctl users create USER --data DIR --host HOST --port PORT --out FILE
hubctl users disable USER --data DIR --yes
```
Usernames start with a lowercase letter and contain only lowercase letters, digits, underscores, and hyphens, up to 40 characters long. Write the login code to a new private file and provide the file or its path upon delivery; do not print the login code or local configuration contents in chat or logs. Use `--yes` only when the user explicitly requests the corresponding operation; disabling an account revokes all of its devices.
