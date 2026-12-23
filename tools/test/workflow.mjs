// Helpers for the tests of .github/workflows/publish.yml: they read the script text out of the workflow file and run it in
// a temporary repository, so the tests cover the text that CI runs and not a copy of it. No dependencies.
import { execFileSync, spawnSync } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
export const PUBLISH_YML = readFileSync(join(ROOT, '.github', 'workflows', 'publish.yml'), 'utf8')

// A commit of main whose mirror holds prod v110, published from B1D50F7. The tests never look at a live branch, so what
// a branch holds today cannot turn them red.
export const BASE = 'acb1c79'
export const BASE_SOURCE = { sha: 'b1d50f7', version: 110 }
export const OLDER = { commit: '4583286', sha: 'a84a439', version: 75 }

const indent = (line) => line.length - line.trimStart().length

// The text of the YAML block scalar that starts at lines[at] ("key: |").
function block(lines, at) {
  if (!lines[at].endsWith(': |')) throw new Error(`not a block scalar: ${lines[at]}`)
  const body = []
  for (const line of lines.slice(at + 1)) {
    if (line.trim() !== '' && indent(line) <= indent(lines[at])) break
    body.push(line)
  }
  const margin = Math.min(...body.filter((l) => l.trim() !== '').map(indent))
  return `${body.map((l) => l.slice(margin)).join('\n').trimEnd()}\n`
}

export function pinnedVerifier() {
  const lines = PUBLISH_YML.split('\n')
  return block(lines, lines.indexOf('  PINNED_VERIFY_MJS: |'))
}

// The lines of one job, from its key to the next job.
export function job(name) {
  const lines = PUBLISH_YML.split('\n')
  const start = lines.indexOf(`  ${name}:`, lines.indexOf('jobs:'))
  if (start < 0) throw new Error(`no job ${name}`)
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((l) => /^ {2}[a-z][a-z-]*:$/.test(l))
  return rest.slice(0, end < 0 ? undefined : end)
}

// The `run: |` script of the one step of a job whose name starts with `prefix`.
export function stepScript(jobName, prefix) {
  const lines = job(jobName)
  const starts = lines.flatMap((l, i) => (l.startsWith(`      - name: ${prefix}`) ? [i] : []))
  if (starts.length !== 1) throw new Error(`${starts.length} steps "${prefix}" in ${jobName}`)
  const run = lines.indexOf('        run: |', starts[0])
  const next = lines.findIndex((l, i) => i > starts[0] && l.startsWith('      - '))
  if (run < 0 || (next >= 0 && run > next)) throw new Error(`step "${prefix}" has no run block`)
  return block(lines, run)
}

// A throwaway key, and the pinned verifier with that key added to one env's trust list.
export function throwawayKey(kid = 'cfg-test') {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64')
  return {
    kid,
    pem: privateKey.export({ format: 'pem', type: 'pkcs8' }),
    envelope: (body) => {
      const payload = Buffer.from(JSON.stringify(body))
      return JSON.stringify({ payload: payload.toString('base64'), sig: sign(null, payload, privateKey).toString('base64'), kid })
    },
    trustedBy: (env, verifier = pinnedVerifier()) =>
      replaceOnce(replaceOnce(verifier, 'const KEYS = {\n', `const KEYS = {\n  '${kid}': '${raw}',\n`), `  ${env}: [`, `  ${env}: ['${kid}', `),
  }
}

export function replaceOnce(text, from, to) {
  if (text.split(from).length !== 2) throw new Error(`expected exactly one "${from}"`)
  return text.replace(from, () => to)
}

// A temporary repository that shares this clone's objects, with `branch` checked out at `at`, and an `origin` beside it.
export function tempRepo(t, { branch = 'main', at = BASE } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'config-workflow-test-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const dir = join(tmp, 'work')
  const origin = join(tmp, 'origin.git')
  const runnerTemp = join(tmp, 'runner')
  const githubEnv = join(tmp, 'github-env')
  const bin = join(tmp, 'bin')
  mkdirSync(runnerTemp)
  mkdirSync(bin)
  writeFileSync(githubEnv, '')
  // The runner's GNU tar reads its input to the end; the tar of macOS can stop at the end-of-archive mark, and then
  // `git archive | tar -x` sometimes fails under pipefail. This wrapper reads the rest, so a local run is like CI.
  const tar = execFileSync('bash', ['-c', 'command -v tar'], { encoding: 'utf8' }).trim()
  writeFileSync(join(bin, 'tar'), `#!/bin/bash\n"${tar}" "$@"\ncode=$?\ncat > /dev/null\nexit $code\n`, { mode: 0o755 })
  const objects = join(execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: ROOT, encoding: 'utf8' }).trim(), 'objects')
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' }
  const git = (...argv) => execFileSync('git', argv, { cwd: dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 26 }).trim()
  for (const [path, bare] of [[origin, true], [dir, false]]) {
    execFileSync('git', ['init', '-q', '-b', branch, ...(bare ? ['--bare'] : []), path], { env })
    appendFileSync(join(path, bare ? 'objects' : '.git/objects', 'info', 'alternates'), `${objects}\n`)
  }
  git('reset', '-q', '--hard', at)
  git('remote', 'add', 'origin', origin)
  git('push', '-q', 'origin', `HEAD:refs/heads/${branch}`)

  const put = (path, content) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  return {
    dir, runnerTemp, git, put,
    commit(message, files = {}) {
      for (const [path, content] of Object.entries(files)) put(path, content)
      git('add', '-A')
      git('commit', '-q', '-m', message)
      return git('rev-parse', 'HEAD')
    },
    show: (commit, path) => execFileSync('git', ['show', `${commit}:${path}`], { cwd: dir, env, maxBuffer: 1 << 26 }),
    push: () => git('push', '-q', 'origin', `HEAD:refs/heads/${branch}`),
    // Runs one step the way the runner does (bash -e), with GITHUB_ENV and RUNNER_TEMP; `env` adds the job's variables.
    step(script, vars = {}) {
      const res = spawnSync('bash', ['-e', '-c', script], {
        cwd: dir, encoding: 'utf8',
        env: { ...env, PINNED_VERIFY_MJS: pinnedVerifier(), PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: runnerTemp, GITHUB_ENV: githubEnv, ...vars },
      })
      return { code: res.status, out: `${res.stdout}${res.stderr}` }
    },
    // What the steps so far wrote to GITHUB_ENV.
    exported: () => Object.fromEntries(readFileSync(githubEnv, 'utf8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])),
    // Runs a pinned verifier on this repository.
    verify(argv, verifier = pinnedVerifier()) {
      const file = join(runnerTemp, 'verifier-under-test.mjs')
      writeFileSync(file, verifier)
      const res = spawnSync(process.execPath, [file, ...argv], { cwd: dir, env, encoding: 'utf8' })
      return { code: res.status, stdout: res.stdout.trim(), stderr: res.stderr.trim() }
    },
  }
}
