# dsh-lan-bootstrap

Served-page bootstrap for a reverse-proxied DeepSeek Harness web UI.

## Why this exists

The web UI reaches this deployment through non-loopback origins — `dsh.hs.keynez.link` behind nginx + Authelia, and a plain-HTTP LAN entrance. Two client checks key off the page origin:

- connection clients compute `isLoopback` from the browser hostname unless `__DSH_TRANSPORT__.ownsHost` is set (only the desktop carrier and worker runtime set it; served pages never do), so Host-backed settings clients drop to in-memory mode — the models and settings pages stay empty and nothing persists;
- `crypto.randomUUID` exists only in secure contexts, so on the plain-HTTP entrance every RPC id mint throws.

The bootstrap injected by this plugin declares `ownsHost: true` (only when `__DSH_TRANSPORT__` is absent) with a plain `fetch` passthrough, and polyfills `crypto.randomUUID`. Gateway authentication (token door, Authelia 2FA) is unchanged — this only fixes what the page itself must carry.

## Scope

Bind host and Host trust are **not** this plugin's business: the profile-layer `cordis.patch.yml` webserver row pins the loopback bind behind the local TCP forwarder, and the CLI `--trusted-host` declares the domain authority. There is no `Config`: nothing is tunable.

## Install (per instance)

`link:` dependency plus a `bundles` entry in the profile `package.json` (idle-recap pattern):

```diff
  "dependencies": {
+   "dsh-lan-bootstrap": "link:/home/keynez/repos/dsh-lan-bootstrap",
-   "dsh-web-lan-access": "^1.3.2",
  }
  "dsh": { "profile": { "bundles": [
+   "dsh-lan-bootstrap",
-   "dsh-web-lan-access",
  ] } }
```

Then `pnpm install` in the profile directory and restart the instance. Because the bundle is a local repo, no store reinstall can ever revert the patch file.

## Verify

```sh
curl -s -L "http://127.0.0.1:<entrance port>/?token=<latest>" | grep dsh-lan-bootstrap
```

Functional check over the domain: the models and settings pages load and settings persist across reload.

## Upgrade caveat

The `ownsHost` declaration is the one step beyond official page semantics (upstream reserves the global for desktop/worker transports). After each dsh upgrade, re-verify the models/settings pages over the domain; symptom of breakage: pages go blank or settings stop persisting.

## Origin

Bootstrap script and `tapIndex` approach derived from [AcidGr/dsh-web-lan-access](https://github.com/AcidGr/dsh-web-lan-access) (MIT) — trimmed to the insert-only role this deployment needs.
