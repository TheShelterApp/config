// Which published content the refresh re-seals, and which version floor a publish uses (publish.yml, PINNED_VERIFY_MJS and
// the steps that call it). Run from anywhere: node --test tools/test/*.test.mjs
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { BASE, BASE_SOURCE, OLDER, job, pinnedVerifier, replaceOnce, stepScript, tempRepo, throwawayKey } from './workflow.mjs'

const PROD = 'published/prod/v1/bundle.json'
const DEV = 'published/dev/v1/bundle.json'
const latest = (env, print, ref = 'HEAD') => ['--latest-in-history', `published/${env}/v1/bundle.json`, '--ref', ref, '--doc', 'bundle', '--env', env, '--print', print]
const source = (repo, s = BASE_SOURCE) => `${repo.git('rev-parse', s.sha)} ${s.version}`
const locate = () => stepScript('refresh', 'Locate the last published')
const sync = () => stepScript('publish', 'Sync to the branch tip')
const MIRROR_FILES = ['bundle', 'ios-config', 'origins', 'alert-thresholds', 'features', 'kill-switches', 'alerts/policy'].map((d) => `published/prod/v1/${d}.json`)
const mirrorAt = (repo, commit) => Object.fromEntries(MIRROR_FILES.map((p) => [p, repo.show(commit, p)]))

// A dev branch with signed fixtures: `publish(version?)` commits a bundle whose gitSha is the commit below it.
function devRepo(t) {
  const repo = tempRepo(t, { branch: 'dev' })
  const key = throwawayKey()
  const publish = ({ version = Number(repo.git('rev-list', '--count', 'HEAD')), gitSha = repo.git('rev-parse', 'HEAD') } = {}) => {
    repo.commit(`publish dev v${version}`, { [DEV]: key.envelope({ doc: 'bundle', env: 'dev', version, gitSha }) })
    return { version, gitSha }
  }
  return { repo, key, publish, verifier: key.trustedBy('dev') }
}

test('the source is the bundle at the tip when the tip is the last publish', (t) => {
  const repo = tempRepo(t)
  assert.deepEqual(repo.verify(latest('prod', 'source')), { code: 0, stdout: source(repo), stderr: '' })
  assert.deepEqual(repo.verify(latest('prod', 'floor')), { code: 0, stdout: '110', stderr: '' })
  assert.equal(repo.verify([PROD, '--doc', 'bundle', '--env', 'prod', '--print', 'source']).stdout, source(repo))
})

test('an older bundle at the tip does not change the source', (t) => {
  const repo = tempRepo(t)
  repo.commit('older mirror', { [PROD]: repo.show(OLDER.commit, PROD) })
  assert.equal(repo.verify([PROD, '--doc', 'bundle', '--env', 'prod', '--print', 'source']).stdout, source(repo, OLDER))
  assert.equal(repo.verify(latest('prod', 'source')).stdout, source(repo))
  assert.equal(repo.verify(latest('prod', 'floor')).stdout, '110')
})

test('an older bundle that arrives through a merge does not change the source', (t) => {
  const repo = tempRepo(t)
  const newer = repo.git('rev-parse', 'HEAD')
  repo.git('checkout', '-q', '-b', 'side', OLDER.commit)
  repo.commit('side work', { 'note.txt': 'x' })
  repo.git('merge', '-q', '-s', 'ours', '-m', 'merge', newer)
  assert.equal(repo.verify([PROD, '--doc', 'bundle', '--env', 'prod', '--print', 'source']).stdout, source(repo, OLDER))
  assert.equal(repo.verify(latest('prod', 'source')).stdout, source(repo))
})

