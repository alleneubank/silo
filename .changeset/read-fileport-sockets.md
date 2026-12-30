---
"@alleneubank/silo": patch
---

On macOS, `env --force` and `down --clean` no longer fail now and then with `SOCKET_OBSERVATION_FAILED: malformed file record` while another program holds a socket through a fileport.
