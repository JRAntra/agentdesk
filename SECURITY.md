# Security and data boundaries

AgentDesk is single-operator: anyone with the web token has the operator's access. Run it as a dedicated user on a trusted machine, bind to loopback only and use an SSH tunnel for remote access. Never publish the API, token, data folder, clones or CLI credentials.

Enroll only trusted repositories. Tests run in Docker without network, host credentials or writable host mounts, but Docker itself is privileged: use an audited image. Path checks and secret patterns cannot guarantee that personal data or secrets are detected, so review every authorized path. Model clients receive prompts, designated context, changes and review evidence for their role. Local SQLite records and clones are not encrypted.

L4 and L5 push, open PRs and request merges; repository workflows may have side effects. Grant them only where production is protected independently. Pausing a project does not cancel pushes, auto-merge requests or workflows already in GitHub.

Report vulnerabilities privately to the repository owner (GitHub private vulnerability reporting where enabled). Do not attach credentials, personal data, databases or private source code.