test('a missing, broken or foreign bundle at the tip is skipped', (t) => {
  const repo = tempRepo(t)
  const envelope = JSON.parse(repo.show(BASE, PROD))
  for (const [name, content] of [
    ['bad signature', JSON.stringify({ ...envelope, sig: `AAAA${envelope.sig.slice(4)}` })],
    ['not JSON', '{'],
    ['null', 'null'],
    ['another document', repo.show(BASE, 'published/prod/v1/features.json')],
    ['above 1 MiB', ' '.repeat(1024 * 1024 + 1)],
  ]) {
    repo.commit(name, { [PROD]: content })
    assert.equal(repo.verify(latest('prod', 'source')).stdout, source(repo), name)
  }
  rmSync(join(repo.dir, PROD))
  repo.commit('no mirror')
  assert.equal(repo.verify(latest('prod', 'source')).stdout, source(repo), 'deleted')
})

test('one publish that reaches the branch twice, by a commit and by a merge, is not a conflict', (t) => {
  const repo = tempRepo(t, { at: '2c241b8' })
  const res = repo.verify(latest('prod', 'source'))
  assert.equal(res.code, 0, res.stderr)
  assert.match(res.stdout, /^[0-9a-f]{40} 90$/)
})

test('a version that is not below the commit count of its commit does not count', (t) => {
  const { repo, publish, verifier } = devRepo(t)
  const good = publish()
  const goodBundle = repo.show('HEAD', DEV)
  publish({ version: 999999999 })
  publish({ version: Number(repo.git('rev-list', '--count', 'HEAD')) + 1 })
  const counts = () => {
    assert.equal(repo.verify(latest('dev', 'source'), verifier).stdout, `${good.gitSha} ${good.version}`)
    assert.equal(repo.verify(latest('dev', 'floor'), verifier).stdout, String(good.version))
  }
  const syncTip = () => {
    repo.push()
    return repo.step(sync(), { PINNED_VERIFY_MJS: verifier, ENV: 'dev', BRANCH: 'dev', GITHUB_SHA: repo.git('rev-parse', 'HEAD') })
  }
  // At the tip such a bundle stops the publish; once the file is restored, its place in the history does not.
  counts()
  publish({ version: 999999999 })
  const stopped = syncTip()
  assert.equal(stopped.code, 1, stopped.out)
  assert.match(stopped.out, /is not above the published v999999999/)
  assert.deepEqual(repo.exported(), {})
  repo.commit('restore', { [DEV]: goodBundle })
  counts()
  const res = syncTip()
  assert.equal(res.code, 0, res.out)
  assert.doesNotMatch(res.out, /::warning::/)
  assert.equal(repo.exported().VERSION, repo.git('rev-list', '--count', 'HEAD'))
})

test('a shortened branch history stops publish and refresh before anything is sealed', (t) => {
  for (const [name, parent] of [['the last commits squashed into one', ['-p', 'HEAD~12']], ['the whole branch squashed into one commit', []]]) {
    const repo = tempRepo(t)
    repo.git('reset', '-q', '--hard', repo.git('commit-tree', ...parent, '-m', 'squashed', 'HEAD^{tree}'))
    repo.git('push', '-q', '--force', 'origin', 'HEAD:refs/heads/main')
    const count = repo.git('rev-list', '--count', 'HEAD')
    assert.ok(Number(count) <= BASE_SOURCE.version, name)
    for (const [step, script] of [['publish', sync()], ['refresh', locate()]]) {
      const res = repo.step(script, { ENV: 'prod', BRANCH: 'main', REF: 'main', GITHUB_SHA: repo.git('rev-parse', 'HEAD') })
      assert.equal(res.code, 1, `${name}, ${step}: ${res.out}`)
      assert.match(res.out, new RegExp(`::error::v${count} .* is not above the published v110 — the branch history was rewritten`), `${name}, ${step}`)
      assert.deepEqual(repo.exported(), {}, `${name}, ${step}`)
    }
  }
})

