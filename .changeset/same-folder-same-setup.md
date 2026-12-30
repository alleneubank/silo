---
"@alleneubank/silo": major
---

The same folder and the same `silo.toml` now give the same setup, whatever shell starts it.

- **Breaking:** `env`, `up`, `ci` and `down` ignore `SILO_PROFILE`, `TILT_PORT`, `COMPOSE_*` and `K3D_*` from the shell, and a warning names them. Choose a profile with `--profile`, name `TILT_PORT` in `[ports]`, and set Compose and k3d variables in the Tiltfile. Other variables pass through, and `silo run` passes all of them.
- **Breaking:** a changed name, profile or `silo.toml` applies without `--force` once the project is stopped, and ports whose setting did not change keep their numbers. An edit of comments or order changes nothing. The codes `CONFIG_CHANGED` and `PROFILE_SWITCH` are gone. `--force` chooses all ports again and drops the stored profile.
- A folder without a given name gets the same name each time. After `down --clean` and a new start it finds the data in its named volumes, unless another project took the name meanwhile. An existing project keeps its name until `down --clean`.
- A `.env` file in the project's folder reaches Tilt only when silo starts in that folder.
