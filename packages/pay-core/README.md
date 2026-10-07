# @protocol-01/pay-core

**Status (2026-10-07): internal, v1 only. Not published on npm (`"private": true`; `npm view @protocol-01/pay-core`
answered 404 on 2026-10-07).** It holds the chain adapter interface, the asset catalog and the worker transport of the
web app's older stealth code (v1), shared with the paused browser extension. The v2 private balance does not depend on
it: a partner integrating Styx v2 uses `@protocol-01/pool-core` (see its README). No change is planned here beyond what
the v1 screens of the web app still need.