test('refresh, locate step: a history rebuilt at the same length stops when it no longer confirms the bundle at the tip', (t) => {
  // Re-creates every commit of `range` with the same tree and the same (re-created) parents, so only the ids change.
  const rebuild = (range) => {
    const repo = tempRepo(t)
    const [head, count] = [repo.git('rev-parse', 'HEAD'), repo.git('rev-list', '--count', 'HEAD')]
    const ids = new Map()
    for (const line of repo.git('rev-list', '--topo-order', '--reverse', '--parents', range).split('\n')) {
      const [commit, ...parents] = line.split(' ')
      ids.set(commit, repo.git('commit-tree', ...parents.flatMap((p) => ['-p', ids.get(p) ?? p]), '-m', `rebuilt ${commit}`, `${commit}^{tree}`))
    }
    repo.git('reset', '-q', '--hard', ids.get(head))
    assert.equal(repo.git('rev-list', '--count', 'HEAD'), count, range)
    assert.equal(repo.git('rev-parse', 'HEAD^{tree}'), repo.git('rev-parse', `${head}^{tree}`), range)
    return { repo, res: repo.step(locate(), { ENV: 'prod', REF: 'main' }) }
  }
  // The commit that v110 names is still there: the last publish is confirmed and refreshed as usual.
  const kept = rebuild('HEAD~2..HEAD')
  assert.equal(kept.res.code, 0, kept.res.out)
  assert.equal(kept.repo.exported().PUBLISHED_SHA, kept.repo.git('rev-parse', BASE_SOURCE.sha))
  // It was re-created: only older publishes are confirmed.
  for (const range of ['HEAD~3..HEAD', 'HEAD~6..HEAD']) {
    const { repo, res } = rebuild(range)
    assert.equal(res.code, 1, `${range}: ${res.out}`)
    assert.match(res.out, /::error::the prod bundle at the tip of main is v110, above the newest publish that the history of main confirms \(v\d+\) — the branch history was rewritten/, range)
    assert.deepEqual(repo.exported(), {}, range)
  }
  // Every commit was re-created: no publish is confirmed.
  const whole = rebuild('HEAD')
  assert.notEqual(whole.res.code, 0, whole.res.out)
  assert.deepEqual(whole.repo.exported(), {})
})

test('a gitSha that is not an ancestor of the commit does not count', (t) => {
  const { repo, publish, verifier } = devRepo(t)
  const good = publish()
  const elsewhere = repo.git('commit-tree', '-m', 'elsewhere', 'HEAD^{tree}')
  publish({ gitSha: elsewhere })
  publish({ gitSha: 'ab'.repeat(20) })
  publish({ gitSha: '0'.repeat(40) })
  assert.equal(repo.verify(latest('dev', 'source'), verifier).stdout, `${good.gitSha} ${good.version}`)
})

test('two commits at the highest version: refresh refuses, publish continues, and that publish settles it', (t) => {
  const { repo, publish, verifier } = devRepo(t)
  const { version } = publish()
  publish({ version })
  const vars = { PINNED_VERIFY_MJS: verifier, ENV: 'dev', REF: 'dev', BRANCH: 'dev' }
  const refused = repo.step(locate(), vars)
  assert.notEqual(refused.code, 0)
  assert.match(refused.out, /was published from 2 different commits/)
  assert.equal(repo.exported().PUBLISHED_SHA, undefined)
  repo.push()
  const res = repo.step(sync(), { ...vars, GITHUB_SHA: repo.git('rev-parse', 'HEAD') })
  assert.equal(res.code, 0, res.out)
  const next = publish()
  assert.equal(repo.verify(latest('dev', 'source'), verifier).stdout, `${next.gitSha} ${next.version}`)
})

test('no bundle under a trusted key: refresh fails, publish uses floor 0 with a warning', (t) => {
  const repo = tempRepo(t)
  const rotated = replaceOnce(pinnedVerifier(), "prod: ['cfg-2026d', 'cfg-2026e']", "prod: ['cfg-2026e']")
  const refresh = repo.step(locate(), { PINNED_VERIFY_MJS: rotated, ENV: 'prod', REF: 'main' })
  assert.notEqual(refresh.code, 0)
  assert.match(refresh.out, /signed by a key prod trusts \(cfg-2026e\); publish once/)
  const publish = repo.step(sync(), { PINNED_VERIFY_MJS: rotated, ENV: 'prod', BRANCH: 'main', GITHUB_SHA: repo.git('rev-parse', 'HEAD') })
  assert.equal(publish.code, 0, publish.out)
  assert.match(publish.out, /::warning::no published prod bundle/)
  assert.equal(repo.exported().VERSION, repo.git('rev-list', '--count', 'HEAD'))
})

