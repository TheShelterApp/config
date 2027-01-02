# TheShelterApp/config

The signed configuration plane for The Shelter. `docs/*.json` are the **only** hand-edited files —
the five bundle documents (ios-config, origins, alert-thresholds, features, kill-switches) plus the
standalone **alerts-policy** (`docs/alerts-policy.json`). On push, CI validates them and signs the bundle
into `published/<env>/v1/{bundle,<doc>}.json` and the alerts-policy into `published/<env>/v1/alerts/policy.json`
(each an Ed25519 `{payload, sig, kid}` envelope over the RFC 8785 canonical bytes). Clients verify with their
compiled-in public keys; the servers never re-sign.

`alerts-policy` is **separate from the bundle**: it is a single signed doc the alerts-gateway reads from the
**data bucket** at `shelter-data-<env>/alerts/policy.json` (not `config.theshelter.app`). Its body is
validated against the gateway's `alertPolicySchema` at seal time. Until it is uploaded to the data bucket,
the gateway runs the restrictive compiled fallback (tier-2 off).

- Branch → env: `dev` → dev, `staging` → staging, `main` → prod (the `prod` environment needs 1 reviewer).
  The default branch is `main`. Edits go `dev` → `staging` → `main`; never rewrite the history of those branches.
- Version = the branch commit count (monotonic; consumers treat a lower version as a rollback).
- Freshness: the scheduled `refresh` (Mon/Thu 05:23 UTC, from `main`) re-seals the LAST PUBLISHED content of every
  env (never an unapproved push) so nothing expires (30 d, the bundle and the alerts policy).

## CI jobs (`.github/workflows/publish.yml`, `validate.yml`)

| job | trigger | runs | holds |
|---|---|---|---|
| `validate` (`validate.yml`) | every pull request | the pull request's tool (`validate`, `learn-gate`) and the workflow tests in `tools/test/` | nothing: no environment, no secret, read-only GITHUB_TOKEN |
| `learn-gate` | push to dev/staging/main | the PUSHED commit's `tools/config-tool.mjs learn-gate` | nothing: no environment, no secret, read-only GITHUB_TOKEN |
| `publish` | push to dev/staging/main, after `learn-gate` passed | git, the workflow-pinned verifier, the PUSHED commit's tool | signing key (one step: seal/seal-policy only), push credential (the `git push` only) |
| `publish-upload` | after `publish` | the workflow-pinned verifier, the PUBLISHED commit's `tools/config-tool.mjs publish`, `npx wrangler` — the branch tip is data only | `CLOUDFLARE_API_TOKEN` (read-only GITHUB_TOKEN) |
| `refresh` | Mon/Thu 05:23 UTC, dispatch | git, the workflow-pinned verifier, the PUBLISHED commit's tool — no branch-tip code | signing key (one step: seal/seal-policy only), push credential (the `git push` only) |
| `refresh-upload` | after `refresh` | like `publish-upload`, per env | like `publish-upload` |

- **What was last published** is the newest valid bundle in the branch's HISTORY of `published/<env>/v1/bundle.json`, found
  by the verifier pinned in the workflow file (`PINNED_VERIFY_MJS`, `--latest-in-history`), not by `tools/verify-envelope.mjs`
  from the checkout and not by the file at the tip. A bundle counts when a key the env trusts signed it for that env, its
  version is below the commit count of the commit that carries it, and its `gitSha` is an ancestor of that commit.
- **The refresh re-seals that publish.** When the mirror at the tip is something else, the refresh writes the published
  content over it at a new version and then ends **red**; `refresh-upload` still uploads the repaired mirror. Find out who
  changed `published/`; the next refresh is green. `publish` prints a warning in the same case and replaces the mirror.
  A rewritten history is not repaired this way (see "Both seal jobs stop" below).
- **Two commits published at the same highest version**: the refresh refuses, and one publish settles it. **No bundle under a
  trusted key** (first publish, or a rotation that dropped the old kid): the refresh fails, and `publish` continues from
  floor 0 with a warning. Publish once after such a rotation.
- **The upload jobs run published tool code only.** The branch tip is data (`published/<env>/v1`): it must be the last
  published bundle, and `tools/` is taken from that bundle's `gitSha`. The log prints `tool commit: <sha>`, then the dry-run
  plan with the exact upload commands (the transport), then the upload. So a changed `tools/config-tool.mjs` signs once
  its push is approved, and uploads once a publish of its commit has completed; a refresh alone never switches to it. For
  the same reason a new flag in the upload step must wait until the tool that knows it is published on that branch.
- `npx wrangler` (unpinned dependency tree) runs only in the upload jobs, which never see the signing key and cannot push,
  and starts in an empty directory outside the checkout. `learn-gate` is the one job that reads the network before a seal; it holds
  nothing (see "The Learn pointer and its gate" and "The emergency pointer" below), and `publish` runs only after it
  passed. The prod upload jobs run in `prod-refresh` (no second approval).
