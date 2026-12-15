# Security and data boundaries

AgentDesk is a single-operator application. Anyone with the Web token has the operator's access. Use a dedicated unprivileged account on a trusted machine. Bind only to loopback. For remote operation use an SSH tunnel. Never publish the API, bearer token, local data folder, user profile, clone, or CLI credentials. A public website must serve only the static docs directory.

Only enroll trusted repositories. Docker is mandatory for test execution. Its CLI and daemon are privileged. Use a dedicated test host and an audited image. Tests can read the isolated clone, including Git metadata. They receive no host credentials, network, or writable host mount. Do not store secrets in tracked files. Path checks and pattern matching cannot guarantee detection of personal data or secrets. Review every path before authorization. Model clients receive prompts, designated context, generated changes and review evidence according to their configured role. Local SQLite records and clones are not encrypted by this app.

L4 and L5 interact with the target repository and its CI. A push, PR, or merge can have side effects configured outside this application. Only grant these levels on repos with reviewed workflows and independently protected production environments. Pausing a project does not cancel completed pushes, queued GitHub auto-merge requests, workflows or deployments. Stop those separately in GitHub. Keep your primary checkout clean and maintain backups.

Report vulnerabilities privately to the repository owner using GitHub private vulnerability reporting where enabled. Do not attach credentials, personally identifiable data, live database files or private source code to issues.
