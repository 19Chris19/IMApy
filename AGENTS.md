# IMApy development

Use Node 22. The IMApy install archive contains the CLI, SDK, MCP, Skill, web app, administration and HTTP API. The CLI and MCP run without starting or loading the web server. ima-provider-adapter remains an experimental trusted-host interface.

tests/unit/package-boundaries.test.mjs enforces the package dependency directions. ima-core and ima-dispatch have no package dependencies. Direct-runtime code and service code do not import each other. The service may use ima-core, ima-login and ima-dispatch. Only bin/imapy.mjs can dispatch to both CLI implementations. The root has no install-time dependencies or workspaces. List each new package in the boundary rules and release/source-policy.json, and audit the locked service dependencies bundled in the archive.

Keep supported claims within the evidence recorded for each version and capability. Agent/Skill real use, cross-day maintenance and production migration have separate acceptance gates.

docs/ACCEPTANCE.md records every capability as really tested, only simulated or not
tested, with evidence. Move an entry up only with new evidence for that exact scope.
Records from the two former projects do not count as acceptance of the merged product.

Install the root and service lockfiles with `npm ci --ignore-scripts`, then run the root build, `npm run pack:local`, and both offline test suites. CI runs the service production dependency audit.
Tests must block real upstream access and use private temporary synthetic profiles.
Import, local status and MCP startup must not log in, refresh, ask or open a browser.
Starting the service on real state checks and may refresh accounts: never do it in tests.

Real login, refresh, queries, original reads, host registration and deployment need
the human's explicit scope. Never import another profile or production pool as a
fallback. Preserve original request keys and uncertain-dispatch fences; no blind retry.
For ordinary user durable tasks and internal website-shaped tasks, the dispatcher may check the original Session
after an uncertain send and automatically send the question at most once more
in a new Session when the dispatch rules allow it.
Do not alter installed Agent configs or existing services during normal tests.
Moving service code must not change its interfaces, environment variable names or
stored data formats unless that change is the stated purpose.

Keep MIT attribution, original-source hashes and separate implementation, synthetic,
historical real, endurance and release evidence. Tool discovery is not QA acceptance.
Do not commit credentials, profiles, raw captures or real questions/answers.