test('a history that cannot be read is an error, not an empty history', (t) => {
  const repo = tempRepo(t)
  for (const print of ['source', 'floor']) assert.notEqual(repo.verify(latest('prod', print, 'no-such-ref')).code, 0)
})

test('the single-file form keeps its checks and output', (t) => {
  const repo = tempRepo(t)
  const file = (...rest) => repo.verify([PROD, '--doc', 'bundle', '--env', 'prod', ...rest])
  assert.equal(file().code, 0)
  assert.equal(file('--print', 'version').stdout, '110')
  assert.equal(file('--print', 'git-sha').stdout, repo.git('rev-parse', BASE_SOURCE.sha))
  assert.equal(file('--kid', 'cfg-2026d', '--version', '110').code, 0)
  for (const bad of [['--kid', 'cfg-2026e'], ['--version', '109'], ['--print', 'floor'], ['--print', 'other']]) assert.equal(file(...bad).code, 1, bad.join(' '))
  assert.equal(repo.verify([PROD, '--doc', 'features', '--env', 'prod']).code, 1)
  assert.equal(repo.verify([PROD, '--doc', 'bundle', '--env', 'dev']).code, 1)
  assert.equal(repo.verify(['--doc', 'bundle', '--env', 'prod']).code, 1)
})

test('refresh, locate step: an intact mirror is not reported', (t) => {
  const repo = tempRepo(t)
  const res = repo.step(locate(), { ENV: 'prod', REF: 'main' })
  assert.equal(res.code, 0, res.out)
  const { PUBLISHED_SHA, VERSION, MIRROR_ALTERED } = repo.exported()
  assert.deepEqual({ PUBLISHED_SHA, VERSION, MIRROR_ALTERED }, { PUBLISHED_SHA: repo.git('rev-parse', BASE_SOURCE.sha), VERSION: repo.git('rev-list', '--count', 'HEAD'), MIRROR_ALTERED: undefined })
})

test('refresh, locate step: a mirror that is not the last publish is re-sealed from that publish and reported', (t) => {
  for (const [name, change] of [
    ['the whole older mirror', (repo) => repo.commit('older', mirrorAt(repo, OLDER.commit))],
    ['only an older policy', (repo) => repo.commit('older', { 'published/prod/v1/alerts/policy.json': repo.show(OLDER.commit, 'published/prod/v1/alerts/policy.json') })],
    ['no bundle', (repo) => { rmSync(join(repo.dir, PROD)); repo.commit('none') }],
  ]) {
    const repo = tempRepo(t)
    change(repo)
    const res = repo.step(locate(), { ENV: 'prod', REF: 'main' })
    assert.equal(res.code, 0, `${name}: ${res.out}`)
    const { PUBLISHED_SHA, MIRROR_ALTERED } = repo.exported()
    assert.deepEqual({ PUBLISHED_SHA, MIRROR_ALTERED }, { PUBLISHED_SHA: repo.git('rev-parse', BASE_SOURCE.sha), MIRROR_ALTERED: '1' }, name)
    assert.match(res.out, /::error::the prod mirror at the tip of main is not the last published v110/, name)
  }
})

