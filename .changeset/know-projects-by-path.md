---
"@alleneubank/silo": minor
---

A project is now its folder's path, and its generated files are disposable. A deleted or edited `.localnet.env`, `.silo.lock` or kubeconfig is written again with the same ports and name, a changed disk number no longer matters, and a copied folder gets ports of its own. An interrupted CI export no longer blocks cleanup. The first command that changes a project of silo 1.4 converts it, and 1.4 then refuses that project: run `silo down --delete-cluster --clean` before going back.