- Both seal jobs stop before the key step when the version (the branch commit count) is not above the version of the bundle
  at the tip, if a key the env trusts signed that bundle for the env: on an append-only branch the count is always higher,
  so this means a rewritten history. The refresh also stops when that bundle is newer than the newest publish that the
  history confirms: the history was rewritten without getting shorter, and the last publish is no longer found in it.
  Restore the history, or the bundle file if only that was changed. The mirror's history gives the floor of a publish and
  the source of a refresh.
- Neither seal job re-seals after a rejected push: a refresh that lost a race to a publish is dropped; a publish that lost a
  race to a refresh fails with "re-run this job"; when the commit that landed touches none of docs/, tools/, published/,
  the one mirror commit is replayed on top of it.
- Uploads run one at a time per env (concurrency group `config-upload-<env>`) and always upload the branch TIP's
  mirror; `config-tool publish` first reads the live versions and never overwrites a newer one.
- The actions are pinned to commit SHAs. Dependabot (`.github/dependabot.yml`, read from `main`) proposes updates as pull
  requests to `dev`; take each one to `staging` and `main` as well, because the scheduled refresh runs `main`'s workflow file.
- `tools/test/` runs the scripts of `publish.yml` in temporary repositories, on a fixed commit of `main` and with throwaway
  keys: `node --test tools/test/*.test.mjs`. It needs the full history (`git fetch origin main`), no network and no secret.

## Where a publish lands

After the mirror commit is pushed, the upload jobs run (with `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`,
environment secrets):

| what | where | read by |
|---|---|---|
| `alerts/policy.json` | R2 `shelter-data-<env>/alerts/policy.json` | alerts-gateway |
| each of the 6 bundle files | R2 `shelter-config-<env>/v1/<doc>.json` + immutable `v1/history/<doc>/<version>.json` | config Worker (durable source) |
| each of the 6 bundle files | KV `v1:<doc>` with metadata `{version, kid}` in the env's `shelter-config` namespace | config Worker (hot source) |
| `bundle.json` | R2 `shelter-data-<env>/config/v1/bundle.json`, `cache-control: public, max-age=300` | the app, first (then the config host) |
| the mirror | `published/<env>/v1/` in this repo (raw.githubusercontent) | config Worker (last fallback) |

`node tools/config-tool.mjs publish published/<env>/v1/ --env <env> --policy --r2 --then-kv --data-copy` does all
of it: it first verifies the policy and all six bundle files (signature under a trusted kid, doc/env binding, fresh,
one version + one kid), then reads what is live (`wrangler r2 object get … --remote --pipe`) and runs the pinned
`wrangler@4.136.0` (`r2 object put … --remote`, `kv key put … --metadata … --remote`) in the order policy → R2 → KV →
public copy. It skips (successfully, "live vN >= local vM") whatever is already live at the same or a newer version;
a bundle whose earlier publish of the same version stopped halfway is re-written, so re-running it heals. Add
`--dry-run` to verify and print the plan (shell-quoted, pasteable) without reading or uploading anything.

## Frozen by the builds that read the mirror

The builds with the third config origin (from the first App Store build on, not released on 2026-11-30; every build up to
1012 has only the two own hosts) also ask this repository for the bundle, at a URL compiled into each build:

`https://raw.githubusercontent.com/TheShelterApp/config/<main|staging|dev>/published/<prod|staging|dev>/v1/bundle.json`

- Frozen while such a build is installed: the organisation `TheShelterApp`, the repository `config`, its public visibility,
  the branches `main`, `staging` and `dev`, and the path `published/<env>/v1/bundle.json`. A rename or a transfer leaves these
  builds without their third origin unless GitHub redirects (the app follows redirects; whether GitHub redirects raw files
  after a rename was not checked).
- The app asks the mirror only after both own hosts (the static copy, then the config host) failed in the same refresh:
  at most one request per config poll. The checks are the ones of the own hosts: signature, env, version not below the
  last accepted one, freshness. `doc` must be `bundle`, so the per-document files and `alerts/policy.json` are refused there.
- The mirror commit is pushed before the upload jobs run. A phone served by the mirror can hold the new version while the own
  hosts still serve the one before: it refuses theirs as a rollback until the upload lands, then follows them again. If
  an upload fails, re-run it.
- An older signed bundle served by any of the three origins is bounded by its `maxAgeSeconds` (30 days) and by the version the
  phone has accepted.

## What every bundle must keep

- **Builds up to 1012** (997, 1000 and 1012 share one decoder) need every section and every field of the five documents
  that the schema requires: one missing or mistyped field makes them refuse the whole bundle and stay on their last good
  one, kill switches and the forced update included. Nothing existing is removed, renamed or retyped until
  `kill-switches.min_supported_build.ios` is above 1012. A new optional key is safe: they ignore it. The one exception is
  `ios-config.places_db`, which builds from 651 on already follow (see "Document notes").
- **Later builds** read each section on its own, except the permanent core. Never drop or retype it at this path (`v1`): the header
  fields `doc`, `env`, `version`, `generatedAt`, `maxAgeSeconds`; `kill-switches` `feed_disabled`,
  `community_write_mode`, `usgs_submit`, `direct_origins_provider_allowlist`, `min_supported_build.ios`; `ios-config`
  `ios_data_source`. An incompatible shape goes to a `v2` path beside `v1`, never in its place.