test('refresh, all steps: an older mirror is replaced by the last published content at a new version', (t) => {
  const repo = tempRepo(t)
  const key = throwawayKey()
  repo.commit('older', mirrorAt(repo, OLDER.commit))
  repo.push()
  const vars = { PINNED_VERIFY_MJS: key.trustedBy('prod'), ENV: 'prod', REF: 'main', CONFIG_KID: key.kid, GH_TOKEN: 'x' }
  for (const step of ['Locate the last published', 'Re-seal ', 'Self-check every re-sealed file', 'Commit the refreshed mirror and push it']) {
    const res = repo.step(stepScript('refresh', step), { ...vars, ...repo.exported(), ...(step === 'Re-seal ' && { CONFIG_ED25519_PRIVATE: key.pem }) })
    assert.equal(res.code, 0, `${step}: ${res.out}`)
  }
  repo.git('fetch', '-q', 'origin')
  assert.equal(repo.verify(latest('prod', 'source', 'origin/main'), vars.PINNED_VERIFY_MJS).stdout, `${repo.git('rev-parse', BASE_SOURCE.sha)} ${repo.exported().VERSION}`)
  const body = (commit, path) => JSON.parse(Buffer.from(JSON.parse(repo.show(commit, path)).payload, 'base64').toString('utf8'))
  assert.ok(body(BASE, PROD).docs['kill-switches'])
  assert.deepEqual(body('origin/main', PROD).docs, body(BASE, PROD).docs)
  const policy = 'published/prod/v1/alerts/policy.json'
  assert.deepEqual(body('origin/main', policy).policy, body(BASE, policy).policy)
  assert.equal(body('origin/main', policy).maxAgeSeconds, 2592000)
})

test('refresh: the last step ends the job red after a repair', () => {
  const lines = job('refresh')
  const last = lines.findLastIndex((l) => l.startsWith('      - '))
  assert.match(lines[last], /End red when the mirror/)
  assert.equal(lines[last + 1], "        if: ${{ always() && env.MIRROR_ALTERED == '1' }}")
  assert.match(stepScript('refresh', 'End red when the mirror'), /^exit 1$/m)
})

test('publish, sync step: an older mirror at the tip neither lowers the floor nor stops the publish', (t) => {
  const repo = tempRepo(t)
  const head = repo.commit('older', mirrorAt(repo, OLDER.commit))
  repo.push()
  const res = repo.step(sync(), { ENV: 'prod', BRANCH: 'main', GITHUB_SHA: head })
  assert.equal(res.code, 0, res.out)
  assert.match(res.out, /::warning::the prod mirror at the tip of main is not the last published v110/)
  assert.equal(repo.verify(latest('prod', 'floor')).stdout, '110')
  assert.equal(repo.exported().VERSION, repo.git('rev-list', '--count', 'HEAD'))
})

test('refresh, push step: only a newer publish counts as "a publish landed meanwhile"', (t) => {
  const push = stepScript('refresh', 'Commit the refreshed mirror and push it')
  // The refresh sealed something, and `other` reached the branch before its push.
  const race = (repo, vars, sealed, other) => {
    const start = repo.git('rev-parse', 'HEAD')
    other()
    repo.push()
    repo.git('reset', '-q', '--hard', start)
    repo.put(sealed, 'sealed by this run')
    return repo.step(push, { GH_TOKEN: 'x', VERSION: '1', ...vars })
  }
  const prod = tempRepo(t)
  prod.step(locate(), { ENV: 'prod', REF: 'main' })
  const older = race(prod, { ENV: 'prod', REF: 'main', PUBLISHED_SHA: prod.exported().PUBLISHED_SHA }, PROD, () => prod.commit('older', { [PROD]: prod.show(OLDER.commit, PROD) }))
  assert.equal(older.code, 1, older.out)
  assert.match(older.out, /no newer publish, landed on main meanwhile/)

  const { repo, publish, verifier } = devRepo(t)
  const { gitSha } = publish()
  repo.step(locate(), { PINNED_VERIFY_MJS: verifier, ENV: 'dev', REF: 'dev' })
  const newer = race(repo, { ENV: 'dev', REF: 'dev', PUBLISHED_SHA: gitSha }, DEV, () => { repo.commit('docs', { 'note.txt': 'x' }); publish() })
  assert.equal(newer.code, 0, newer.out)
  assert.match(newer.out, /::notice::a publish landed on dev meanwhile/)
})

test('both seal jobs seal the alerts policy for 30 days', () => {
  for (const name of ['publish', 'refresh']) {
    const seals = job(name).filter((l) => l.includes('config-tool.mjs" seal-policy'))
    assert.equal(seals.length, 1)
    assert.match(seals[0], / --max-age 2592000 /)
  }
})
