# Developing AgentDesk

Use Node 22.23+ and npm ci. Run npm start for the local dashboard or npm run mac on macOS. See README.md for installation and SECURITY.md for the trust model.

Read PROTOCOL.md before changing persisted data. Keep the project ID stable. Share only reviewed summaries and never include credentials, local logs or private project data. Run npm test, then npm run smoke with Chromium installed. When changing the native app, build it and check the bundled MCP service as well.
