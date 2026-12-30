---
"@alleneubank/silo": major
---

The same folder and the same `silo.toml` now give the same setup, whatever shell starts it.

- **Breaking:** `env`, `up`, `ci` and `down` ignore `SILO_PROFILE`, `TILT_PORT`, `COMPOSE_*` and `K3D_*` from the shell, and a warning names them. Choose a profile with `--profile`, name `TILT_PORT` in `[ports]`, and set Compose and k3d variables in the Tiltfile. Other variables pass through, and `silo run` passes all of them.
- **Breaking:** a changed name, profile or `silo.toml` applies without `--force` once the project is stopped, and ports whose setting did not change keep their numbers. An edit of comments or order changes nothing. The codes `CONFIG_CHANGED` and `PROFILE_SWITCH` are gone. `--force` chooses all ports again and drops the stored profile.
- A folder without a given name gets the same name each time. After `down --clean` and a new start, the data in its named volumes is there again. Existing projects keep their names.
