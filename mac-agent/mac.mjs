#!/usr/bin/env node
// afk's Mac service, for a session's scripts (AFK-695): served by the afk that runs the session, so
// it always matches the routes it calls. Fetch it, then run it with node:
//
//   curl -fsS "$AFK_URL/api/macs/mac.mjs" -o /tmp/mac.mjs
// In a cell, where only a session's token reaches afk (AFK-965), send it as the bearer:
//   curl -fsS -H "$(git config --get-urlmatch http.extraheader "$AFK_URL/git/")" "$AFK_URL/api/macs/mac.mjs" -o /tmp/mac.mjs
//   node /tmp/mac.mjs install <build job> <lease job>      a build's app onto a lease, whichever Macs
//   node /tmp/mac.mjs fetch <job> app|xcresult|log|testing-interop [dir]
//                                                         a build's app, a test's result bundle, a
//                                                         lease's Mac's lib_TestingInterop.dylib, into
//                                                         dir (.): a directory arrives unpacked
//   node /tmp/mac.mjs job <job|act>                       a job, or an act afk held past a request
//                                                         (AFK-8135), as afk has it, waiting while
//                                                         it runs, up to 20 minutes
//   node /tmp/mac.mjs reach <lease job|udid> <port>       let a lease reach a port on this machine
//                                                         (AFK-896), wherever its Mac is: prints
//                                                         the url to hand the app, on its Mac
//   node /tmp/mac.mjs lease <device type> | --from <device> [--runtime <iOS 27>]
//                                                         a simulator lease (AFK-996), waiting until
//                                                         it is up: prints the lease, with its udid
//   node /tmp/mac.mjs close <lease job|udid> [--discard]  give it back, kept on its Mac, or deleted
//   node /tmp/mac.mjs sim <lease job|udid> <op> …         one op on a lease's own device, no xcrun:
//       boot | openurl <url> | screenshot [file.png] | pbcopy [text, else stdin] | pbpaste
//       | add-root-cert <cert.pem|.der> | privacy grant|revoke|reset <service> [bundle id]
//
// Each prints JSON or the path it wrote. The token is the session's own, the one afk puts in its git
// config for afk's remote (`http.<afk>/git/.extraHeader`); the URL is AFK_URL. Builds, tests and
// leases themselves are POST $AFK_URL/api/macs/jobs (see afk's The Mac service).
import { execFileSync, spawn } from 'node:child_process'
import { createWriteStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const afk = (process.env.AFK_URL || '').replace(/\/$/, '')

function token () {
  let lines = ''
  try {
    lines = execFileSync('git', ['config', '--get-regexp', '^http\\..*/git/\\.extraheader$'], { encoding: 'utf8' })
  } catch { return null }
  for (const line of lines.split('\n')) {
    const m = line.match(/^http\.(\S+)\/git\/\.extraheader Authorization: Bearer (\S+)$/i)
    if (m && (!afk || m[1].replace(/\/$/, '') === afk)) return m[2]
  }
  return null
}

const fail = (message) => { console.error(`mac: ${message}`); process.exit(2) }

async function call (method, path, body, prefer) {
  const t = token()
  if (!afk || !t) fail('this shell is not an afk session: no AFK_URL, or no session token in its git config')
  const res = await fetch(`${afk}${path}`, {
    method,
    headers: { authorization: `Bearer ${t}`, ...(body ? { 'content-type': 'application/json' } : {}), ...(prefer ? { prefer } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  return res
}

async function json (res) {
  const text = await res.text()
  let out
  try { out = JSON.parse(text) } catch { fail(`afk answered ${res.status}, not JSON: ${text.slice(0, 200)}`) }
  if (!res.ok) fail(`refused (${res.status}): ${out.error ?? text.slice(0, 300)}`)
  return out
}

// An act on a Mac (an install, a simulator op, a screenshot, a reach) that outlives afk's hold of a
// request, short of the hub's machines door's 60 s cut (AFK-8135), comes back 202 with the act to
// wait on, asked again while it runs. An act afk no longer knows (it restarted, or its standby took
// the door) is unknown, never failed: exit 3.
const ACT_WAIT_MS = 20 * 60_000

async function act (method, path, body) {
  const res = await call(method, path, body, 'respond-async')
  if (res.status !== 202) return res
  let out = await json(res)
  const id = out.act
  const until = Date.now() + ACT_WAIT_MS
  while (out.state === 'running' && Date.now() < until) {
    const again = await call('GET', `/api/macs/jobs/${id}?wait=1`)
    if (again.status === 404) {
      const text = await again.text()
      let said = text
      try { said = JSON.parse(text).error ?? text } catch {}
      console.error(`mac: ${said}`)
      process.exit(3)
    }
    out = await json(again)
  }
  if (out.state === 'failed') fail(`refused: ${out.error}`)
  if (out.state !== 'done') fail(`${out.what} is still running after ${ACT_WAIT_MS / 60_000} minutes: node mac.mjs job ${id} waits on it again`)
  return out.result
}

/** An act's result, as JSON. */
const result = async (method, path, body) => {
  const out = await act(method, path, body)
  return out instanceof Response ? await json(out) : out
}

const [command, ...args] = process.argv.slice(2)

if (command === 'install') {
  const [build, lease] = args
  if (!build || !lease) fail('install <build job> <lease job>')
  console.log(JSON.stringify(await result('POST', `/api/macs/jobs/${lease}/install`, { build })))
} else if (command === 'fetch') {
  const [job, what, dir = '.'] = args
  if (!job || !what) fail('fetch <job> app|xcresult|log|testing-interop [dir]')
  const res = await call('GET', `/api/macs/jobs/${job}/files/${what}`)
  if (!res.ok) await json(res)
  const name = res.headers.get('x-afk-file') ?? what
  const into = resolve(dir)
  mkdirSync(into, { recursive: true })
  if (name.endsWith('.tar.gz')) {
    const tar = spawn('tar', ['-xzf', '-', '-C', into], { stdio: ['pipe', 'inherit', 'inherit'] })
    const done = new Promise((ok) => tar.on('close', ok))
    await pipeline(Readable.fromWeb(res.body), tar.stdin)
    if ((await done) !== 0) fail(`${name} could not be unpacked`)
    console.log(join(into, name.replace(/\.tar\.gz$/, '')))
  } else {
    await pipeline(Readable.fromWeb(res.body), createWriteStream(join(into, name)))
    console.log(join(into, name))
  }
} else if (command === 'job') {
  if (!args[0]) fail('job <job>')
  // Each GET holds under a minute, short of the hub's machines door's 60 s cap (AFK-5067): ask
  // again while the job is still queued or running, for as long as the in-process tools hold.
  const until = Date.now() + 20 * 60_000
  let out
  do out = await json(await call('GET', `/api/macs/jobs/${args[0]}?wait=1`))
  while ((out.state === 'queued' || out.state === 'running') && Date.now() < until)
  console.log(JSON.stringify(out))
} else if (command === 'reach') {
  const [lease, port] = args
  if (!lease || !port) fail('reach <lease job|udid> <port>')
  console.log(JSON.stringify(await result('POST', `/api/macs/jobs/${encodeURIComponent(lease)}/reach`, { port: Number(port) })))
} else if (command === 'lease') {
  const at = args.indexOf('--runtime')
  const runtime = at < 0 ? undefined : args.splice(at).slice(1).join(' ')
  const from = args[0] === '--from' ? args[1] : undefined
  const deviceType = from ? undefined : args.join(' ')
  if ((!from && !deviceType) || runtime === '') fail('lease <device type> | --from <device> [--runtime <iOS 27>]')
  let out = await json(await call('POST', '/api/macs/jobs', { kind: 'simulator', ...(from ? { from } : { deviceType }), ...(runtime ? { runtime } : {}) }))
  const id = out.job ?? out.id
  const until = Date.now() + 20 * 60_000
  while ((out.state === 'queued' || out.state === 'running') && Date.now() < until) out = await json(await call('GET', `/api/macs/jobs/${id}?wait=1`))
  if (out.state !== 'leased') fail(`the lease ended ${out.state}: ${out.error ?? out.note ?? ''}`)
  console.log(JSON.stringify(out))
} else if (command === 'close') {
  const [lease, flag] = args
  if (!lease) fail('close <lease job|udid> [--discard]')
  let id = lease
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(lease)) {
    // A udid: the lease holding it, from the session's live jobs.
    const live = await json(await call('GET', '/api/macs/jobs'))
    id = live.jobs.find((j) => j.result?.udid === lease)?.job ?? fail(`no lease of yours holds ${lease}`)
  }
  console.log(JSON.stringify(await json(await call('DELETE', `/api/macs/jobs/${id}${flag === '--discard' ? '?discard=1' : ''}`))))
} else if (command === 'sim') {
  const [lease, op, ...rest] = args
  if (!lease || !op) fail('sim <lease job|udid> boot|openurl|screenshot|pbcopy|pbpaste|add-root-cert|privacy …')
  const at = `/api/macs/jobs/${encodeURIComponent(lease)}`
  if (op === 'screenshot') {
    const out = await act('GET', `${at}/screenshot`)
    let png
    if (out instanceof Response) {
      if (!out.ok) await json(out)
      png = Buffer.from(await out.arrayBuffer())
    } else png = Buffer.from(out.png, 'base64')
    const file = resolve(rest[0] ?? `screenshot-${Date.now()}.png`)
    writeFileSync(file, png)
    console.log(file)
  } else {
    const body = { op }
    if (op === 'openurl') body.url = rest[0] ?? fail('sim <lease> openurl <url>')
    else if (op === 'pbcopy') body.text = rest.length > 0 ? rest.join(' ') : readFileSync(0, 'utf8')
    else if (op === 'add-root-cert') body.certificate = readFileSync(rest[0] ?? fail('sim <lease> add-root-cert <cert.pem|.der>')).toString('base64')
    else if (op === 'privacy') {
      const [action, service, bundleId] = rest
      if (!action || !service) fail('sim <lease> privacy grant|revoke|reset <service> [bundle id]')
      Object.assign(body, { action, service, ...(bundleId ? { bundleId } : {}) })
    }
    const out = await result('POST', `${at}/sim`, body)
    if (op === 'pbpaste') process.stdout.write(out.text ?? '')
    else console.log(JSON.stringify(out))
  }
} else {
  fail('usage: mac.mjs install <build> <lease> | fetch <job> app|xcresult|log|testing-interop [dir] | job <job> | reach <lease> <port> | lease <device type> [--runtime <iOS 27>] | close <lease> [--discard] | sim <lease> <op> …')
}
