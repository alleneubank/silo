---
"@alleneubank/silo": patch
---

Allow `silo env`, `silo env --force`, `silo up`, `silo down`, and `silo down --clean` to proceed when generated files or their nested output folders (such as `.localnet.env`, `.silo.lock`, `build/.localnet.env`, or `.localnet/kubeconfig`, including shared folders recreated empty) were deleted externally (for example by `git clean -fdx`), on both unchanged and changed volume device numbers (`st_dev`), whenever the project folder is proved by an intact generated file or matching path, inode, and recorded directory creation time (`rootBirthtimeNs`). `env` and `down` recreate env/lock files, `up` writes kubeconfig, and `down --clean` retires without recreating deleted folders.

- Require root proof before clearing missing receipts on both same and changed `st_dev` (blocking twin volumes reusing `st_dev` and inode), while keeping read-only inspection and executor completion recording working for 1.4.x records without `rootBirthtimeNs`.
- Rebind unpublished out-of-root targets (such as `~/.kube/<cluster>` before `up`) across device-number changes, while refusing missing published files on unprovable separate volumes with steps that work whether another volume or the original volume is attached.
- Publish into absent targets atomically with `link` + `unlink` (falling back to `O_EXCL` create on filesystems without hard links such as ExFAT/FUSE), with two-link crash recovery, and discard silo's own pending temporary files directly during `down --clean`.
- Print only exact existing recorded file paths in `ROOT_CONFLICT` (never a generic `~/.kube` default), omit `silo release` when a launch has no completion, and let `silo release <id>` fold completions, inspect moved Compose roots without `realpathSync`, prove absent Docker resources, and list any remaining objects by `kind/name (id)`.