- **Size.** `validate` and `seal` refuse a sealed bundle above 65,536 bytes. The app refuses one above 1,048,576 bytes on
  every origin (the builds with the mirror), and that number cannot be changed on an installed phone.
- **Tier 0 of the alerts policy** stays M6.0 and 300 km, the numbers the Critical Alerts consent text compiled into the app
  states. A deliberate change needs `docs/alerts-policy.tier0-override.json` with
  `{ "minMag": <n>, "maxKm": <n>, "reason": "SHLTR-nnn ..." }` equal to the policy's tier 0; `validate` and `seal-policy` refuse
  a mismatch, and refuse the file while tier 0 has its default numbers (remove it then).
- **The direct providers** (USGS, EMSC): a build that cannot read `origins.directOrigins` falls back to on, 120 s. The switch
  that always turns them off is an empty `kill-switches.direct_origins_provider_allowlist`, not
  `origins.directOrigins.enabled`. `poll.configIntervalSeconds` and `directOrigins.minIntervalSeconds` are at most 86,400.

## Keys (never commit a private key)

| kid | role | where the private half lives |
|---|---|---|
| `cfg-2026a` | dev/staging signer (and prod until the switch) | repo-level secret `CONFIG_ED25519_PRIVATE` |
| `cfg-2026d` | prod signer after the switch | `prod` + `prod-refresh` environment secret `CONFIG_ED25519_PRIVATE`, variable `CONFIG_KID=cfg-2026d` |
| `cfg-2026e` | standby | the owner's Apple Passwords only — never uploaded until a rotation |

The workflow signs with `--kid ${{ vars.CONFIG_KID || 'cfg-2026a' }}`. Every consumer — the platform keyring
(`packages/domain/src/keyring.ts`), the iOS `EmbeddedKeys`, the workflow's pinned verifier (`PINNED_VERIFY_MJS` in
`.github/workflows/publish.yml`) and `tools/verify-envelope.mjs` here — must trust a kid BEFORE anything signs with
it. Before each mirror push, CI self-checks every freshly sealed file with the pinned verifier (kid must equal
`CONFIG_KID`, version the one just sealed) — and, in `publish`, with the approved tool's `publish --dry-run` — in a
step without the key, so a secret that does not match `CONFIG_KID` fails the job instead of reaching devices. The
`refresh` trust check accepts a published bundle signed by any kid of the env's trusted set: today
{cfg-2026a, cfg-2026d, cfg-2026e} for dev and staging and {cfg-2026d, cfg-2026e} for prod (re-keyed 2026-09-26:
cfg-2026b/c were lost with an unopenable encrypted volume before they signed anything and are no longer trusted).

**Done at owner step O-4 (2026-09-26):** prod signs with `cfg-2026d` from v31; `cfg-2026a` is no longer trusted for
prod anywhere (pinned verifier, `tools/verify-envelope.mjs`, platform keyring, config Worker, iOS prod builds).

**Open (CFG-9, owner):** `cfg-2026a` is still a REPOSITORY-level secret, and the `dev` and `staging` environments have
no deployment branch policy, so a workflow on any branch of this repo can read the dev/staging signing key. The fix
is GitHub settings only (no code change; the workflow already reads `secrets.CONFIG_ED25519_PRIVATE`, and an
environment secret takes precedence over a repository secret of the same name):

1. Settings → Environments → `dev` → Environment secrets → Add: `CONFIG_ED25519_PRIVATE` = the cfg-2026a PKCS#8 PEM
   (Apple Passwords). Same for `staging`. (`CONFIG_KID` needs no variable there: the default is `cfg-2026a`.)
2. Settings → Environments → `dev` → Deployment branches and tags → Selected branches and tags → add `dev` and
   `main`. `staging`: add `staging` and `main`. `main` is needed because the scheduled `refresh` and
   `refresh-upload` run their dev and staging legs from `main` (GitHub runs schedules only from the default branch);
   without it every refresh of dev and staging is refused and their bundles expire in 30 days.
3. Prove both paths: Actions → config → Run workflow (branch `main`) — the refresh and refresh-upload legs of all three
   envs are green; then any push to `dev` (e.g. the next doc edit) — publish and publish-upload are green.
