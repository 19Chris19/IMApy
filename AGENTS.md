# IMApy development

Use Node 22. IMApy is one product with two editions in this repository.
The personal edition is ima-core, ima-login, ima-runtime and ima-agent; it must install and run
without any service component. The service edition is packages/ima-service, brought in
step by step from the former ima-qa-web-agent project; see docs/plans/one-product.md
in the repository. ima-provider-adapter is an experimental trusted-host interface,
not a deployment tool.

Dependency direction is enforced by tests/unit/package-boundaries.test.mjs. ima-core
depends on nothing. Personal and service code never import each other. The service may
use only ima-core, ima-login and ima-dispatch. ima-dispatch has no dependencies. The root package keeps zero runtime
dependencies and no workspaces. A new package needs a rule there and an explicit entry
in release/source-policy.json; the service and ima-dispatch are withheld from the personal export.

Only the eight core capability groups in README/ACCEPTANCE are in the personal alpha's
supported scope, limited to their recorded evidence. Do not promote roadmap,
experimental interfaces or partial material mapping into supported features.
Agent/Skill real use, cross-day maintenance and production migration have separate
acceptance gates; future features are subject to web feasibility and validation.

docs/ACCEPTANCE.md records every capability as really tested, only simulated or not
tested, with evidence. Move an entry up only with new evidence for that exact scope.
Records from the two former projects do not count as acceptance of the merged product.

Run `npm ci --ignore-scripts`, then build, pack and the complete offline test suite.
A change to the service also needs its own install, tests and production audit there.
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
