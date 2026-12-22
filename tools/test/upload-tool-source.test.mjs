// Which config-tool the two upload jobs run: the one at the last published commit, never the one at the branch tip.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { BASE_SOURCE, OLDER, PUBLISH_YML, job, stepScript, tempRepo } from './workflow.mjs'

const JOBS = ['publish-upload', 'refresh-upload']
const PROD = 'published/prod/v1/bundle.json'
const TOOL = 'tools/config-tool.mjs'
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const take = (name) => stepScript(name, 'Take the tool from the last published commit')
const plan = (name) => stepScript(name, 'Show the upload plan')
const upload = (name) => stepScript(name, 'Upload the tip mirror')

for (const name of JOBS) {
  test(`${name}: an unpublished tool at the tip is not the one that runs`, (t) => {
    const repo = tempRepo(t)
    const marker = join(repo.runnerTemp, 'marker')
    const markerTool = `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(marker)}, 'ran')\n`
    const npmrc = 'registry=https://registry.invalid/\n'
    repo.commit('unpublished tool', { [TOOL]: markerTool, '.npmrc': npmrc, 'package.json': '{}' })
    const res = repo.step(take(name), { ENV: 'prod' })
    assert.equal(res.code, 0, res.out)
    const published = repo.git('rev-parse', BASE_SOURCE.sha)
    assert.match(res.out, new RegExp(`^tool commit: ${published}$`, 'm'))
    const { UPLOAD } = repo.exported()
    assert.equal(sha256(readFileSync(join(UPLOAD, 'tool', TOOL))), sha256(repo.show(published, TOOL)))
    assert.deepEqual(readdirSync(join(UPLOAD, 'cwd')), [])

    // For real, without a credential. Only the marker counts: the fixed bundle expires, and the dry run then refuses it.
    repo.step(plan(name), { ENV: 'prod', UPLOAD })
    assert.equal(existsSync(marker), false)

    // Then with a stand-in for node that prints where it was started and with what.
    const bin = join(repo.dir, '..', 'bin')
    repo.put('../bin/node', '#!/bin/sh\necho "cwd: $(pwd)"\nfor a in "$@"; do echo "arg: $a"; done\n')
    repo.step(`chmod +x ${bin}/node`)
    for (const script of [plan(name), upload(name)]) {
      const run = repo.step(script, { ENV: 'prod', UPLOAD, PATH: `${bin}:${process.env.PATH}` })
      assert.equal(run.code, 0, run.out)
      const lines = run.out.split('\n')
      assert.ok(lines[0].endsWith('/cwd'), lines[0])
      assert.equal(lines[1], `arg: ${UPLOAD}/tool/${TOOL}`)
      assert.equal(lines[3], `arg: ${UPLOAD}/data/published/prod/v1/`)
    }
  })

  test(`${name}: a mirror that is not the last publish is not uploaded`, (t) => {
    const repo = tempRepo(t)
    repo.commit('older', { [PROD]: repo.show(OLDER.commit, PROD) })
    const res = repo.step(take(name), { ENV: 'prod' })
    assert.equal(res.code, 1)
    assert.match(res.out, /is not the last published bundle/)
    assert.equal(repo.exported().UPLOAD, undefined)
  })
}

test('both upload jobs take and start the tool with the same scripts', () => {
  for (const script of [take, plan, upload]) assert.equal(script(JOBS[0]), script(JOBS[1]))
})

test('the jobs that hold a credential start no tool from the checkout', () => {
  for (const name of ['publish', 'refresh', ...JOBS]) {
    for (const line of job(name)) if (/\bnode\b.*config-tool\.mjs/.test(line)) assert.match(line, /node "\$(SRC|UPLOAD\/tool)\/tools\/config-tool\.mjs"/)
  }
  for (const name of JOBS) assert.doesNotMatch(job(name).join('\n'), /CONFIG_ED25519_PRIVATE|contents: write/)
})

test('each secret is given to its own steps only', () => {
  const count = (text) => PUBLISH_YML.split(text).length - 1
  assert.equal(count('${{ secrets.CONFIG_ED25519_PRIVATE }}'), 2)
  assert.equal(count('${{ secrets.CLOUDFLARE_API_TOKEN }}'), 2)
  for (const [name, step] of [['publish', 'Seal '], ['refresh', 'Re-seal ']]) assert.match(stepScript(name, step), /config-tool\.mjs" seal /)
})

test('pull requests are validated by a workflow of its own, for every path', () => {
  assert.doesNotMatch(PUBLISH_YML, /pull_request/)
  const yml = readFileSync(new URL('../../.github/workflows/validate.yml', import.meta.url), 'utf8')
  assert.match(yml, /^on:\n {2}pull_request:\n\npermissions:$/m)
})