4. Settings → Secrets and variables → Actions → Repository secrets → remove `CONFIG_ED25519_PRIVATE`. Until this step
   the repository-level copy stays readable from any branch, so the finding stays open. (If step 3 fails, the
   repository copy is still there to fall back to: put back the branch policies' previous state, investigate.)
5. Optional: the same environment-only treatment for `CONFIG_KID` if a repository variable exists (it is not secret).

Sources (accessed 2026-10-06): an environment secret wins over a repository secret of the same name
(https://docs.github.com/en/actions/reference/security/secrets); a deployment branch rule is matched against the
workflow run's `GITHUB_REF`, which for `schedule` is the default branch
(https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments,
https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule).

## The bundled tool

`tools/config-tool.mjs` is the bundled signer/publisher (from the platform repo's `@shelter/config-tool`).
Regenerate it from the platform repo root (esbuild is a transitive dependency there, reachable through pnpm's
hidden hoist):

```sh
node_modules/.pnpm/node_modules/.bin/esbuild packages/config-tool/src/cli.ts --bundle --format=esm \
  --platform=node --outfile=../config/tools/config-tool.mjs
```

then run `node tools/config-tool.mjs validate docs/` here. When the platform checkout or this one is a git worktree,
pass the ABSOLUTE path of the checkout you will commit as `--outfile`: the relative path above writes into whichever
`config` directory sits next to the platform checkout. Name the platform commit the tool was built from in the commit
message, and land the same tool on `dev`, `staging` and `main` (cherry-pick the one commit; never merge `dev` into
`main`, `published/**` differs per branch). A schema change in the platform (a field added or
retired) lands here together with the doc edit it requires, in one commit, so every commit validates.
`tools/verify-envelope.mjs` is hand-written and dependency-free (node:crypto only).

## Local use

```sh
node tools/config-tool.mjs validate docs/
CONFIG_ED25519_PRIVATE="$(cat key.pem)" node tools/config-tool.mjs seal docs/ --env dev --version 1 --kid cfg-2026a --out published/dev/v1/
CONFIG_ED25519_PRIVATE="$(cat key.pem)" node tools/config-tool.mjs seal-policy docs/alerts-policy.json --env dev --version 1 --kid cfg-2026a --out published/dev/v1/
node tools/verify-envelope.mjs published/dev/v1/bundle.json --doc bundle --env dev --print version
node tools/config-tool.mjs publish published/dev/v1/ --env dev --policy --r2 --then-kv --data-copy --dry-run
node tools/config-tool.mjs keygen cfg-2027a   # prints { kid, privatePkcs8Pem, publicKeyBase64 } — run it offline
```

## Document notes

- `kill-switches`: `push_alerts` / `live_activities` are retired (platform plan D-17) — the signed alerts policy's
  `killSwitches.fanout` / `killSwitches.liveActivities` are the push authority — but they STAY (`true`) for now:
  every iOS build cut before the round-3 merge decodes them as required, and a bundle without them is rejected there
  (those devices would freeze on their last-good config). `validate` prints a WARNING for them. Delete both (and the
  platform's deprecated schema fields) once no such build is installed. `notice` is `null` or
  `{ id, severity: info|warning, title: {en, ru?}, body: {en, ru?}, url?, until_epoch_sec? }`, and stays `null` for
  the same reason (pre-round-3 builds decode a different notice shape);
  `min_supported_build.ios` is a CFBundleVersion floor (the app's build number is the git commit count).
  `news_disabled` / `videos_disabled` (optional booleans, absent = `false`; platform decision D-25) are the per-feed
  kill switches: `true` hides the News or the Videos feed in the app while every other feed keeps working. Builds
  that predate them ignore the keys (the app decodes this doc with a keyed container).
  `usgs_disabled` (optional boolean, absent = `false`, 2026-11-27) switches the USGS "Did You Feel It?" contribution
  off in the app: no form after a report and no consent dialog. `usgs_submit` stays the gate for background
  submission (the app submits only while a verified bundle says `true`); builds that predate `usgs_disabled` ignore it.
  `podcasts_disabled` (optional boolean, absent = `false`, 2026-11-30) is the same switch for the Podcasts feed. Every build
  up to 1012 ignores it.
- `kill-switches.off` (optional, 2026-11-30; every build up to 1012 ignores it): up to 32 entries
  `{ "name", "min_build"?, "max_build"?, "min_os"?, "max_os"? }` that switch one feature off. `name` is one of `emsc_socket`,
  `ai_event_summary`, `ai_stats_summary`, `ai_headline_review`, `map_metal_layers`, `news_preview`, `area_history`,
  `ai_guide_ask` ("Ask the guides" in Prepare, SHLTR-109, 2026-12-02), `usgs_dyfi` (the USGS "Did You Feel It?"
  responses on the map, SHLTR-196, 2027-01-02); a misspelt name fails `validate`. A build that does not know a name
  keeps its entries and switches nothing off with them, so a new name can be signed before the build that reads it
  ships. Every bound is inclusive and a missing one is open; `min_os` / `max_os` are `"major.minor"` and the patch is
  ignored (`"27.1"` covers 27.1.3). An entry with no bound switches the feature off for everyone. A feature is off
  when any entry with its name matches the device; two entries with one name are two ranges. There is no percentage.
  A build skips an entry that has a key it does not know, and the feature stays on there: when a later schema adds a
  new kind of bound, add a second, plain entry limited by `max_build` for the builds before it.
- **Aiming a notice** (`notice.min_build`, `notice.max_build`, optional, inclusive, 2026-11-30). **An old build ignores both
  keys and shows the notice whatever they say**: every build up to 1012, and any later one made before the reader. A
  `max_build` at or above the last such build does what it says ("please update"). A `min_build`, or a `max_build` below
  that build, does not keep the notice off the old builds: nothing can. Write the text so that it is true on them too, or wait
  until `min_supported_build.ios` is past them. The same holds for any key added to `notice` later: the builds before
  it show the notice. A build with the reader drops a notice whose bound is malformed, and shows no bounded notice when it
  cannot read its own build number. The text is `en` and optionally `ru`.
- `ios-config.regions_db`: `{ version, url, size_bytes, sha256 }` of the offline region-tiles bundle (copy the
  values from `region-tiles/regions-db.json`; `size_bytes`/`sha256` are of the `.gz`, sha256 lowercase hex).
- `ios-config.places_db` (optional, 2026-11-30): the offline place-names pack. The value is
  `region-tiles/places-db.json` **verbatim, at the released tag** (`bundle-places-1.0.0` today): both parts, `core` and
  `detail`, three URLs each. Builds from 651 on already follow it, and a usable signed pointer always wins over the compiled
  one. The 1.0.0 value equals the pointer compiled into builds 651 to 1012, so it changes nothing there; any other
  value is a live change on installed phones, and a pointer without `detail` would stop that part on all of them. Never
  shorten it, and never copy it from a branch. When a build ships a newer compiled pack, move `places_db` in the same release or raise `PlacesPointer.minimumVersion`, otherwise that build keeps the old names. Check before a commit:

  ```sh
  diff <(git -C ../region-tiles show bundle-places-1.0.0:places-db.json | jq -S .) <(jq -S .places_db docs/ios-config.json)
  ```
- `ios-config.learn` (optional, 2026-11-27): the Learn pack pointer. See "The Learn pointer and its gate" below.
- `ios-config.emergency` (optional, not published yet): the pin of the emergency numbers. See "The emergency pointer" below.
- `ios-config.safety_text` (optional, not published yet): withdrawn safety sentences. See "Safety withdrawals" below.
- `ios-config.content_hidden` (optional, 2026-11-30; every build up to 1012 ignores it): single items the app leaves out of its
  News, Videos and Podcasts. It can hide nothing else. `video_ids` (YouTube ids, 11 characters, at most 100),
  `podcast_ids` (Apple collection ids, numbers, at most 100), `news_hosts` (at most 50: the host of the story's `<source url>`
  exactly as the feed has it, lowercase, `www.` included). A host must match exactly, so `example.com` does not hide
  `www.example.com`. This repository and the bundle are public: an entry is readable by anyone.
- `ios-config.videos` (optional): the Videos tab's channel list. The app itself reads each channel's public YouTube
  RSS, so editing this changes every installed app's Videos list without a release.
  `{ channels: [{ id, title, lang, iconURL?, country? }], windowDays?, maxItems? }`: `id` is the `UC…` channel id (`UC` + 22
  characters of `[A-Za-z0-9_-]`, the key of `youtube.com/feeds/videos.xml?channel_id=…`), 1–50 channels with unique
  ids; `title` is 1–100 characters (shown only when a feed names no channel); `lang` is two lowercase letters
  (ISO 639-1); `iconURL` (optional, https, ≤ 512 characters) is the channel avatar — the `og:image` of
  `m.youtube.com/channel/<id>`, read once when the channel is curated — with which the app never scrapes the channel
  page for the avatar (without it the app reads the page, then falls back to the channel's initials; a stale URL
  falls back the same way, so refresh it here when YouTube changes it). `country` (optional, since 2026-10-17,
  SHLTR-123) is the ISO 3166-1 alpha-2 code (two uppercase letters) of the organisation's home country, not of its
  audience or of the YouTube account's country setting; the app groups its Videos filter by it (countries, then the
  channels in each), and builds that predate the field ignore it. `windowDays` 1–30 (the app defaults to 7;
  this doc sets 14 since 2026-10-01, owner decision) is how long an upload stays in the list, and the list's end
  line names it ("No more 14-day videos"; builds before 274 ignore the field and keep 7). `maxItems` 1–200 (the app
  defaults to 60) caps the list. A device picks up a new bundle within a config poll (`poll.configIntervalSeconds`,
  900 s); a changed channel set then makes its next
  Videos load refresh at once instead of waiting out the 30-minute pause. Without the field the app uses its compiled
  list (builds up to 467: the 14 channels this doc carried on 2026-09-27; from build 476 (iOS pr12/videos) on: the
  26 English channels it carried on 2026-09-30, without DW News and the two Russian channels); older builds ignore
  the key. The schema is `packages/domain/src/config/ios-config.ts` in the platform repo.
  Curation rule (owner, 2026-09-30): official seismology / geology / tsunami institutions, wire services and
  established public or national broadcasters; no pop-science, no clickbait, no state-propaganda outlets and no
  organisation Russia lists as "undesirable" (DW since 2025-12, RFE/RL since 2024-02). Exception (owner,
  2026-10-01): DW News is listed again, the owner accepting the risk of Deutsche Welle's "undesirable" status in
  Russia. Re-check the register (the Ministry of Justice list; its ru.wikipedia mirror) for every other channel
  before adding it. Before adding a channel, also check that its RSS has uploads within the last 60 days and that
  its titles are English or Russian: the app shows only the
  uploads whose TITLE passes its earthquake keyword filter (English + Russian patterns, `VideoFeedLogic.swift`; the
  description lead is read only for the channel ids compiled into its `scienceChannelIDs`, without the institutions'
  own names). `lang`: builds from 476 (iOS pr12/videos) on show a channel only when its `lang` is `en` or the app's
  language (English channels reach everyone, Russian ones only the Russian app); builds 467 and older ignore `lang`
  and show every listed channel to every user, so a Russian channel shows its (earthquake) Russian titles in the
  English app too. The owner listed BBC News Russian and Euronews in Russian on 2026-10-01 knowing that testers
  may still run such a build.
- `alerts-policy`: tiers use the `default` sound (no custom sound ships). `flags.criticalAlerts` (true since 2026-10-06,
  round 18, after Apple granted the Critical Alerts entitlement to `app.theshelter.ios.app` only) lets the gateway send
  a device's FIRST tier-0 alert of a quake (M6.0+ within 300 km, never a revision, an update or a test) at the critical
  interruption level when the device opted in (caps bit 4, set only by an entitled production build after the user
  turned the switch on). On dev and staging it has no effect: those apps are not entitled, so no device there carries
  the bit. Setting it to `false` is the critical-only off switch (every alert still goes out Time Sensitive);
  `killSwitches.fanout` still stops everything. The full rule: platform `docs/design/alert-gateway.md` §16.
- `features` (CFG-2): the app reads two flags, `quiz_compare` (absent = off) and `offline_place_titles` (absent = on); every
  other one is RESERVED: nothing reads `community_reports_v2`, `apple_sign_in` or `region_overlay`. A new switch for an
  app feature is a `kill-switches.off` name, not a flag. Keep the `flags` map (every entry well formed) and `auth`: every
  iOS build up to 1012 decodes both as required, and a bundle without either fails
  to decode on every one of them (they keep their last good config, kill switches included). Either can go only after
  a build that decodes it leniently has become the `kill-switches.min_supported_build.ios` floor. `region_overlay` is
  `false` while the app draws the overlay unconditionally: set it to `enabled: true, rollout: 100` before any build
  starts reading it. A new flag does nothing until a client that reads it ships.

## The Learn pointer and its gate

The Learn courses ship as one immutable JSON pack per release on the public data bucket, at
`https://<data host>/v1/content/learn/<sha256>.json` (published by the platform's Learn lane, never by this repo).
`docs/ios-config.json` points at it:

```json
"learn": {
  "packs": [{ "schema": 1, "version": 12, "urls": ["https://data.theshelter.app/v1/content/learn/<sha256>.json"],
              "size_bytes": 203114, "sha256": "<sha256>", "min_build": 950 }],
  "course_floor": { "firstAidBasics": 13 }
}
```

- `packs`: 1 to 4 entries. `schema` 1–99 is the pack format, `version` the pack version, `size_bytes` (at most
  2,000,000) and `sha256` (lowercase hex) are of the decoded pack bytes, and `min_build` (optional) is the lowest
  CFBundleVersion that may use the entry. The app takes the highest `schema` it supports whose `min_build` it meets.
- `urls`: 1 to 3, each https, on `data.theshelter.app`, `data-staging.theshelter.app` or `data-dev.theshelter.app`,
  with the path exactly `/v1/content/learn/<that entry's sha256>.json`, no query, no fragment, no port and no
  duplicate. `validate` enforces this shape; the gate below also requires the env's OWN data host (dev:
  `data-dev`, staging: `data-staging`, prod: `data.theshelter.app`).
- `course_floor` (optional): course id (camelCase, `^[a-z][A-Za-z0-9]{1,63}$`) → the lowest pack version that may show
  that course. Raising it hides a faulty course on every device within one config poll, from cached and bundled packs
  alike, without a download; the course comes back once a pack at or above the floor is installed.
- Each env's pointer lives on its own branch: `dev` and `staging` point at the review pack on their own bucket, `main`
  at the prod pack. Copy the values from the Learn lane's output for that env.

**Kill switch: remove `learn`.** A verified bundle without `learn` makes the app use only its bundled courses, delete
its cached packs and send no content request (within about 20 minutes: the config poll plus the 300 s public copy).
Rollback ladder, mildest first: raise one `course_floor`; point back to an earlier sha (pack keys are never deleted);
remove `learn`; raise `kill-switches.min_supported_build.ios`.

**The gate (`learn-gate` job).** On every push, before `publish` may sign:

```sh
node tools/config-tool.mjs learn-gate docs/ --env <dev|staging|prod> --published published/<env>/v1/ios-config.json [--summary <file>]
```

1. No `learn` in `docs/ios-config.json`: pass at once, offline. Removing `learn` therefore always passes.
2. Always, offline: the pointer matches the schema and every URL is on the env's own data host.
3. `learn` equal to the `learn` inside the signed mirror `published/<env>/v1/ios-config.json` (signature verified
   against the embedded keyring; freshness not checked): pass, offline. Any error reading or verifying the mirror
   counts as changed.
4. Changed: every URL is fetched (up to 3 retries on network errors, 429 and 5xx) and the gate fails on a definite
   mismatch: decoded length ≠ `size_bytes`, sha256 ≠ `sha256`, the pack's `schema` or `version` ≠ the entry's, any
   other HTTP status (404 included), and on prod a pack whose `env` is not `prod` or a course whose `stage` is not
   `released`. A data host that stays unreachable after the retries fails too: re-run the job, or remove `learn`.

Limit: step 3 compares with the signed mirror file of the event commit. It checks the signature, not that the file is the
last publish, so "unchanged" means "equal to a pointer that was published before". Read the docs diff before approving
and treat a change under `published/` in a pull request as an error: only the workflow writes there.

The job summary lists, per pack, each course's stage and its old and new `contentHash`, and a text diff of the changed
fields against the previously published pack. It is informational: the prod reviewer reads it before approving the
`publish` job; nothing in it fails the gate. Run the same command locally before opening a pull request that changes
`learn`.

## The emergency pointer

`ios-config.emergency` pins the emergency numbers document by sha256. A build with the reader downloads that document and
no other, and shows the newer of its verified copy and the bundled one (by `generatedAt`). Without a pointer it makes no
request and keeps what it has. Builds up to 1012 ignore the pointer and read the unsigned
`v1/content/emergency/numbers.json`, which the platform keeps publishing for them. No env carries a pointer yet.

```json
"emergency": { "urls": ["https://data.theshelter.app/v1/content/emergency/<sha256>.json"],
               "size_bytes": 426620, "sha256": "<sha256>", "generated_at": "2026-11-30T00:00:00Z" }
```

- `urls`: 1 to 3, https, path exactly `/v1/content/emergency/<that sha256>.json`, and the env's OWN data host (the gate), so one URL
  per env is possible today. `size_bytes` at most 2,000,000; `generated_at` is the document's `generatedAt`, whole seconds.
- **Process** (the platform's `docs/runbooks/emergency.md`): the platform push publishes the document to the three data
  buckets and prints one pointer per env at the end of each publish job. Copy each pointer to its own branch, in the order `dev`,
  `staging`, `main`, one pull request each, after the document is live on that env. A number on a phone does not change until this
  second step: the config change is part of the fix. Locally first: `validate`, then the `learn-gate` command above.
- **The gate** is a second clause of the `learn-gate` job (same command, always run beside the Learn clause; either failing
  fails the job). No `emergency`, or one equal to the signed mirror's: pass, offline. Changed: every URL is fetched
  and must have the size, the sha256, a valid schema, the same `generatedAt` as `generated_at`, and a stamp at most one
  hour ahead. When the published pointer has another sha, `generated_at` must be later than the published one, and every country
  of the published document must be in the new one. The job summary lists the changed numbers by country: read it.
- **Do not change `learn` and `emergency` in one commit.** One job checks both, so a data host that does not answer for one
  holds back the other.
- **Rollback is forward**: the earlier document is stamped again, published, and the pointer moves to it. A pointer moved
  back to an older document is refused by the gate.
- **Removing a country on purpose** takes two pushes: remove `emergency` (always passes), then add the new pointer.
- **Removing `emergency` is not a kill switch**: phones keep the copy they have. The pinned objects are never deleted.

## Safety withdrawals

`ios-config.safety_text.withdrawn` replaces single safety sentences compiled into the app by the compiled neutral line of their
scope. It carries no text of its own: nothing here can write a sentence onto a phone, or add, remove or reorder a step.
Builds up to 1012 ignore it.

```json
"safety_text": { "withdrawn": [{ "id": "w-gas-1", "scope": "safety_guide", "key": "<the exact compiled English sentence>",
                                 "ref": "SHLTR-166", "added": "2026-12-01", "retire_when_build": 1040 }] }
```

- At most 24 entries. `scope` is `first_aid`, `safety_guide`, `tsunami`, `emergency_sheet` or `safety_stories`. `key` is the exact
  String Catalog key (1 to 700 characters, nothing trimmed). `id` and `(scope, key)` are unique. `ref` is an issue id, never a
  person's name: this repository and the bundle are public. `added` is bookkeeping. `retire_when_build` (optional) is
  the first build whose compiled text carries the fix.
- `validate` and `seal` check every entry against `tools/safety-keys.json`: the sentences each build that can withdraw
  them holds, exported by the iOS repository. Without the file a withdrawal is refused. With it, a
  key that no listed build holds is refused, and so is a protected sentence (a fault in one is fixed by a build). The quiz, the
  checklists, the disclaimers and the "call first" line cannot be withdrawn.
- `validate` prints every card that holds the sentence, whole, with the neutral line in place. Read the whole card, and the
  quiz questions and neighbouring steps that still refer to the sentence, before merging.
- An entry works only where a build still holds exactly that sentence; a build with corrected text ignores it. A phone
  shows the change within about 20 minutes of the upload, on the next screen that is opened, and keeps it offline without
  an age limit. Rollback: remove the entry.
- **Never reshape it.** The path `ios-config.safety_text.withdrawn` and the string type of `scope` and `key` cannot change: an
  entry or a section that a build cannot read withdraws nothing there. Anything new is an added key, which older builds ignore.
- `validate` warns when no supported build shows the sentence, or when `min_supported_build.ios` has reached
  `retire_when_build`: remove the entry then. At 24 entries the answer is a build with corrected text.

## Who reads each knob (CFG-8, as of 2026-11-30)

**iOS** = the app (builds 437–1012; "≥ N" is the first build that reads it, "next" is the first build above 1012 with
the reader: the first App Store build), **api** = the api Worker, **gateway** = the alerts-gateway, **validate** = a rule
`config-tool validate` / `seal-policy` checks before signing. **Informational** = signed and served but read by nothing at
run time: editing it changes no behaviour. **Reserved** = meant for a consumer that is not built yet. The config Worker
serves every document and reads none of its fields. Every field stays while a build in use decodes it as required ("What
every bundle must keep"). The platform spec `docs/tdd/specs/platform-ports-config.md` ("Who reads each signed knob") has
the table of 2026-10-06, with references; where the two differ, this one is newer.

| Document · knob | Read by |
|---|---|
| ios-config · `ios_data_source` | iOS (the data-source override) |
| ios-config · `feed_disabled` | iOS (builds < 532 read only this copy); validate: equals `kill-switches.feed_disabled` (CFG-1) |
| ios-config · `poll.configIntervalSeconds`, `poll.jitterFraction` | iOS (config poll cadence, at least 60 s); validate: at most 86,400 |
| ios-config · `poll.manifestIntervalSeconds` | informational |
| ios-config · `api.base` | iOS (the quiz comparison; every other client has its env's api host compiled in) |
| ios-config · `api.healthPath`, `api.timeoutMs` | informational |
| ios-config · `data.base` | iOS (Stories and the community map; builds up to 1012 also the emergency numbers) |
| ios-config · `data.manifestPath`, `data.statusPath` | informational |
| ios-config · `staleness.*` | informational (freshness comes from the feed's status.json); validate: stale > delayed |
| ios-config · `reports.*` | informational (compiled in the app and the api); validate: `coarseningCellMeters` = 1000 |
| ios-config · `tiles.*` | informational (superseded by `regions_db`) |
| ios-config · `regions_db`, `videos` | iOS |
| ios-config · `places_db` | iOS ≥ 651 (a usable signed pointer wins over the compiled one); validate (shape, `core` present) |
| ios-config · `learn` (`packs[]`, `course_floor`) | iOS (builds with the Learn pack client); validate (URL shape); `learn-gate` (host, pack match) |
| ios-config · `emergency` | iOS next; validate (URL shape); `learn-gate` (host, document match, date, countries) |
| ios-config · `content_hidden` (`video_ids`, `podcast_ids`, `news_hosts`) | iOS next; validate (formats) |
| ios-config · `safety_text.withdrawn` | iOS next (`scope` and `key` only); validate (`tools/safety-keys.json`) |
| origins · `ladder`, `backoff` | informational (read only by the OriginLadder module, which the app does not use) |
| origins · `directOrigins.enabled`, `.minIntervalSeconds`, `.jitterFraction` | iOS ≥ 532; validate: `minIntervalSeconds` at most 86,400 |
| origins · `directOrigins.providers` | informational (URLs are compiled); validate: each name is in the allowlist |
| alert-thresholds · all | informational; validate: bands ascending |
| features · `flags.quiz_compare` | iOS ≥ 805 (absent = off) |
| features · `flags.offline_place_titles` | iOS ≥ 651 (absent = on; not in the document today) |
| features · other `flags.*` | reserved (above) |
| features · `auth.providers` | informational |
| kill-switches · `feed_disabled` | iOS ≥ 532 (the authority) |
| kill-switches · `news_disabled`, `videos_disabled`, `usgs_submit`, `usgs_disabled`, `min_supported_build.ios`, `notice` | iOS |
| kill-switches · `podcasts_disabled`, `off[]`, `notice.min_build`, `notice.max_build` | iOS next (older builds ignore them and show a bounded notice) |
| kill-switches · `community_write_mode` | iOS and api (the server write gate) |
| kill-switches · `direct_origins_provider_allowlist` | iOS ≥ 532; validate |
| kill-switches · `min_supported_build.watchos` | informational (the Watch app reads no config) |
| kill-switches · `push_alerts`, `live_activities` | retired, read by nothing; kept for pre-round-3 builds |
| alerts-policy · `globalMinMag`, `maxAlertAgeSec`, `radiusByMagnitude`, `cellMarginKm`, `tiers`, `quietHoursOverrides`, `revision` | gateway; validate (ranges, order, the tier 0 numbers) |
| alerts-policy · `liveActivity.maxUpdatesPerActivity`, `.endAfterQuietSec`, `.maxLifetimeSec`, `.staleAfterSec`, `.aftershockRadiusKm` | gateway |
| alerts-policy · `liveActivity.minOs`, `fanout.*`, `apns.activeKid`, `apns.topic` | informational (the gateway uses compiled page sizes and its own `APNS_KEY_ID` / `APNS_TOPIC`); validate: apns formats |
| alerts-policy · `killSwitches.*`, `flags.broadcastChannels`, `flags.criticalAlerts` | gateway (`flags.criticalAlerts` since 2026-10-06: the first tier-0 alert of a quake to an opted-in device at the critical level) |
| alerts-policy · `flags.testPush`, `flags.watchStandalone` | reserved (no test-alert route or standalone Watch registration is built) |
