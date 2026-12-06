Test-only TLS for the Docker mail servers (test/support/mail-servers.ts): the server refuses mail and calendar
logins without TLS (security audit 2026-12-03, #13/#23), so GreenMail and Radicale serve this certificate for
127.0.0.1. `ca.pem` signed it; its key was discarded, so nothing else can be signed by it. The test run trusts it
through NODE_EXTRA_CA_CERTS (package.json's `test`; Bun reads it only at start). Never used outside the tests.
