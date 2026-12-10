#!/usr/bin/env node
// Every subprocess call goes through execFileSync with an argv array -- no shell, so no path or ref
// can be interpolated into a command line.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { ui } from './ui.mjs'
import { CATALOG_URL, getCatalog } from './catalog.mjs'
import { isDirty, runGit } from './gitsafe.mjs'
import { coreDir, coreState, ensureCoreCheckout, routePathOf } from './core.mjs'
import { withoutJevKey } from './runtime/child-env.mjs'
import { Refusal as ProvisionRefusal } from './runtime/errors.mjs'
import { detectPlatform, loadLocks, resolveSelection } from './runtime/lock.mjs'
import { managedPythonPath, realDeps, runProvision } from './runtime/provision.mjs'
import { runDoctorRuntime } from './runtime/doctor.mjs'
import { runSetup, verifyInstalledHarness } from './setup.mjs'
import { atomicWriteFile } from './runtime/fsx.mjs'
import { describeRun, findPillowEnv, loadRouteRecord, prepareCoreRun, runCore } from './route.mjs'
import { routeInstallPins, routeInstallRequest } from './route-selection.mjs'

export const EXIT = { OK: 0, FAIL: 1, REFUSED: 2, NEEDS_INPUT: 3 }
export const MAX_PLUGIN_SCHEMA = 1
export const CORE_API = 1
// The schema version of a step row's "provides" object (PLUGIN_CONTRACT.md §5's documented upgrade
// path). Same discipline as MAX_PLUGIN_SCHEMA: a higher value is refused, never best-effort parsed --
// a version nothing refuses on is decorative.
export const MAX_PROVIDES_SCHEMA = 1
// Asserted against the highest "## N." heading in docs/PLUGIN_CONTRACT.md by a test, so this
// cannot silently drift from the document it advertises.
export const CONTRACT_REVISION = 14
export const DEFAULT_ORG = 'img2threejs'
const MIN_NODE = 18
const LOCK_STALE_MS = 60 * 60 * 1000
const HARNESS_REPO_URL = 'https://github.com/img2threejs/img2'
const LINK_PREFIX = 'img2-'
const LEGACY_LINK_NAME = 'img2threejs'
const NAME_RE = /^[a-z][a-z0-9-]*$/
// The fields `cmdAdd` itself writes on a registry row; anything else on an existing row is
// someone else's data and MUST survive a `--force` replace (contract section 6, rule 4).
const ROW_KEYS = ['id', 'repo', 'ref', 'resolvedSha', 'addedAt']

export class CliError extends Error {
  constructor(code, message, detail) {
    super(message)
    this.code = code
    this.detail = detail
  }
}

// os.homedir() honours $HOME, so tests can inject a sandbox home; os.userInfo().homedir does not.
const home = () => os.homedir()
const xdgConfig = () => process.env.XDG_CONFIG_HOME || path.join(home(), '.config')

export const HOSTS = {
  claude: {
    label: 'Claude Code',
    configRoot: () => path.join(home(), '.claude'),
    skills: () => path.join(home(), '.claude', 'skills'),
    settings: () => path.join(home(), '.claude', 'settings.json'),
  },
  codex: {
    label: 'Codex',
    configRoot: () => path.join(home(), '.codex'),
    skills: () => path.join(home(), '.codex', 'skills'),
  },
  opencode: {
    label: 'OpenCode',
    configRoot: () => path.join(xdgConfig(), 'opencode'),
    skills: () => path.join(xdgConfig(), 'opencode', 'skills'),
  },
}

const detectedHosts = () => Object.keys(HOSTS).filter((k) => fs.existsSync(HOSTS[k].configRoot()))

// ---------------------------------------------------------------- home & layout

export function resolveImg2Home(flagHome, warn = (m) => console.error(m)) {
  const validated = (raw, label) => {
    if (raw.startsWith('~')) {
      throw new CliError(EXIT.REFUSED, label + ' must not begin with "~" -- the shell expands it, the CLI does not', raw)
    }
    if (!path.isAbsolute(raw)) throw new CliError(EXIT.REFUSED, label + ' must be an absolute path', raw)
    return raw
  }
  if (flagHome) return validated(flagHome, '--home')
  if (process.env.IMG2_HOME) return validated(process.env.IMG2_HOME, 'IMG2_HOME')
  if (process.env.IMG2THREEJS_HOME) {
    warn('img2: IMG2THREEJS_HOME is deprecated and honoured for one release; set IMG2_HOME instead')
    return validated(process.env.IMG2THREEJS_HOME, 'IMG2THREEJS_HOME')
  }
  return path.join(home(), '.img2')
}

const harnessDir = (H) => path.join(H, 'harness')
const pluginsDir = (H) => path.join(H, 'plugins')
const generatedDir = (H) => path.join(H, 'generated')
const backupsDir = (H) => path.join(H, 'backups')
const registryPath = (H) => path.join(H, 'plugins.json')
const receiptsPath = (H) => path.join(H, 'receipts.json')
const lockPath = (H) => path.join(H, '.lock')
const autoInstallPath = (H) => path.join(H, 'auto-install')
const cloneDir = (H, id) => path.join(pluginsDir(H), id)
const linkName = (id) => LINK_PREFIX + id
// The core skill (forge/route.py) is pinned in plugins.lock.json and linked into hosts as `img2threejs`.
const coreLinkTarget = (key) => path.join(HOSTS[key].skills(), LEGACY_LINK_NAME)
const asCliError = (e) => (e instanceof ProvisionRefusal ? new CliError(e.code, e.message, e.detail) : e)
const localStanza = (H) => 'CORE = ' + JSON.stringify(harnessDir(H)) + '\n'

export function harnessVersion() {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url))
    return JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8')).version
  } catch {
    return '0.0.0'
  }
}

// ---------------------------------------------------------------- git

// gitsafe.mjs isolates checkout inspection from the caller's explicitly trusted transport configuration.
function git(args, cwd) {
  try {
    return runGit(args, cwd)
  } catch (err) {
    if (err.notFound) throw new CliError(EXIT.FAIL, 'git is not on PATH; install git first')
    throw new CliError(EXIT.FAIL, 'git ' + args.join(' ') + ' failed', err.stderr)
  }
}

function gitIsDirty(dir) {
  try {
    return isDirty(dir)
  } catch (err) {
    if (err.notFound) throw new CliError(EXIT.FAIL, 'git is not on PATH; install git first')
    throw new CliError(EXIT.FAIL, 'git status check failed in ' + dir, err.stderr)
  }
}

function isGitRepo(dir) {
  try {
    git(['rev-parse', '--git-dir'], dir)
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------- npm & tar

// npm and tar warn on stderr for reasons that have nothing to do with success (e.g. a machine-wide
// NODE_TLS_REJECT_UNAUTHORIZED=0 makes npm print a TLS warning) -- only a non-zero exit is a failure,
// stderr content on its own is not, same as `git` above. Neither needs git's cwd/env handling, so
// they share one wrapper instead of each repeating the ENOENT/failure-message shape.
function runTool(bin, args, execOpts = {}) {
  try {
    return execFileSync(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], ...execOpts, env: withoutJevKey(execOpts.env) })
  } catch (err) {
    if (err.code === 'ENOENT') throw new CliError(EXIT.FAIL, bin + ' is not on PATH; install ' + bin + ' first')
    throw new CliError(EXIT.FAIL, bin + ' ' + args.join(' ') + ' failed', String(err.stderr || '').trim())
  }
}

function npm(args) {
  return runTool('npm', args, { encoding: 'utf8' }).trim()
}

function tar(args) {
  runTool('tar', args)
}

// ---------------------------------------------------------------- semver

export function parseSemver(s) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(s).trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

function cmpSemver(a, b) {
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] - b[i]
  return 0
}

export function rangeSatisfied(range, version) {
  const m = /^>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(String(range).trim())
  if (!m) {
    throw new CliError(
      EXIT.FAIL,
      'unsupported requires.harness range "' + range + '"',
      'this harness understands only ">=X.Y.Z" (missing minor/patch default to 0); rewrite the range or update the harness',
    )
  }
  const min = [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)]
  const v = parseSemver(version)
  if (!v) throw new CliError(EXIT.FAIL, 'unparseable harness version: ' + version)
  return cmpSemver(v, min) >= 0
}

// ---------------------------------------------------------------- source trust

export function resolveSource(spec, allowAny) {
  const refuse = (what) => {
    throw new CliError(
      EXIT.REFUSED,
      'source ' + what + ' is outside the default ' + DEFAULT_ORG + '/* org',
      'pass --allow-any-source to accept ' + spec,
    )
  }
  const shorthand = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(spec)
  if (shorthand) {
    if (shorthand[1] !== DEFAULT_ORG && !allowAny) refuse('org "' + shorthand[1] + '"')
    return { url: 'https://github.com/' + spec + '.git', label: spec, defaultOrg: shorthand[1] === DEFAULT_ORG }
  }
  const gh = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(spec)
  const defaultOrg = Boolean(gh && gh[1] === DEFAULT_ORG)
  if (!defaultOrg && !allowAny) refuse('"' + spec + '"')
  return { url: spec, label: spec, defaultOrg }
}

// An `npm:` spec is `npm:<name>` or `npm:<name>@<version>`; `<name>` may itself start with a
// scope ("@scope/pkg"), so the version separator is the first "@" AFTER that leading one, not the
// first "@" in the string.
export function parseNpmSpec(spec) {
  const rest = spec.slice('npm:'.length)
  const at = rest.startsWith('@') ? rest.indexOf('@', 1) : rest.indexOf('@')
  const name = at === -1 ? rest : rest.slice(0, at)
  const version = at === -1 ? null : rest.slice(at + 1)
  if (!name) throw new CliError(EXIT.REFUSED, 'npm: source needs a package name', spec)
  if (version === '') throw new CliError(EXIT.REFUSED, 'npm: source has an empty version after "@"', spec)
  return { name, version }
}

// The npm equivalent of `resolveSource`'s org check: the default-trusted scope is "@<DEFAULT_ORG>",
// matching the "@img2threejs/plugin-*" packages this harness's own plugins are published as.
// Unscoped packages are never default-trusted, same as a bare non-shorthand git URL.
export function resolveNpmSource(name, allowAny) {
  const scoped = /^@([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(name)
  const defaultOrg = Boolean(scoped && scoped[1] === DEFAULT_ORG)
  if (!defaultOrg && !allowAny) {
    throw new CliError(
      EXIT.REFUSED,
      'source npm package "' + name + '" is outside the default @' + DEFAULT_ORG + ' scope',
      'pass --allow-any-source to accept npm:' + name,
    )
  }
  return { defaultOrg }
}

// ---------------------------------------------------------------- manifest

export function validateManifest(manifest, where) {
  const at = where ? ' at ' + where : ''
  const fail = (msg) => {
    throw new CliError(EXIT.FAIL, 'invalid plugin manifest' + at + ': ' + msg)
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) fail('not a JSON object')
  if (!Number.isInteger(manifest.schema) || manifest.schema < 1) fail('"schema" must be an integer >= 1')
  if (manifest.schema > MAX_PLUGIN_SCHEMA) {
    throw new CliError(
      EXIT.FAIL,
      'plugin manifest schema ' + manifest.schema + ' is newer than this harness reads (MAX_PLUGIN_SCHEMA=' + MAX_PLUGIN_SCHEMA + ')' + at,
      'refusing to best-effort parse; update the harness',
    )
  }
  if (typeof manifest.name !== 'string' || !NAME_RE.test(manifest.name)) fail('"name" must match [a-z][a-z0-9-]*')
  if (typeof manifest.version !== 'string' || !parseSemver(manifest.version)) fail('"version" must be X.Y.Z')
  if (typeof manifest.description !== 'string' || !manifest.description.trim()) fail('"description" must be a non-empty string')
  if (!Array.isArray(manifest.capabilities)) fail('"capabilities" must be an array of {from, to}')
  for (const cap of manifest.capabilities) {
    if (!cap || typeof cap !== 'object' || typeof cap.from !== 'string' || !cap.from || typeof cap.to !== 'string' || !cap.to) {
      fail('every capability needs non-empty string "from" and "to"')
    }
  }
  if ('overrides' in manifest) {
    fail('"overrides" is reserved for user-authored pipeline overrides in plugins.json; a plugin manifest MUST NOT declare it (contract section 6)')
  }
  const req = manifest.requires
  if (!req || typeof req !== 'object' || Array.isArray(req)) fail('"requires" must be an object with "harness" and "coreApi"')
  if (typeof req.harness !== 'string') fail('"requires.harness" must be a semver range string')
  if (!rangeSatisfied(req.harness, harnessVersion())) {
    throw new CliError(
      EXIT.FAIL,
      'plugin "' + manifest.name + '" requires harness "' + req.harness + '" but this harness is ' + harnessVersion(),
      'blocked: a version mismatch can emit wrong geometry that passes visual gates by luck\n' +
        'run `npx --yes @img2threejs/img2@latest update`',
    )
  }
  if (!Number.isInteger(req.coreApi)) fail('"requires.coreApi" must be an integer')
  if (req.coreApi !== CORE_API) {
    throw new CliError(
      EXIT.FAIL,
      'plugin "' + manifest.name + '" requires coreApi ' + req.coreApi + ' but this harness provides coreApi ' + CORE_API,
    )
  }
  return manifest
}

function readManifest(dir) {
  const p = path.join(dir, 'plugin.json')
  if (!fs.existsSync(p)) throw new CliError(EXIT.FAIL, 'no plugin.json in ' + dir)
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch (err) {
    throw new CliError(EXIT.FAIL, p + ' is not valid JSON: ' + err.message)
  }
  const manifest = validateManifest(parsed, p)
  if (!fs.existsSync(path.join(dir, 'SKILL.md'))) {
    throw new CliError(EXIT.FAIL, 'plugin "' + manifest.name + '" has no SKILL.md (required by the contract, section 4)')
  }
  return manifest
}

// ---------------------------------------------------------------- registry

export const emptyRegistry = () => ({ version: 1, plugins: [] })

export function readRegistry(H) {
  const p = registryPath(H)
  if (!fs.existsSync(p)) return emptyRegistry()
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch (err) {
    throw new CliError(EXIT.FAIL, p + ' is not valid JSON: ' + err.message)
  }
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.plugins)) {
    throw new CliError(EXIT.FAIL, p + ' is not a version-1 registry ({version:1, plugins:[]})')
  }
  return parsed
}

export function writeRegistry(H, reg) {
  fs.mkdirSync(H, { recursive: true })
  fs.writeFileSync(registryPath(H), JSON.stringify(reg, null, 2) + '\n')
}

export const findRow = (reg, id) => reg.plugins.find((r) => r.id === id)

export function addRow(reg, row) {
  const existing = findRow(reg, row.id)
  if (existing) {
    throw new CliError(
      EXIT.FAIL,
      'plugin "' + row.id + '" is already registered',
      'row: ' + JSON.stringify(existing) + ' -- pass --force to replace it',
    )
  }
  reg.plugins.push(row)
  return reg
}

export function removeRow(reg, id) {
  const row = findRow(reg, id)
  if (!row) {
    throw new CliError(EXIT.FAIL, 'no registered plugin "' + id + '"', 'registered: ' + (reg.plugins.map((r) => r.id).join(', ') || '(none)'))
  }
  reg.plugins = reg.plugins.filter((r) => r.id !== id)
  return row
}

// ---------------------------------------------------------------- receipts

function readReceipts(H) {
  try {
    const parsed = JSON.parse(fs.readFileSync(receiptsPath(H), 'utf8'))
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function writeReceipts(H, entries) {
  fs.mkdirSync(H, { recursive: true })
  fs.writeFileSync(receiptsPath(H), JSON.stringify(entries, null, 2) + '\n')
}

function recordReceipt(H, entry) {
  const entries = readReceipts(H).filter((e) => e.target !== entry.target)
  entries.push({ ...entry, createdAt: new Date().toISOString(), cliVersion: harnessVersion() })
  writeReceipts(H, entries)
}

// ---------------------------------------------------------------- lock

let heldLock = null

function acquireLock(H) {
  const p = lockPath(H)
  fs.mkdirSync(H, { recursive: true })
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(p, 'wx')
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, hostname: os.hostname(), at: new Date().toISOString() }))
      fs.closeSync(fd)
      heldLock = p
      return
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
      if (Date.now() - fs.statSync(p).mtimeMs < LOCK_STALE_MS) {
        let holder = '(unreadable)'
        try {
          const h = JSON.parse(fs.readFileSync(p, 'utf8'))
          holder = 'pid ' + h.pid + ' on ' + h.hostname + ' since ' + h.at
        } catch { /* keep the placeholder */ }
        throw new CliError(EXIT.FAIL, 'another img2 run holds the lock at ' + p, holder)
      }
      fs.rmSync(p, { force: true })
    }
  }
}

function releaseLock() {
  if (heldLock) {
    fs.rmSync(heldLock, { force: true })
    heldLock = null
  }
}

// ---------------------------------------------------------------- links

function samePath(a, b) {
  const norm = (p) => {
    let r
    try {
      r = fs.realpathSync(p)
    } catch {
      r = path.resolve(p)
    }
    return process.platform === 'darwin' || process.platform === 'win32' ? r.toLowerCase() : r
  }
  return norm(a) === norm(b)
}

// lstat, never stat: stat follows symlinks and would misclassify a symlink-to-directory.
export function classifyTarget(target) {
  let st
  try {
    st = fs.lstatSync(target)
  } catch (err) {
    if (err.code === 'ENOENT') return { state: 'absent' }
    throw err
  }
  if (st.isSymbolicLink()) {
    const raw = fs.readlinkSync(target)
    const resolved = path.resolve(path.dirname(target), raw)
    return { state: 'symlink', raw, resolved, dangling: !fs.existsSync(target) }
  }
  return { state: st.isDirectory() ? 'directory' : 'file' }
}

// Ownership is judged on the literal link target, not realpath: a --link plugin's realpath lives in
// the user's checkout, but the host link still points inside $IMG2_HOME.
export function underHome(p, H) {
  const candidates = new Set([path.resolve(H)])
  try {
    candidates.add(fs.realpathSync(H))
  } catch { /* H may not exist yet */ }
  const probes = [path.resolve(p)]
  try {
    probes.push(path.join(fs.realpathSync(path.dirname(p)), path.basename(p)))
  } catch { /* parent may not exist */ }
  for (const c of candidates) {
    for (const probe of probes) {
      if (probe === c || probe.startsWith(c + path.sep)) return true
    }
  }
  return false
}

function assertClaimable(target, H) {
  const c = classifyTarget(target)
  if (c.state === 'absent') return c
  if (c.state === 'symlink' && underHome(c.resolved, H)) return c
  const what = c.state === 'symlink' ? 'symlink -> ' + c.resolved : c.state
  throw new CliError(
    EXIT.REFUSED,
    target + ' is occupied by a foreign ' + what,
    'img2 refuses to touch a path it does not own; move it aside yourself',
  )
}

function ensureLink(target, dest, H) {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const c = assertClaimable(target, H)
  if (c.state === 'symlink') {
    if (!c.dangling && samePath(c.resolved, dest)) return 'already linked'
    fs.unlinkSync(target)
  }
  fs.symlinkSync(dest, target, 'junction')
  return c.state === 'absent' ? 'linked' : 'relinked'
}

// A git resolvedSha is a 40-hex commit SHA, where the first 7 chars are the conventional short
// form. An npm resolvedSha is `sha512-<base64>` (dist.integrity) -- slicing the first 7 chars of
// THAT would just print "sha512-", so this shows the first 7 chars of whichever part actually
// varies between installs.
function shortSha(resolvedSha) {
  const s = String(resolvedSha)
  return s.startsWith('sha512-') ? s.slice(7, 14) : s.slice(0, 7)
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-') + '-' + process.pid

function moveToBackups(H, src, label) {
  const dest = path.join(backupsDir(H), label + '-' + stamp())
  fs.mkdirSync(backupsDir(H), { recursive: true })
  if (fs.existsSync(dest)) throw new CliError(EXIT.FAIL, 'backup destination already exists: ' + dest)
  fs.renameSync(src, dest)
  return dest
}

// ---------------------------------------------------------------- settings merge

export function mergeAdditionalDirectories(settings, dir) {
  if (settings === undefined || settings === null) settings = {}
  if (typeof settings !== 'object' || Array.isArray(settings)) {
    throw new CliError(EXIT.FAIL, 'settings root must be a JSON object; refusing to guess')
  }
  if (settings.permissions === undefined) settings.permissions = {}
  const perms = settings.permissions
  if (typeof perms !== 'object' || perms === null || Array.isArray(perms)) {
    throw new CliError(EXIT.FAIL, '"permissions" in settings is not an object; refusing to guess')
  }
  if (perms.additionalDirectories === undefined) perms.additionalDirectories = []
  if (!Array.isArray(perms.additionalDirectories)) {
    throw new CliError(EXIT.FAIL, '"permissions.additionalDirectories" in settings is not an array; refusing to guess')
  }
  if (perms.additionalDirectories.includes(dir)) return { settings, changed: false }
  perms.additionalDirectories.push(dir)
  return { settings, changed: true }
}

function mergeSettingsFile(file, dir) {
  let current
  if (fs.existsSync(file)) {
    try {
      current = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch (err) {
      throw new CliError(EXIT.FAIL, file + ' is not valid JSON; fix it before img2 edits it', err.message)
    }
  }
  const { settings, changed } = mergeAdditionalDirectories(current, dir)
  if (changed || !fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n')
  }
  return changed
}

// ---------------------------------------------------------------- launcher

export function launcherCandidates(envPath, homeDir) {
  const onPath = new Set(String(envPath || '').split(path.delimiter).filter(Boolean))
  return [path.join(homeDir, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'].filter((d) => onPath.has(d))
}

function ensureLauncher(H) {
  const target = path.join(harnessDir(H), 'bin', 'img2.mjs')
  try {
    fs.chmodSync(target, 0o755)
  } catch {}
  const mineSuffix = path.join('harness', 'bin', 'img2.mjs')
  for (const dir of launcherCandidates(process.env.PATH, home())) {
    const link = path.join(dir, 'img2')
    let st = null
    try {
      st = fs.lstatSync(link)
    } catch {}
    if (st && !(st.isSymbolicLink() && fs.readlinkSync(link).endsWith(mineSuffix))) {
      ui.warn('Launcher already exists and is not owned by img2; kept ' + link)
      continue
    }
    try {
      if (st) fs.unlinkSync(link)
      fs.symlinkSync(target, link)
      ui.ok('Launcher linked')
      ui.detail('Path', ui.path(link))
      return
    } catch {
      continue
    }
  }
  ui.warn('No writable launcher directory on PATH; use npx instead')
  ui.detail('Command', 'npx @img2threejs/img2 <command>')
}

// ---------------------------------------------------------------- rows files (steps/gates)

function readRowsFile(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!Array.isArray(parsed)) throw new Error(path.basename(file) + ' must be a top-level JSON array of rows')
  return parsed
}

export function topoSort(rows, label) {
  const ids = new Set()
  for (const r of rows) {
    if (!r || typeof r.id !== 'string' || !r.id) throw new Error(label + ': every row needs a string "id"')
    if (ids.has(r.id)) throw new Error(label + ': duplicate id "' + r.id + '"')
    ids.add(r.id)
  }
  for (const r of rows) {
    const after = r.after || []
    if (!Array.isArray(after) || after.some((a) => typeof a !== 'string')) {
      throw new Error(label + ': "' + r.id + '" has a non-array "after"')
    }
    for (const dep of after) {
      if (!ids.has(dep)) throw new Error(label + ': "' + r.id + '" comes after unknown id "' + dep + '"')
    }
  }
  const remaining = new Map(rows.map((r) => [r.id, new Set(r.after || [])]))
  const order = []
  while (remaining.size) {
    const ready = rows.filter((r) => remaining.has(r.id) && ![...remaining.get(r.id)].some((d) => remaining.has(d)))
    if (!ready.length) throw new Error(label + ': dependency cycle among ' + [...remaining.keys()].join(', '))
    for (const r of ready) {
      order.push(r)
      remaining.delete(r.id)
    }
  }
  return order
}

// ---------------------------------------------------------------- generated artifacts

function computeGenerated(H, reg) {
  const rows = [...reg.plugins].sort((a, b) => a.id.localeCompare(b.id))
  const routes = []
  const lines = ['# img2 plugins', '', 'Generated by `img2 sync`; do not edit, edits are overwritten.', '']
  if (!rows.length) {
    lines.push('(no plugins registered)')
  } else {
    lines.push('| plugin | version | capability | description | skill link |')
    lines.push('| --- | --- | --- | --- | --- |')
    const cell = (s) => String(s).replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ')
    for (const row of rows) {
      const manifest = readManifest(cloneDir(H, row.id))
      const caps = manifest.capabilities.length ? manifest.capabilities : [null]
      for (const cap of caps) {
        const edge = cap ? cell(cap.from) + ' -> ' + cell(cap.to) : '(none)'
        lines.push('| ' + [row.id, manifest.version, edge, cell(manifest.description), linkName(row.id)].join(' | ') + ' |')
        if (cap) routes.push({ from: cap.from, to: cap.to, plugin: row.id })
      }
    }
  }
  routes.sort((a, b) => (a.from + ' ' + a.to + ' ' + a.plugin).localeCompare(b.from + ' ' + b.to + ' ' + b.plugin))
  return {
    index: lines.join('\n') + '\n',
    routes: JSON.stringify({ version: 1, routes }, null, 2) + '\n',
    local: localStanza(H),
  }
}

// python3 tools/x.py puts tools/, not the clone root, at sys.path[0], so the fallback module must
// also sit next to the scripts (contract section 8).
function localFiles(dir) {
  const files = [path.join(dir, '_img2_local.py')]
  const tools = path.join(dir, 'tools')
  if (fs.existsSync(tools)) files.push(path.join(tools, '_img2_local.py'))
  return files
}

// Scoped to the two files img2 capabilities (§13) is allowed to refuse on -- a stale per-clone
// _img2_local.py must never deny an unrelated query.
function generatedIndexTargets(H, expected) {
  return [
    { file: path.join(generatedDir(H), 'index.md'), want: expected.index },
    { file: path.join(generatedDir(H), 'routes.json'), want: expected.routes },
  ]
}

function syncTargets(H, reg) {
  const expected = computeGenerated(H, reg)
  const targets = generatedIndexTargets(H, expected)
  for (const row of reg.plugins) {
    for (const file of localFiles(cloneDir(H, row.id))) targets.push({ file, want: expected.local })
  }
  return targets
}

function syncAll(H, check) {
  if (!fs.existsSync(harnessDir(H))) {
    throw new CliError(EXIT.FAIL, 'no harness checkout at ' + harnessDir(H), 'run `img2 install` first')
  }
  const reg = readRegistry(H)
  const targets = syncTargets(H, reg)
  const drift = targets.filter((t) => {
    try {
      return fs.readFileSync(t.file, 'utf8') !== t.want
    } catch {
      return true
    }
  })
  if (check) {
    if (drift.length) {
      ui.table(['File', 'Status'], drift.map(target => [ui.path(target.file), 'drift']), { statusColumn: 1 })
      throw new CliError(EXIT.FAIL, 'generated artifacts are out of sync (' + drift.length + ' file(s)); run `img2 sync`')
    }
    ui.table(['Field', 'Value'], [['Plugins', reg.plugins.length], ['Drift', 0]])
    ui.ok('Sync check is clean')
    return
  }
  fs.mkdirSync(generatedDir(H), { recursive: true })
  for (const t of drift) fs.writeFileSync(t.file, t.want)
  ui.ok('Synced ' + reg.plugins.length + ' plugin(s); ' + drift.length + ' file(s) updated')
}

// ---------------------------------------------------------------- static checks

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')

function* walkPy(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) yield* walkPy(p)
    else if (entry.name.endsWith('.py')) yield p
  }
}

export function staticToolFindings(pluginDir, id, allIds) {
  const out = []
  const toolsDir = path.join(pluginDir, 'tools')
  if (!fs.existsSync(toolsDir)) return out
  const others = allIds.filter((x) => x !== id)
  for (const file of walkPy(toolsDir)) {
    const text = fs.readFileSync(file, 'utf8')
    const rel = path.relative(pluginDir, file)
    if (/\.parents\[/.test(text)) {
      out.push(rel + ' computes a repo root via Path(...).parents[N]; take --workspace and use img2_core.paths instead')
    }
    if (/^\s*(from\s+forge[.\s]|import\s+forge\b)/m.test(text)) {
      out.push(rel + ' imports forge.* (a host-checkout path); plugins must not import the old checkout')
    }
    for (const other of others) {
      const mods = new Set([other, other.replace(/-/g, '_')])
      let hit = false
      for (const mod of mods) {
        const re = new RegExp('^\\s*(import\\s+' + escapeRe(mod) + '\\b|from\\s+' + escapeRe(mod) + '\\b)', 'm')
        if (re.test(text)) {
          hit = true
          break
        }
      }
      if (hit) {
        out.push(rel + ' imports another registered plugin ("' + other + '"); cross-plugin handoff is files in <workspace>/.img2/artifacts/')
      }
    }
  }
  return out
}

const ALLOWED_PLACEHOLDERS = new Set(['{plugin_dir}', '{workspace}', '{image}', '{spec}'])
const SHELL_METACHAR_RE = /[;|&$`><()\n]/

// Who carries out a row. Only a "program" row is handed back as argv; "agent" and "human" rows are
// handed back as an instruction string, which is how a prose step is expressed legally.
export const ROW_ACTORS = new Set(['program', 'agent', 'human'])

// A caller executes argv[0] directly, so a bare word that merely happens to sit on PATH is the
// dangerous case -- not a typo. Measured on a stock macOS box: "Read" resolves to /usr/bin/Read
// (case-insensitive APFS) and "Analyze" resolves to a real ImageMagick binary, so the prose row
// `Analyze the reference image` would run ImageMagick with the prose as its arguments and exit 0.
// No static check can tell prose from a command, so a program row's argv[0] must be a path form --
// which cannot collide with an English word by accident -- or one of these interpreters. Anything
// else must either be wrapped in a script under {plugin_dir} or declare a non-program actor.
const INTERPRETERS = new Set(['python3', 'python', 'node', 'bash', 'sh'])

// Validates a whole row: the actor it declares, then its command under that actor's rules. Doctor
// and the capability query both come through here, so they cannot drift apart.
export function rowFinding(row, pluginDir, isGate = false) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return 'row is not a JSON object'
  if ('actor' in row) {
    if (!ROW_ACTORS.has(row.actor)) {
      return '"actor" must be one of ' + [...ROW_ACTORS].join(', ') + ' (got ' + JSON.stringify(row.actor) + ')'
    }
    if (isGate && row.actor !== 'program') {
      return 'a gate must be executable: "actor" must be "program", not ' + JSON.stringify(row.actor) + ', because a gate has to produce a verdict'
    }
  }
  return commandFinding(row.command, pluginDir, row.actor || 'program')
}

// Split out so a caller can apply metacharacter hardening without the executable-form (argv0) rule --
// exactly the "instruction row" case: a row nothing ever execs as argv still needs its placeholders
// and metacharacters checked, per plugin-declaration-validation's "one rule keyed on execution
// semantics" requirement, but not a leading-token/interpreter check that presumes something runs it.
// `placeholders` defaults to the harness-side vocabulary (steps.json/gates.json); a caller whose
// declaration file has its own closed set (domain.json) passes that set instead, so a placeholder
// legal only in the OTHER vocabulary is not mistaken for literal text a metacharacter could hide in.
export function shellMetacharFinding(command, placeholders = ALLOWED_PLACEHOLDERS) {
  let stripped = command
  for (const p of placeholders) stripped = stripped.replaceAll(p, '')
  const metachars = stripped.match(new RegExp(SHELL_METACHAR_RE, 'g'))
  if (metachars) {
    return 'command contains shell metacharacter(s) ' + [...new Set(metachars)].join(' ') + '; commands run without a shell and must not need one'
  }
  return null
}

export function commandFinding(command, pluginDir, actor = 'program') {
  if (typeof command !== 'string' || !command.trim()) return 'empty "command"'

  const bracePattern = /\{[^{}]*\}/g
  let brace
  while ((brace = bracePattern.exec(command))) {
    if (!ALLOWED_PLACEHOLDERS.has(brace[0])) {
      return 'command uses unrecognised placeholder ' + brace[0] + '; only {plugin_dir}, {workspace}, {image} and {spec} are permitted'
    }
  }

  const angle = /<[^<>\n]*>/.exec(command)
  if (angle) {
    return 'command uses angle-bracket pseudo-placeholder ' + angle[0] + '; a shell would read this as redirection, not a placeholder'
  }

  // Everything below concerns executing the command as argv. A row carried out by the agent or a
  // human is never executed that way, so the leading-token/interpreter rule does not apply there --
  // this preserves the existing steps.json "actor": "agent" carve-out (which also skips metachar
  // hardening today; a pre-existing behaviour this rework does not change -- see the report).
  if (actor !== 'program') return null

  const metaBad = shellMetacharFinding(command)
  if (metaBad) return metaBad

  const argv0 = (shlexSplit(command)[0] || '').replaceAll('{plugin_dir}', pluginDir)
  if (argv0.includes(path.sep)) {
    if (!fs.existsSync(path.resolve(pluginDir, argv0))) return 'argv[0] "' + argv0 + '" does not exist'
  } else if (!INTERPRETERS.has(argv0)) {
    return (
      'argv[0] "' +
      argv0 +
      '" is a bare word, not a path and not a known interpreter (' +
      [...INTERPRETERS].join(', ') +
      '); a bare word can silently resolve to an unrelated program on PATH. Wrap it in a script under {plugin_dir}, or if this row is prose for the agent to carry out, declare "actor": "agent"'
    )
  }

  for (const token of command.split(/\s+/).filter(Boolean)) {
    if (token.includes('{workspace}') || token.includes('{image}') || token.includes('{spec}')) continue
    const sub = token.replaceAll('{plugin_dir}', pluginDir)
    if (!/\.(py|mjs|js|sh)$/.test(sub)) continue
    const p = path.isAbsolute(sub) ? sub : path.join(pluginDir, sub)
    if (!fs.existsSync(p)) return 'command references a missing file: ' + token
  }
  return null
}

// ---------------------------------------------------------------- argv tokenisation

// shlex-equivalent splitting -- the same algorithm img2_core/gate_runner.py:90-93 already runs
// before substituting values, so there is one tokenisation algorithm for the project, not two.
export function shlexSplit(command) {
  const tokens = []
  let current = ''
  let quote = null
  let started = false
  for (const ch of command) {
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      started = true
      continue
    }
    if (/\s/.test(ch)) {
      if (started) {
        tokens.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += ch
    started = true
  }
  if (started) tokens.push(current)
  return tokens
}

// {workspace} and {image} are deliberately left untouched: the caller replaces each by value,
// per D-D, and the argv shape then guarantees a space-containing value survives as one argument.
export function stepArgv(command, pluginDir) {
  return shlexSplit(command).map((token) => token.replaceAll('{plugin_dir}', pluginDir))
}

function gateRunnerArgv(H, dir) {
  return ['python3', path.join(harnessDir(H), 'img2_core', 'gate_runner.py'), '--plugin-dir', dir, '--workspace', '{workspace}']
}

// ---------------------------------------------------------------- provides (emission target contract)

// A declared artifact path must resolve under this plugin's own subtree of the workspace artifacts
// area -- never escape it via an absolute path or a ".." segment, and never land in another plugin's
// subtree. Checked here (statically, at doctor) and again at runtime by the socket that writes the
// file (PLUGIN_CONTRACT.md's "provides.artifact.path" rule).
export function artifactPathEscapes(declaredPath, pluginId) {
  if (typeof declaredPath !== 'string' || !declaredPath) return true
  if (path.isAbsolute(declaredPath) || declaredPath.startsWith('~')) return true
  const prefix = path.posix.join('.img2', 'artifacts', pluginId) + '/'
  const normalized = path.posix.normalize(declaredPath)
  if (normalized === '..' || normalized.startsWith('../')) return true
  return !normalized.startsWith(prefix)
}

// Validates a step row's "provides" object in isolation -- schema shape and the artifact-path escape
// rule. Cross-plugin consistency (manifest edge <-> step, duplicate providers, terminal ordering) needs
// the full registry and is checked only by `cmdDoctor`, which has it; this is the part `capabilities`
// (via `unsafeRowFinding`) can and must also check so the two never disagree on a malformed row.
export function providesFinding(provides, pluginId) {
  if (!provides || typeof provides !== 'object' || Array.isArray(provides)) return '"provides" must be an object'
  if (!Number.isInteger(provides.version) || provides.version < 1) return '"provides.version" must be an integer >= 1'
  if (provides.version > MAX_PROVIDES_SCHEMA) {
    return 'provides.version ' + provides.version + ' is newer than this harness reads (MAX_PROVIDES_SCHEMA=' + MAX_PROVIDES_SCHEMA + ')'
  }
  if (typeof provides.from !== 'string' || !provides.from) return '"provides.from" must be a non-empty string'
  if (typeof provides.to !== 'string' || !provides.to) return '"provides.to" must be a non-empty string'
  const artifact = provides.artifact
  if (!artifact || typeof artifact !== 'object' || Array.isArray(artifact)) return '"provides.artifact" must be an object'
  if (typeof artifact.kind !== 'string' || !artifact.kind) return '"provides.artifact.kind" must be a non-empty string'
  if (typeof artifact.path !== 'string' || !artifact.path) return '"provides.artifact.path" must be a non-empty string'
  if (artifactPathEscapes(artifact.path, pluginId)) {
    return (
      '"provides.artifact.path" ' +
      JSON.stringify(artifact.path) +
      ' must resolve under .img2/artifacts/' +
      pluginId +
      '/'
    )
  }
  return null
}

// Mirrors forge/_shared/targets.py's _plugin_targets() exactly -- the base's own authority for these
// two fields, since it is the base that actually resolves and invokes a target. Read directly before
// writing this (2026-08-31): `deterministic` is required as a boolean sibling of `provides` on the
// step row (D7), never nested inside it; `timeoutSeconds` is optional, and when present must be a
// positive integer. Scoped to actual target-providing steps (provides.from === "sculpt-spec") because
// that is exactly targets.py's own scope -- a provides row for any other edge is never resolved as a
// target, so the base never looks at these siblings for it either, and doctor should not invent a
// stricter rule than the base actually enforces.
export function targetSiblingFinding(step) {
  if (typeof step.deterministic !== 'boolean') {
    return '"deterministic" must be declared as a boolean beside "provides" (D7)'
  }
  if (step.timeoutSeconds !== undefined && step.timeoutSeconds !== null) {
    if (!Number.isInteger(step.timeoutSeconds) || step.timeoutSeconds <= 0) {
      return '"timeoutSeconds" must be a positive integer'
    }
  }
  return null
}

// ---------------------------------------------------------------- domain.json / spec_search_profile.json

// Mirrors forge/_shared/domains/__init__.py's `_ALLOWED` exactly -- an unknown key there is a base
// refusal (DomainRegistryError), so it must be a harness refusal too, or a typo'd key would pass
// `doctor` clean and only fail once the base actually loads it.
const DOMAIN_JSON_ALLOWED_KEYS = new Set(['id', 'setupSteps', 'setupAnchorBefore', 'passSteps', 'passAnchorBefore', 'specCollection', 'rigSteps'])

// `domain.json` steps arrive as `[stepId, command]` pairs (not `{id, command}` rows) and carry no
// `actor` field -- the base splices them straight into a checklist (forge/_shared/domains/__init__.py,
// workflow_state.py), never executing them as argv. So every row here needs classifying by its OWN
// leading token, the same way steps.json's actor field would classify it if the schema had one:
// a path form or a known interpreter (the same `INTERPRETERS` set the argv0 rule recognises) names a
// COMMAND ROW -- something a real caller (the plugin's own tool, invoked by the base or by hand) runs,
// so shell-metacharacter hardening applies; anything else is a PROSE INSTRUCTION ROW nothing ever execs
// as argv, so metacharacters in it are just English punctuation, not a shell hazard. The executable-
// form (argv0) rule itself never applies to EITHER kind here -- domain.json has no actor key to let a
// command row declare itself executable the way a steps.json "program" row does, so there is no
// "bare word resolves to an unrelated program" hazard this file's schema can even express, and no
// message here may suggest `"actor": "agent"` as the fix. The house's own documented domain profile
// (plugin-wiki's interiors cookbook, `docs/plugin-wiki/03-cookbook.md:78-81`) ships exactly this mix:
// two prose setupSteps (one with parentheses -- a shell metacharacter) and two python3-led ones. A
// metachar rule applied to every row, or an argv0 rule applied to any row, would each invalidate that
// published example one way or the other.
//
// domain.json's placeholder vocabulary is NOT the harness's steps.json/gates.json set -- it is its own
// two consumers' set, verified directly: `{plugin_dir}` is resolved by a plain string `.replace()` at
// splice time (domains/__init__.py:137-141), and `{reference}`, `{spec}`, `{pass_id}` are resolved by
// Python `str.format()` at render time (workflow_state.py:239-243, `_format_command`). `.format()`
// raises `KeyError` on any other `{...}` name, including the harness's own `{workspace}`/`{image}` --
// so a domain.json command using either of those would crash at runtime, not just fail doctor.
const DOMAIN_JSON_ALLOWED_PLACEHOLDERS = new Set(['{plugin_dir}', '{reference}', '{spec}', '{pass_id}'])

// A path form (contains a path separator once {plugin_dir} is resolved) or a known interpreter marks a
// row a caller actually runs; anything else is prose. No file-existence check here (unlike commandFinding's
// program-row check) -- classification only decides whether metachar hardening applies, not whether the
// row is safe to execute, since nothing here is ever handed back as argv for a caller to execute.
function isDomainCommandRow(command, pluginDir) {
  const leading = (shlexSplit(command)[0] || '').replaceAll('{plugin_dir}', pluginDir)
  return leading.includes(path.sep) || INTERPRETERS.has(leading)
}

function domainPlaceholderFinding(command) {
  const bracePattern = /\{[^{}]*\}/g
  let brace
  while ((brace = bracePattern.exec(command))) {
    if (!DOMAIN_JSON_ALLOWED_PLACEHOLDERS.has(brace[0])) {
      return (
        'command uses unrecognised placeholder ' +
        brace[0] +
        '; only {plugin_dir}, {reference}, {spec} and {pass_id} are permitted in domain.json (its own ' +
        'vocabulary, resolved by forge/_shared/domains/__init__.py and workflow_state.py -- not the ' +
        'harness steps.json/gates.json set)'
      )
    }
  }
  const angle = /<[^<>\n]*>/.exec(command)
  if (angle) {
    return 'command uses angle-bracket pseudo-placeholder ' + angle[0] + '; a shell would read this as redirection, not a placeholder'
  }
  return null
}

export function domainJsonFindings(dir, pluginId) {
  const out = []
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(path.join(dir, 'domain.json'), 'utf8'))
  } catch (e) {
    return ['domain.json is not valid JSON: ' + e.message]
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ['domain.json must be a JSON object']
  const unknown = Object.keys(raw).filter((k) => !DOMAIN_JSON_ALLOWED_KEYS.has(k))
  if (unknown.length) out.push('domain.json has unknown key(s): ' + unknown.join(', '))
  if (typeof raw.id !== 'string' || !raw.id) out.push('domain.json: "id" must be a non-empty string')

  const checkSteps = (key, anchorKey) => {
    const steps = raw[key]
    if (steps === undefined) return
    if (!Array.isArray(steps)) {
      out.push('domain.json: "' + key + '" must be an array')
      return
    }
    for (const entry of steps) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || !entry[0] || typeof entry[1] !== 'string' || !entry[1]) {
        out.push('domain.json: "' + key + '" entries must be [stepId, command] pairs of non-empty strings')
        continue
      }
      const [stepId, command] = entry
      // domain.json's own placeholder set (not the harness's); metachar hardening only on command rows
      // (a path form or known interpreter leads them); never the argv0 rule -- see the comment above.
      const bad =
        domainPlaceholderFinding(command) ||
        (isDomainCommandRow(command, dir) ? shellMetacharFinding(command, DOMAIN_JSON_ALLOWED_PLACEHOLDERS) : null)
      if (bad) out.push('domain.json "' + stepId + '": ' + bad)
    }
    if (anchorKey && steps.length && (typeof raw[anchorKey] !== 'string' || !raw[anchorKey])) {
      out.push('domain.json: "' + key + '" is non-empty but "' + anchorKey + '" is missing')
    }
  }
  checkSteps('setupSteps', 'setupAnchorBefore')
  checkSteps('passSteps', 'passAnchorBefore')
  // rigSteps are appended after the FINAL steps as the rig track; there is no anchor by design
  // (forge/_shared/domains/__init__.py documents the same), so no anchor is demanded -- but every
  // row still gets the placeholder, angle-bracket and command-row metachar checks above.
  checkSteps('rigSteps', null)
  if ('specCollection' in raw && (typeof raw.specCollection !== 'string' || !raw.specCollection)) {
    out.push('domain.json: "specCollection" must be a non-empty string')
  }
  return out
}

// A `spec_search_profile.json` path resolves against the contributing plugin's own directory
// (forge/_shared/spec_search.py's `content_root`), never the workspace -- so containment is judged
// against the plugin dir, not `.img2/artifacts/<plugin-id>/` as `provides.artifact.path` is.
function pathEscapesPluginDir(p) {
  if (typeof p !== 'string' || !p) return true
  if (path.isAbsolute(p) || p.startsWith('~')) return true
  const normalized = path.posix.normalize(p)
  return normalized === '..' || normalized.startsWith('../')
}

export function specSearchProfileFindings(dir, pluginId) {
  const out = []
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(path.join(dir, 'spec_search_profile.json'), 'utf8'))
  } catch (e) {
    return ['spec_search_profile.json is not valid JSON: ' + e.message]
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ['spec_search_profile.json must be a JSON object']
  const collections = raw.collections
  if (!collections || typeof collections !== 'object' || Array.isArray(collections)) {
    return ['spec_search_profile.json: "collections" must be an object']
  }

  const checkPathList = (colName, field, value) => {
    if (value === undefined) return
    if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || !v)) {
      out.push('spec_search_profile.json: collections.' + colName + '.' + field + ' must be an array of non-empty strings')
      return
    }
    for (const p of value) {
      if (pathEscapesPluginDir(p)) {
        out.push('spec_search_profile.json: collections.' + colName + '.' + field + ' path ' + JSON.stringify(p) + ' must stay inside the plugin directory')
      }
    }
  }
  const checkPath = (colName, field, value) => {
    if (value === undefined) return
    if (typeof value !== 'string' || !value) {
      out.push('spec_search_profile.json: collections.' + colName + '.' + field + ' must be a non-empty string')
    } else if (pathEscapesPluginDir(value)) {
      out.push('spec_search_profile.json: collections.' + colName + '.' + field + ' path ' + JSON.stringify(value) + ' must stay inside the plugin directory')
    }
  }

  for (const [colName, col] of Object.entries(collections)) {
    if (!col || typeof col !== 'object' || Array.isArray(col)) {
      out.push('spec_search_profile.json: collections.' + colName + ' must be an object')
      continue
    }
    checkPathList(colName, 'source_roots', col.source_roots)
    checkPathList(colName, 'optional_source_roots', col.optional_source_roots)
    checkPathList(colName, 'distilled_records', col.distilled_records)
    checkPath(colName, 'documentation', col.documentation)
    checkPath(colName, 'cache', col.cache)
    if (col.term_aliases !== undefined) {
      if (!col.term_aliases || typeof col.term_aliases !== 'object' || Array.isArray(col.term_aliases)) {
        out.push('spec_search_profile.json: collections.' + colName + '.term_aliases must be an object')
      } else {
        for (const [term, aliases] of Object.entries(col.term_aliases)) {
          if (!Array.isArray(aliases) || aliases.some((a) => typeof a !== 'string' || !a)) {
            out.push('spec_search_profile.json: collections.' + colName + '.term_aliases.' + term + ' must be an array of non-empty strings')
          }
        }
      }
    }
  }
  return out
}

// ---------------------------------------------------------------- prompts

async function confirmOrThrow(prompt) {
  if (!process.stdin.isTTY) {
    throw new CliError(EXIT.NEEDS_INPUT, 'confirmation needed but stdin is not a terminal', 'pass --yes')
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await new Promise((resolve) => {
      let settled = false
      // readline's answer callback never fires on EOF -- only 'close' does.
      rl.once('close', () => {
        if (!settled) {
          settled = true
          resolve(null)
        }
      })
      rl.question(ui.prompt(prompt), (a) => {
        settled = true
        resolve(a)
      })
    })
    if (answer === null || !/^(y|yes)$/i.test(String(answer).trim())) {
      throw new CliError(EXIT.REFUSED, 'cancelled; nothing was changed')
    }
  } finally {
    rl.close()
  }
}

export async function confirmOutOfOrgSource(url, defaultOrg, opts) {
  if (defaultOrg) return
  ui.warn('About to clone and link a non-' + DEFAULT_ORG + ' source: ' + url)
  if (opts.yes) return
  await confirmOrThrow('Proceed?')
}

// ---------------------------------------------------------------- commands

async function cmdInstall(opts) {
  const H = resolveImg2Home(opts.home)
  const legacyHome = path.join(home(), '.img2threejs')
  const legacyRepo = path.join(legacyHome, 'repo')
  const legacyExists = fs.existsSync(legacyRepo)
  if (legacyExists && !opts.migrateLegacy) {
    throw new CliError(
      EXIT.REFUSED,
      'legacy install detected at ' + legacyRepo,
      [
        'the img2 harness replaces the old img2threejs installer layout.',
        'run `img2 install --migrate-legacy` to move the old checkout into ' + backupsDir(H) + ' and continue,',
        'or move ' + legacyHome + ' aside yourself first.',
      ].join('\n'),
    )
  }

  ui.heading('Set up harness')
  ui.table(['Field', 'Value'], [
    ['Home', ui.path(H)],
    ['Source', opts.from ? ui.path(path.resolve(opts.from)) : HARNESS_REPO_URL],
  ])
  if (!opts.yes) await confirmOrThrow('Proceed?')

  ui.step(1, 3, 'Prepare installation home')

  fs.mkdirSync(H, { recursive: true })
  acquireLock(H)
  try {
    for (const d of [pluginsDir(H), generatedDir(H), backupsDir(H)]) fs.mkdirSync(d, { recursive: true })
    if (!fs.existsSync(registryPath(H))) writeRegistry(H, emptyRegistry())
    if (!fs.existsSync(receiptsPath(H))) writeReceipts(H, [])

    if (legacyExists) {
      const dest = moveToBackups(H, legacyRepo, 'legacy-img2threejs-repo')
      ui.info('Legacy checkout moved to backup')
      ui.detail('Backup', ui.path(dest))
      for (const key of Object.keys(HOSTS)) {
        const t = path.join(HOSTS[key].skills(), LEGACY_LINK_NAME)
        const c = classifyTarget(t)
        if (c.state === 'symlink' && c.dangling && (c.resolved === legacyHome || c.resolved.startsWith(legacyHome + path.sep))) {
          fs.unlinkSync(t)
          ui.info('Removed dangling legacy link ' + ui.path(t))
        }
      }
    }

    ui.ok('Registry and installation directories ready')
    ui.step(2, 3, 'Prepare harness checkout')
    const hd = harnessDir(H)
    if (fs.existsSync(hd)) {
      if (!isGitRepo(hd)) {
        throw new CliError(EXIT.REFUSED, hd + ' exists but is not a git checkout; move it aside')
      }
      ui.ok('Kept existing harness checkout')
    } else {
      const src = opts.from ? path.resolve(opts.from) : HARNESS_REPO_URL
      if (opts.from && !fs.existsSync(src)) throw new CliError(EXIT.FAIL, '--from path does not exist: ' + src)
      const tag = opts.from ? null : latestTagFor(src)
      if (!tag && !opts.from) ui.warn('No semver tag reachable at ' + src + '; using HEAD of the default branch')
      ui.info('Cloning harness')
      git(['clone', '-q', ...(tag ? ['--branch', tag] : []), src, hd])
      ui.ok('Harness cloned' + (tag ? ' at ' + tag : ''))
    }
    ui.detail('Checkout', ui.path(hd))
    ui.step(3, 3, 'Configure agent access')

    ensureLauncher(H)

    if (fs.existsSync(HOSTS.claude.configRoot())) {
      const changed = mergeSettingsFile(HOSTS.claude.settings(), H)
      ui.ok(changed ? 'Claude Code permissions updated' : 'Claude Code permissions already cover this home')
      ui.detail('Settings', ui.path(HOSTS.claude.settings()))
    } else {
      ui.info('Claude Code not detected; settings left unchanged')
    }
    if (opts.autoInstall) {
      fs.writeFileSync(autoInstallPath(H), new Date().toISOString() + ' official-public-catalog\n')
      ui.ok('Opt-in recorded: `img2 ensure` may add missing public official catalog plugins')
      ui.detail('Marker', ui.path(autoInstallPath(H)))
    }
    if (opts.noCore) ui.info('Core skill skipped (--no-core); `img2 setup` or `img2 install` without --no-core adds it')
    else installCore(H, loadLocks().plugins.core, { out: true })
    ui.ok('Harness ready')
    return EXIT.OK
  } finally {
    releaseLock()
  }
}

// Clone/advance the core at its lock pin, then link it into every detected host skill dir. The caller holds
// the home lock. Foreign occupants of a host link path are refused before any download.
function installCore(H, pin, { offline = false, out = false } = {}) {
  const hosts = detectedHosts()
  for (const key of hosts) assertClaimable(coreLinkTarget(key), H)
  let result
  try { result = ensureCoreCheckout(H, pin, { offline }) } catch (e) { throw asCliError(e) }
  for (const key of hosts) {
    const target = coreLinkTarget(key)
    const outcome = ensureLink(target, coreDir(H), H)
    recordReceipt(H, { host: key, plugin: 'core', target, canonical: coreDir(H) })
    if (out) ui.table(['Host', 'Status', 'Skill'], [[HOSTS[key].label, outcome, ui.path(target)]], { statusColumn: 1 })
  }
  if (out) {
    ui.ok('Core ' + result.action + ' at ' + result.head)
    ui.detail('Router', ui.path(routePathOf(H)))
  }
  return result
}

// Newest reachable semver tag on a remote, or null if it has none (untagged, or tags that don't
// parse as semver). Shared by `add` (pick a ref when none is pinned) and `update` (decide whether a
// newer tag exists).
function latestTagFor(url) {
  return newestSemverTag(git(['ls-remote', '--tags', url])
    .split('\n')
    .map((line) => line.split('refs/tags/')[1])
    .filter((t) => t && !t.endsWith('^{}')))
}

function newestSemverTag(names) {
  const tags = names
    .map((t) => ({ tag: t, key: parseSemver(t.replace(/^v/, '')) }))
    .filter((t) => t.key)
    .sort((a, b) => cmpSemver(b.key, a.key))
  return tags.length ? tags[0].tag : null
}

// Moves the harness checkout forward to `target` (default: newest semver tag on the official
// remote), but only an official, clean checkout whose HEAD is a strict ancestor of that tag -- so a
// local/dev checkout is never touched and nothing is ever downgraded. `check` reports without moving.
function advanceHarness(H, target, check = false) {
  const hd = harnessDir(H)
  const skip = (reason) => ({ status: 'skipped', reason })
  if (!fs.existsSync(hd) || !isGitRepo(hd)) return skip('no checkout')
  let origin = ''
  try {
    origin = git(['config', '--get', 'remote.origin.url'], hd)
  } catch { /* no origin: treated as local below */ }
  if (origin.replace(/\.git$/, '') !== HARNESS_REPO_URL) return skip('local origin')
  if (gitIsDirty(hd)) return skip('dirty')
  try {
    git(['fetch', '--quiet', '--tags', 'origin'], hd)
  } catch (err) {
    return skip('fetch failed: ' + String(err.detail || err.message).split('\n')[0])
  }
  const tag = target || newestSemverTag(git(['tag', '--list'], hd).split('\n'))
  if (!tag) return skip('no semver tag on origin')
  let tagSha
  try {
    tagSha = git(['rev-parse', '--verify', '-q', 'refs/tags/' + tag + '^{commit}'], hd)
  } catch {
    return skip('tag ' + tag + ' not on origin')
  }
  const head = git(['rev-parse', 'HEAD'], hd)
  let behind = false
  try {
    git(['merge-base', '--is-ancestor', head, tagSha], hd)
    behind = head !== tagSha
  } catch { /* exit 1: not an ancestor */ }
  if (!behind) return skip('not behind ' + tag)
  if (check) return { status: 'pending', tag }
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], hd)
  git(['checkout', '-q', '--detach', 'refs/tags/' + tag], hd)
  if (branch !== 'HEAD') ui.info('Harness checkout left branch "' + branch + '"; now detached at ' + tag)
  return { status: 'updated', tag }
}

// Clears a stale leftover from a previous crashed run under the same pid and ensures the parent
// (pluginsDir(H)) exists; the dir itself is left for the caller to create when it actually has
// content to put there. Shared by the git and npm fetch paths so "staging directory" has one
// lifecycle, not one hand-written per source kind.
function freshStagingDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(path.dirname(dir), { recursive: true })
  return dir
}

async function resolveRefAndClone(H, spec, opts) {
  const { url, label, defaultOrg } = resolveSource(spec, opts.allowAnySource)
  await confirmOutOfOrgSource(url, defaultOrg, opts)
  const staging = freshStagingDir(path.join(pluginsDir(H), '.staging-' + process.pid))

  let ref = opts.ref || latestTagFor(url)

  git(['clone', '-q', url, staging])
  if (ref) {
    try {
      git(['checkout', '-q', '--detach', ref], staging)
    } catch {
      git(['checkout', '-q', '--detach', 'origin/' + ref], staging)
    }
  } else {
    ref = git(['rev-parse', '--abbrev-ref', 'HEAD'], staging)
    ui.warn('No semver tag reachable at ' + url + '; using HEAD of default branch "' + ref + '"')
  }
  const resolvedSha = git(['rev-parse', 'HEAD'], staging)
  return { staging, label, ref, resolvedSha }
}

// One `npm view` call, parsed and validated -- shared by `resolveNpmAndFetch` (add) and `cmdUpdate`
// (check for a newer version), so update never has to view a package a second time just to fetch
// the version it already viewed.
function npmViewInfo(nameAtSpec) {
  const viewed = npm(['view', nameAtSpec, 'version', 'dist.integrity', '--json'])
  let info
  try {
    info = JSON.parse(viewed)
  } catch (err) {
    throw new CliError(EXIT.FAIL, 'npm view ' + nameAtSpec + ' did not return JSON', viewed)
  }
  // A version range matching more than one release comes back as an array; a concrete version or
  // the default "latest" tag (our only two spec forms) always resolves to exactly one, but take the
  // newest rather than crash if npm's own resolution ever disagrees.
  if (Array.isArray(info)) info = info[info.length - 1]
  if (!info || typeof info.version !== 'string' || !info.dist || typeof info.dist.integrity !== 'string') {
    throw new CliError(EXIT.FAIL, 'npm view ' + nameAtSpec + ' did not return a version and dist.integrity', viewed)
  }
  return { version: info.version, integrity: info.dist.integrity }
}

// Fetches one already-resolved npm package version into a fresh staging dir under pluginsDir(H).
// Version/integrity resolution is npmViewInfo's job, kept separate for the same reason.
function fetchNpmTarball(H, name, version) {
  const staging = freshStagingDir(path.join(pluginsDir(H), '.staging-' + process.pid))
  const packStaging = freshStagingDir(path.join(pluginsDir(H), '.staging-pack-' + process.pid))
  fs.mkdirSync(packStaging, { recursive: true })
  try {
    npm(['pack', name + '@' + version, '--pack-destination', packStaging])
    const tarballs = fs.readdirSync(packStaging).filter((f) => f.endsWith('.tgz'))
    if (tarballs.length !== 1) {
      throw new CliError(
        EXIT.FAIL,
        'npm pack ' + name + '@' + version + ' produced ' + tarballs.length + ' tarball(s) in ' + packStaging + ', expected 1',
      )
    }
    fs.mkdirSync(staging, { recursive: true })
    // A published tarball's content sits under a "package/" prefix; strip it so `staging` mirrors
    // exactly what a git checkout of the plugin repo root would put there.
    tar(['-xzf', path.join(packStaging, tarballs[0]), '-C', staging, '--strip-components=1'])
  } finally {
    fs.rmSync(packStaging, { recursive: true, force: true })
  }
  return staging
}

// npm's counterpart to resolveRefAndClone: same return shape ({staging, label, ref, resolvedSha}),
// so `cmdAdd` needs only pick which of the two to call, never branch afterwards. `ref` is the
// resolved version; `resolvedSha` is npm's own `dist.integrity` (a `sha512-...` string, not a git
// SHA -- this harness has no other notion of "pinned content hash" for a package it did not clone,
// and integrity is exactly that for a tarball).
async function resolveNpmAndFetch(H, spec, opts) {
  const { name, version: wantVersion } = parseNpmSpec(spec)
  const { defaultOrg } = resolveNpmSource(name, opts.allowAnySource)
  const label = 'npm:' + name
  await confirmOutOfOrgSource(label, defaultOrg, opts)

  const nameAtSpec = wantVersion ? name + '@' + wantVersion : name
  const { version, integrity } = npmViewInfo(nameAtSpec)
  const staging = fetchNpmTarball(H, name, version)
  return { staging, label, ref: version, resolvedSha: integrity }
}

async function cmdAdd(opts, spec) {
  if (!spec && !opts.link) throw new CliError(EXIT.REFUSED, 'add needs <plugin-id>, <org/repo>, a URL, npm:<name>, or --link <localpath>')
  if (spec && opts.link) throw new CliError(EXIT.REFUSED, 'add takes either a source spec or --link, not both')
  const H = resolveImg2Home(opts.home)
  if (!fs.existsSync(harnessDir(H))) {
    throw new CliError(EXIT.FAIL, 'no harness checkout at ' + harnessDir(H), 'run `img2 install` first')
  }
  let catalogPlugin = null
  if (spec && spec.trim() === spec && NAME_RE.test(spec)) {
    if (opts.plugin && opts.plugin !== spec) {
      throw new CliError(EXIT.REFUSED, 'plugin ID "' + spec + '" does not match --plugin "' + opts.plugin + '"')
    }
    const registered = findRow(readRegistry(H), spec)
    if (registered && !opts.force) {
      const local = typeof registered.repo === 'string' && registered.repo.startsWith('link:')
      throw new CliError(local ? EXIT.REFUSED : EXIT.FAIL,
        'plugin "' + spec + '" is already registered' + (local ? ' as a local link' : ''),
        'Nothing changed. Use --force only if you intend to back up and replace this registration.')
    }
    const catalog = await getCatalog()
    catalogPlugin = catalog.plugins.find(plugin => plugin.id === spec)
    if (!catalogPlugin) {
      throw new CliError(EXIT.REFUSED, 'unknown official plugin "' + spec + '"', 'Run `img2 plugins` to see available IDs.')
    }
    spec = catalogPlugin.source
    opts = { ...opts, plugin: catalogPlugin.id }
  }

  ui.heading('Install plugin')
  ui.table(['Field', 'Value'], [
    ['Source', opts.link ? ui.path(path.resolve(opts.link)) : spec],
    ['Home', ui.path(H)],
  ])
  if (catalogPlugin?.access === 'private') ui.info('Private source: authorized Git access to the repository is required.')
  ui.step(1, 3, opts.link ? 'Read and validate local plugin' : 'Fetch and validate plugin')
  acquireLock(H)
  let staging = null
  try {
    let manifest, row, source
    if (opts.link) {
      source = path.resolve(opts.link)
      if (!fs.existsSync(source) || !fs.statSync(source).isDirectory()) {
        throw new CliError(EXIT.FAIL, '--link must name an existing directory', source)
      }
      manifest = readManifest(source)
      row = { id: manifest.name, repo: 'link:' + source, ref: 'local', resolvedSha: 'local', addedAt: new Date().toISOString() }
    } else {
      const cloned = spec.startsWith('npm:') ? await resolveNpmAndFetch(H, spec, opts) : await resolveRefAndClone(H, spec, opts)
      staging = cloned.staging
      manifest = readManifest(staging)
      row = { id: manifest.name, repo: cloned.label, ref: cloned.ref, resolvedSha: cloned.resolvedSha, addedAt: new Date().toISOString() }
    }
    const id = row.id
    if (opts.plugin && opts.plugin !== id) {
      throw new CliError(EXIT.REFUSED, 'source plugin "' + id + '" does not match expected "' + opts.plugin + '"')
    }
    ui.ok('Validated ' + id + ' ' + manifest.version)
    ui.table(['Field', 'Value'], [
      ['Ref', row.ref],
      ['Pin', shortSha(row.resolvedSha)],
    ])

    const reg = readRegistry(H)
    const existing = findRow(reg, id)
    if (existing && !opts.force) {
      throw new CliError(
        EXIT.FAIL,
        'plugin "' + id + '" is already registered',
        'row: ' + JSON.stringify(existing) + ' -- pass --force to replace it',
      )
    }
    // `--force` replaces the row wholesale, but a hand-authored key on the old row (added
    // outside img2, e.g. a future per-row override) is not img2's to discard.
    if (existing) {
      for (const k of Object.keys(existing)) {
        if (!ROW_KEYS.includes(k)) row[k] = existing[k]
      }
    }

    const hosts = detectedHosts()
    for (const key of hosts) {
      assertClaimable(path.join(HOSTS[key].skills(), linkName(id)), H)
    }

    ui.step(2, 3, 'Register and link hosts')
    const dest = cloneDir(H, id)
    if (existing) {
      reg.plugins = reg.plugins.filter((r) => r.id !== id)
      if (classifyTarget(dest).state !== 'absent') {
        const backup = moveToBackups(H, dest, id)
        ui.info('Previous checkout moved to backup')
        ui.detail('Backup', ui.path(backup))
      }
    } else if (classifyTarget(dest).state !== 'absent') {
      if (!opts.force) {
        throw new CliError(EXIT.REFUSED, dest + ' exists on disk but is not registered', 'pass --force to back it up and replace it')
      }
      const backup = moveToBackups(H, dest, id)
      ui.info('Existing directory moved to backup')
      ui.detail('Backup', ui.path(backup))
    }

    if (opts.link) {
      fs.symlinkSync(source, dest, 'junction')
    } else {
      fs.renameSync(staging, dest)
      staging = null
    }

    addRow(reg, row)
    writeRegistry(H, reg)

    if (!hosts.length) {
      ui.warn('No agent host detected (' + Object.values(HOSTS).map(host => host.label).join(', ') + '); no skill links created')
    }
    for (const key of hosts) {
      const target = path.join(HOSTS[key].skills(), linkName(id))
      const outcome = ensureLink(target, dest, H)
      recordReceipt(H, { host: key, plugin: id, target, canonical: dest })
      ui.table(['Host', 'Status', 'Skill'], [[HOSTS[key].label, outcome, ui.path(target)]], { statusColumn: 1 })
    }

    ui.step(3, 3, 'Sync generated files')
    syncAll(H, false)
    ui.ok('Installed ' + id + ' ' + manifest.version)
    ui.next(['npx', '@img2threejs/img2', 'doctor', '--home', H])
    return EXIT.OK
  } finally {
    if (staging) fs.rmSync(staging, { recursive: true, force: true })
    releaseLock()
  }
}

async function cmdRemove(opts, id) {
  if (!id) throw new CliError(EXIT.REFUSED, 'remove needs a plugin id')
  const H = resolveImg2Home(opts.home)
  ui.heading('Remove plugin')
  ui.table(['Field', 'Value'], [['Plugin', id], ['Home', ui.path(H)]])
  acquireLock(H)
  try {
    const reg = readRegistry(H)
    removeRow(reg, id)

    for (const key of Object.keys(HOSTS)) {
      const target = path.join(HOSTS[key].skills(), linkName(id))
      const c = classifyTarget(target)
      if (c.state === 'absent') continue
      if (c.state !== 'symlink' || !underHome(c.resolved, H)) {
        ui.warn('Leaving ' + target + ' in place (not owned by img2)')
        continue
      }
      fs.unlinkSync(target)
      ui.table(['Host', 'Status', 'Skill'], [[HOSTS[key].label, 'unlinked', ui.path(target)]], { statusColumn: 1 })
    }
    writeReceipts(H, readReceipts(H).filter((e) => e.plugin !== id))

    const dest = cloneDir(H, id)
    if (classifyTarget(dest).state !== 'absent') {
      const backup = moveToBackups(H, dest, id)
      ui.table(['Field', 'Value'], [['Previous checkout', ui.path(dest)], ['Backup', ui.path(backup)]])
    }

    writeRegistry(H, reg)
    syncAll(H, false)
    ui.ok('Removed ' + id)
    return EXIT.OK
  } finally {
    releaseLock()
  }
}

async function cmdList(opts) {
  const H = resolveImg2Home(opts.home)
  const reg = readRegistry(H)
  ui.heading('Registered plugins')
  ui.table(['Field', 'Value'], [['Home', ui.path(H)], ['Registered', reg.plugins.length]])
  if (!reg.plugins.length) {
    ui.info('No plugins registered. Browse the official catalog:')
    ui.command(['img2', 'plugins'])
    return EXIT.OK
  }
  const rows = [...reg.plugins].sort((a, b) => a.id.localeCompare(b.id)).map(row => {
    let version = '?'
    try {
      version = JSON.parse(fs.readFileSync(path.join(cloneDir(H, row.id), 'plugin.json'), 'utf8')).version || '?'
    } catch { /* listed anyway; doctor reports the cause */ }
    return [row.id, version, row.ref, shortSha(row.resolvedSha)]
  })
  ui.table(['Plugin', 'Version', 'Ref', 'Pin'], rows)
  return EXIT.OK
}

// Setup owns sequencing; these adapters retain the existing registry, Git and host-link rules.
async function cmdSetup(opts, args) {
  if (args.length) throw new CliError(EXIT.REFUSED, 'setup takes no positional arguments')
  const allowed = new Set(['home', 'from', 'yes', 'plugins', 'minimal', 'skip', 'offline', 'allowWeakHash', 'strictHash', 'help', 'showVersion'])
  for (const [key, value] of Object.entries(opts)) {
    if (allowed.has(key) || value === null || value === false) continue
    throw new CliError(EXIT.REFUSED, 'setup does not support --' + key.replace(/[A-Z]/g, c => '-' + c.toLowerCase()))
  }
  const H = resolveImg2Home(opts.home)
  return runSetup(opts, H, {
    installNeeded: () => {
      if (fs.existsSync(harnessDir(H)) && !isGitRepo(harnessDir(H))) {
        throw new CliError(EXIT.REFUSED, 'harness path is not a Git checkout; move it aside before setup')
      }
      return !fs.existsSync(harnessDir(H)) || !fs.existsSync(registryPath(H)) || !fs.existsSync(receiptsPath(H))
    },
    verifyHarness: () => verifyInstalledHarness(H),
    pluginState: pin => {
      const row = findRow(readRegistry(H), pin.id)
      const dir = cloneDir(H, pin.id)
      const target = classifyTarget(dir)
      if (!row) {
        if (target.state !== 'absent') throw new CliError(EXIT.REFUSED, 'unregistered plugin path exists: ' + dir, 'move it aside or register it explicitly; setup will not overwrite it')
        return { action: 'add', ref: null }
      }
      const normalize = source => String(source).replace(/\.git$/, '').replace(/^https:\/\/github\.com\//, '')
      if (row.repo?.startsWith('link:') || normalize(row.repo) !== normalize(pin.repo) || target.state === 'symlink') {
        throw new CliError(EXIT.REFUSED, 'setup will not replace local or foreign registration ' + pin.id, 'use explicit img2 add --force only if replacement is intended')
      }
      if (target.state === 'absent') return { action: 'replace', ref: null }
      if (!isGitRepo(dir) || normalize(git(['remote', 'get-url', 'origin'], dir)) !== normalize(pin.repo)) {
        throw new CliError(EXIT.REFUSED, 'setup requires a managed official Git checkout for ' + pin.id)
      }
      if (gitIsDirty(dir)) throw new CliError(EXIT.REFUSED, 'setup will not overwrite dirty checkout ' + dir, 'preserve your changes before rerunning setup')
      const actual = git(['rev-parse', 'HEAD'], dir)
      return { action: actual === pin.commit && row.resolvedSha === actual ? 'keep' : 'replace', ref: actual }
    },
    // setup runs the core step itself (corePlan/core), so install must not repeat it
    install: o => cmdInstall({ ...o, noCore: true }),
    corePlan: pin => {
      for (const key of detectedHosts()) assertClaimable(coreLinkTarget(key), H)
      let state
      try { state = coreState(H, pin) } catch (e) { throw asCliError(e) }
      return { action: state.state === 'at-pin' ? 'keep' : state.state === 'absent' ? 'add' : 'update', ref: state.head }
    },
    core: (pin, { offline }) => {
      acquireLock(H)
      try { return installCore(H, pin, { offline }) ? EXIT.OK : EXIT.FAIL } finally { releaseLock() }
    },
    writeProvisionRecord: info => writeProvisionRecord(H, info),
    add: cmdAdd,
    keep: pin => {
      acquireLock(H)
      try {
        const dir = cloneDir(H, pin.id)
        for (const key of detectedHosts()) {
          const target = path.join(HOSTS[key].skills(), linkName(pin.id))
          ensureLink(target, dir, H)
          recordReceipt(H, { host: key, plugin: pin.id, target, canonical: dir })
        }
        return EXIT.OK
      } finally { releaseLock() }
    },
    sync: cmdSync,
    doctor: cmdDoctor,
  })
}

// scripts/e2e/route_one.py in the core reads <home>/provision.json: the pins HarnessPin verifies plus the jev dir.
// Written only after setup proved every step; contains no secret, only paths and public hashes.
export function writeProvisionRecord(H, { python, lockDigest }) {
  // Every path is recorded realpath-resolved (/tmp -> /private/tmp on macOS): the core's HarnessPin compares
  // root.resolve() with the recorded root and refuses anything else with harness-pin-required.
  const real = (p) => fs.realpathSync(p)
  // the interpreter keeps its own file name (a venv-style link must not resolve to its base), only its directory is canonical
  const realDir = (p) => { try { return path.join(fs.realpathSync(path.dirname(p)), path.basename(p)) } catch { return p } }
  const home = real(H)
  const hd = real(harnessDir(H))
  const launcher = real(path.join(hd, 'bin', 'img2.mjs'))
  const node = real(process.execPath)
  const core = real(coreDir(H))
  const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  const plugins = {}
  for (const row of readRegistry(H).plugins) {
    plugins[row.id] = { sha: row.resolvedSha, resolvedSha: row.resolvedSha, installedDir: real(cloneDir(H, row.id)) }
  }
  const record = {
    kind: 'img2.setup-provision', version: 1, status: 'ok', writtenAt: new Date().toISOString(),
    img2Home: home, lockDigest,
    python: python ? { ...python, path: python.path ? realDir(python.path) : python.path } : null,
    core: { dir: core, route: real(routePathOf(H)), commit: git(['rev-parse', 'HEAD'], core) },
    pins: {
      harnessSha: git(['rev-parse', 'HEAD'], hd), harnessRoot: hd,
      harnessExecutable: launcher, harnessExecutableSha256: sha256(launcher),
      node, nodeSha256: sha256(node), plugins,
    },
  }
  const file = path.join(H, 'provision.json')
  fs.writeFileSync(file + '.tmp', JSON.stringify(record, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(file + '.tmp', file)
  return file
}

// Runtime provisioning is its own module tree (bin/runtime); here it only gets argv, home and exit codes.
async function cmdProvision(opts) {
  const deps = realDeps()
  if (opts.json) deps.out = (line) => process.stdout.write(line + '\n')
  try {
    return await runProvision(opts, resolveImg2Home(opts.home), deps)
  } catch (e) {
    if (e instanceof ProvisionRefusal) throw new CliError(e.code, e.message, e.detail)
    throw e
  }
}

// Prints where the router lives so a clean home can run it: <home>/core/forge/route.py.
async function cmdCorePath(opts) {
  const H = resolveImg2Home(opts.home)
  const route = routePathOf(H)
  if (!fs.existsSync(route)) {
    throw new CliError(EXIT.FAIL, 'no core router at ' + route, 'run `img2 setup` (or `img2 install`) to check out the pinned core')
  }
  if (opts.json) {
    let python = null
    try {
      const candidate = managedPythonPath(H, loadLocks().lockDigest)
      if (fs.existsSync(candidate)) python = candidate
    } catch { /* reported as null: the runtime has not been provisioned */ }
    console.log(JSON.stringify({ core: coreDir(H), route, commit: git(['rev-parse', 'HEAD'], coreDir(H)), python }))
  } else {
    console.log(route)
  }
  return EXIT.OK
}
// Download selection is separate from the core's unchanged routing and execution authority.
async function prepareRouteWithPlugins(home, args) {
  const prepare = () => prepareCoreRun({ kind: 'route', args, home })
  const request = routeInstallRequest(args)
  if (!request || process.env.IMG2_AUTO_INSTALL === '0' || !fs.existsSync(autoInstallPath(home))) return prepare()
  const loaded = loadRouteRecord(home)
  home = loaded.home
  findPillowEnv(loaded)
  const hd = fs.realpathSync(harnessDir(home))
  if (hd !== loaded.record.pins.harnessRoot || path.join(hd, 'bin/img2.mjs') !== loaded.record.pins.harnessExecutable
    || git(['rev-parse', 'HEAD'], hd) !== loaded.record.pins.harnessSha || gitIsDirty(hd)) {
    throw new CliError(EXIT.REFUSED, 'automatic route installation requires the clean setup-pinned harness')
  }
  for (const name of ['catalog.json', 'plugins.lock.json', 'dependencies.lock.json']) {
    if (!fs.lstatSync(path.join(hd, name)).isFile()) throw new CliError(EXIT.REFUSED, 'pinned installation metadata must be a regular file: ' + name)
  }
  const locked = loadLocks(hd)
  if (locked.lockDigest !== loaded.record.lockDigest) throw new CliError(EXIT.REFUSED, 'the runtime and installed dependency lock differ; rerun setup')
  const pins = routeInstallPins(locked.plugins, request)
  if (!pins.length) return prepare()
  const selectors = JSON.parse(fs.readFileSync(path.join(home, 'runtime/selectors.json'), 'utf8'))
  for (const pin of pins) {
    if (pin.visibility !== 'public' || !pin.selectable || pin.pinState !== 'on-origin') {
      throw new CliError(EXIT.REFUSED, 'route installation requires a public, selectable, on-origin pin: ' + pin.id)
    }
    resolveSelection({ lock: locked.lock, pluginsLock: locked.plugins, platform: detectPlatform(), plugins: [pin.id], profile: 'full' })
    if (selectors.schema !== 1 || selectors.lockDigest !== loaded.record.lockDigest || selectors.pluginsLockDigest !== locked.pluginsDigest
      || !Array.isArray(selectors.selectedPlugins) || !selectors.selectedPlugins.includes(pin.id)) {
      throw new CliError(EXIT.REFUSED, 'the provisioned runtime does not select ' + pin.id, 'run setup with this plugin before requesting its producer')
    }
  }
  const until = Date.now() + 30_000
  for (;;) {
    // Do not invoke age-based recovery while another installer owns the home lock.
    if (!fs.lstatSync(lockPath(home), { throwIfNoEntry: false })) {
      try { acquireLock(home); break } catch (error) {
        if (!fs.lstatSync(lockPath(home), { throwIfNoEntry: false })) throw error
      }
    }
    if (Date.now() >= until) throw new CliError(EXIT.REFUSED, 'another installer still owns ' + lockPath(home))
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  try {
    for (const pin of pins) await installRoutePin(home, pin)
    return prepare()
  } finally { releaseLock() }
}

function verifiedRouteCard(dir, pin) {
  let raw, card
  try {
    const file = path.join(dir, 'route.json')
    if (!fs.lstatSync(file).isFile()) throw new Error('not a regular route card')
    raw = fs.readFileSync(file)
    card = JSON.parse(raw)
  } catch { throw new CliError(EXIT.REFUSED, 'the exact pinned route card is missing or malformed: ' + pin.id) }
  if (createHash('sha256').update(raw).digest('hex') !== pin.routing.routeCardSha256 || !isDeepStrictEqual(card, pin.routing.card)) {
    throw new CliError(EXIT.REFUSED, 'the downloaded route card differs from its exact locked snapshot: ' + pin.id)
  }
  return card
}

async function installRoutePin(H, pin) {
  const normalize = value => String(value).replace(/\.git$/, '').replace(/^https:\/\/github\.com\//, '')
  const reg = readRegistry(H)
  const existing = findRow(reg, pin.id)
  const dest = cloneDir(H, pin.id)
  if (existing) {
    if (normalize(existing.repo) !== normalize(pin.repo) || existing.resolvedSha !== pin.commit
      || classifyTarget(dest).state !== 'directory' || !isGitRepo(dest)
      || git(['rev-parse', 'HEAD'], dest) !== pin.commit
      || normalize(git(['remote', 'get-url', 'origin'], dest)) !== normalize(pin.repo) || gitIsDirty(dest)) {
      throw new CliError(EXIT.REFUSED, 'route will not replace local, dirty or differently pinned plugin ' + pin.id, 'use explicit setup to choose a replacement')
    }
    verifiedRouteCard(dest, pin)
    return
  }
  if (classifyTarget(dest).state !== 'absent') throw new CliError(EXIT.REFUSED, 'unregistered plugin path exists: ' + dest)
  const links = detectedHosts().map(host => ({ host, target: path.join(HOSTS[host].skills(), linkName(pin.id)) }))
  for (const { target } of links) assertClaimable(target, H)
  const snapshots = new Map(), createdDirs = new Set()
  const remember = file => {
    const st = fs.lstatSync(file, { throwIfNoEntry: false })
    if (st && !st.isFile() && !st.isSymbolicLink()) throw new CliError(EXIT.REFUSED, 'not an installation file: ' + file)
    snapshots.set(file, !st ? null : st.isSymbolicLink() ? { link: fs.readlinkSync(file) } : { bytes: fs.readFileSync(file), mode: st.mode & 0o777 })
  }
  const parents = dir => {
    for (let p = dir; !fs.existsSync(p); p = path.dirname(p)) createdDirs.add(p)
    fs.mkdirSync(dir, { recursive: true })
  }
  for (const dir of [pluginsDir(H), generatedDir(H)]) {
    const st = fs.lstatSync(dir, { throwIfNoEntry: false })
    if (st && (!st.isDirectory() || st.isSymbolicLink())) throw new CliError(EXIT.REFUSED, 'not a managed installation directory: ' + dir)
    if (!st) createdDirs.add(dir)
  }
  const staging = path.join(pluginsDir(H), '.staging-' + process.pid)
  let activated = false, failed = false
  try {
    const fetched = await resolveRefAndClone(H, pin.repo, { yes: true, ref: pin.commit })
    if (fetched.resolvedSha !== pin.commit) throw new CliError(EXIT.REFUSED, 'download differs from the exact plugin pin')
    const manifest = readManifest(staging)
    const card = verifiedRouteCard(staging, pin)
    if (manifest.name !== pin.id || !['3d-scene', '3d-object', 'rigged-3d', 'spec-augmentation'].includes(card.outputKind)) {
      throw new CliError(EXIT.REFUSED, 'the pinned plugin is not the requested 3D producer: ' + pin.id)
    }
    const unsafe = unsafeRowFinding(staging)
    if (unsafe) throw new CliError(EXIT.REFUSED, 'unsafe pinned producer: ' + pin.id, unsafe.reason)
    const files = [registryPath(H), receiptsPath(H), path.join(H, 'provision.json'),
      path.join(generatedDir(H), 'index.md'), path.join(generatedDir(H), 'routes.json')]
    for (const file of [...files, ...links.map(link => link.target)]) remember(file)
    for (const file of files) if (snapshots.get(file)?.link) throw new CliError(EXIT.REFUSED, 'installation metadata must not be a symlink: ' + file)
    const receiptBytes = snapshots.get(receiptsPath(H))?.bytes
    const receipts = receiptBytes ? JSON.parse(receiptBytes) : []
    if (!Array.isArray(receipts)) throw new CliError(EXIT.REFUSED, 'invalid installation receipts')
    fs.renameSync(staging, dest); activated = true
    addRow(reg, { id: pin.id, repo: normalize(pin.repo), ref: pin.commit, resolvedSha: pin.commit, addedAt: new Date().toISOString() })
    const expected = computeGenerated(H, reg)
    parents(generatedDir(H))
    for (const { file, want } of generatedIndexTargets(H, expected)) atomicWriteFile(file, want, 0o600)
    for (const file of localFiles(dest)) atomicWriteFile(file, expected.local, 0o600)
    for (const { host, target } of links) {
      parents(path.dirname(target))
      ensureLink(target, dest, H)
      const old = receipts.findIndex(receipt => receipt.target === target)
      if (old !== -1) receipts.splice(old, 1)
      receipts.push({ host, plugin: pin.id, target, canonical: dest, createdAt: new Date().toISOString(), cliVersion: harnessVersion() })
    }
    atomicWriteFile(registryPath(H), JSON.stringify(reg, null, 2) + '\n', 0o600)
    atomicWriteFile(receiptsPath(H), JSON.stringify(receipts, null, 2) + '\n', 0o600)
    const record = JSON.parse(snapshots.get(path.join(H, 'provision.json')).bytes)
    record.pins.plugins[pin.id] = { sha: pin.commit, resolvedSha: pin.commit, installedDir: fs.realpathSync(dest) }
    atomicWriteFile(path.join(H, 'provision.json'), JSON.stringify(record, null, 2) + '\n', 0o600)
    console.error('img2: installed ' + pin.id + ' at exact pin ' + pin.commit + '; continuing the same route request')
  } catch (error) {
    failed = true
    const failures = []
    if (activated) {
      for (const [file, previous] of [...snapshots].reverse()) {
        try {
          if (previous?.link) { fs.rmSync(file, { force: true }); fs.symlinkSync(previous.link, file) }
          else if (previous) atomicWriteFile(file, previous.bytes, previous.mode)
          else fs.rmSync(file, { force: true })
        } catch (rollback) { failures.push(file + ': ' + rollback.message) }
      }
      try { fs.rmSync(dest, { recursive: true, force: true }) } catch (rollback) { failures.push(rollback.message) }
    }
    if (failures.length) throw new CliError(EXIT.FAIL, 'plugin install failed and rollback was incomplete', failures.join('\n'))
    throw error
  } finally {
    fs.rmSync(staging, { recursive: true, force: true })
    if (failed) for (const dir of [...createdDirs].sort((a, b) => b.length - a.length)) {
      try { fs.rmdirSync(dir) } catch (error) { if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error }
    }
  }
}


// `img2 route <route.py args>` / `img2 core-run <script> <args>`: the one supported way to run the pinned core (bin/route.mjs).
// Everything after the command name belongs to the core script, so stdout stays the router's own output.
async function cmdCoreRun(kind, opts, args) {
  let prepared
  try {
    const home = resolveImg2Home(opts.home)
    prepared = kind === 'route' ? await prepareRouteWithPlugins(home, args) : prepareCoreRun({ kind, args, home })
  } catch (e) {
    throw asCliError(e)
  }
  console.error(describeRun(prepared))
  return runCore(prepared)
}

async function cmdDoctorRuntime(opts) {
  try {
    return await runDoctorRuntime({ home: resolveImg2Home(opts.home), json: opts.json, deps: realDeps() })
  } catch (e) {
    if (e instanceof ProvisionRefusal) throw new CliError(e.code, e.message, e.detail)
    throw e
  }
}

// The core is judged against plugins.lock.json "core": right repo, exact commit, clean, route.py present, and
// every detected host's `img2threejs` link pointing at it. Absent is a WARN (nothing to judge), anything
// present but wrong is a FAIL.
function doctorCore(H, err, warn, info) {
  let pin
  try { pin = loadLocks().plugins.core } catch (e) { err('core', 'cannot read the core pin: ' + e.message); return }
  const dir = coreDir(H)
  if (!fs.existsSync(dir)) {
    warn('core', 'core is not installed at ' + dir + '; run `img2 setup` or `img2 install` (pin ' + pin.commit.slice(0, 7) + ')')
    return
  }
  let state
  try { state = coreState(H, pin) } catch (e) { err('core', e.message); return }
  if (state.state !== 'at-pin') err('core', 'core is at ' + state.head + ', not the pinned ' + pin.commit + '; run `img2 setup`')
  else info('core', 'core at pinned ' + pin.commit.slice(0, 7))
  if (!fs.existsSync(routePathOf(H))) err('core', routePathOf(H) + ' is missing')
  for (const key of detectedHosts()) {
    const target = coreLinkTarget(key)
    const c = classifyTarget(target)
    if (c.state === 'absent') err('core', key + ' link missing at ' + target + '; run `img2 setup`')
    else if (c.state !== 'symlink') err('core', key + ': ' + target + ' is a ' + c.state + ', not an img2-owned symlink; refusing to touch it')
    else if (!underHome(c.resolved, H)) err('core', key + ': ' + target + ' -> ' + c.resolved + ' is outside ' + H + '; refusing to touch it')
    else if (c.dangling) err('core', key + ': ' + target + ' dangles (-> ' + c.resolved + ')')
    else if (!samePath(c.resolved, dir)) err('core', key + ': ' + target + ' points at ' + c.resolved + ', not at ' + dir)
  }
}

async function cmdDoctor(opts) {
  if (opts.runtime) return cmdDoctorRuntime(opts)
  const H = resolveImg2Home(opts.home)
  const findings = []
  const err = (plugin, msg) => findings.push({ level: 'FAIL', plugin, msg })
  const warn = (plugin, msg) => findings.push({ level: 'WARN', plugin, msg })
  const info = (plugin, msg) => findings.push({ level: 'INFO', plugin, msg })

  let reg = null
  try {
    reg = readRegistry(H)
  } catch (e) {
    err(null, e.message)
  }
  if (!fs.existsSync(harnessDir(H))) err(null, 'no harness checkout at ' + harnessDir(H) + '; run `img2 install`')

  doctorCore(H, err, warn, info)

  // The base skill's own link is not harness-owned (it is not a row in plugins.json), so doctor
  // cannot judge it -- it can only report the target, which is what makes a wrong-working-copy
  // install visible instead of silently invisible.
  for (const key of detectedHosts()) {
    if (fs.existsSync(coreDir(H))) continue // doctorCore judged the core link
    const baseLink = coreLinkTarget(key)
    const c = classifyTarget(baseLink)
    if (c.state === 'symlink') {
      info(null, key + ': base skill "' + LEGACY_LINK_NAME + '" -> ' + c.resolved + (c.dangling ? ' (dangling)' : ''))
    } else if (c.state !== 'absent') {
      info(null, key + ': base skill "' + LEGACY_LINK_NAME + '" at ' + baseLink + ' is a ' + c.state + ', not a symlink')
    }
  }

  const manifests = new Map()
  if (reg) {
    const seen = new Set()
    const allIds = reg.plugins.map((r) => r.id)
    const allSteps = []
    // Every step across every plugin that carries a valid `provides` -- collected here so the
    // terminal-ordering check (which needs the fully merged `after` graph) can run once, after every
    // plugin's own steps.json has been read.
    const allProvidingSteps = []
    for (const row of reg.plugins) {
      if (seen.has(row.id)) {
        err(row.id, 'duplicate registry row')
        continue
      }
      seen.add(row.id)
      const dir = cloneDir(H, row.id)
      if (!fs.existsSync(dir)) {
        err(row.id, 'registered but no clone at ' + dir)
        continue
      }
      let manifest
      try {
        manifest = readManifest(dir)
        manifests.set(row.id, manifest)
      } catch (e) {
        err(row.id, e.message)
        continue
      }
      if (manifest.name !== row.id) err(row.id, 'manifest name "' + manifest.name + '" does not match the registry id')
      if (manifest.capabilities.length > 1) {
        warn(
          row.id,
          'multi-capability provider: declares ' + manifest.capabilities.length + ' capabilities; each edge resolves independently via `img2 capabilities`',
        )
      }

      // Only meaningful for a git checkout: the rule guards against _img2_local.py landing in a
      // commit, which cannot happen in an npm-fetched or bare --link'd directory that has no .git
      // at all. Requiring a .gitignore entry there would be a git assumption failing a plugin for a
      // hazard that does not exist for it.
      if (isGitRepo(dir)) {
        let ignored = false
        try {
          git(['check-ignore', '-q', '--', '_img2_local.py'], dir)
          ignored = true
        } catch { /* not ignored */ }
        if (!ignored) err(row.id, '.gitignore does not cover _img2_local.py (contract section 4)')
      }

      for (const localFile of localFiles(dir)) {
        const rel = path.relative(dir, localFile)
        if (!fs.existsSync(localFile)) err(row.id, rel + ' is missing; run `img2 sync`')
        else if (fs.readFileSync(localFile, 'utf8') !== localStanza(H)) err(row.id, rel + ' is stale; run `img2 sync`')
      }

      for (const finding of staticToolFindings(dir, row.id, allIds)) err(row.id, finding)

      for (const key of detectedHosts()) {
        const target = path.join(HOSTS[key].skills(), linkName(row.id))
        const c = classifyTarget(target)
        if (c.state === 'absent') err(row.id, key + ' link missing at ' + target + '; re-run `img2 add ... --force`')
        else if (c.state !== 'symlink') err(row.id, key + ': ' + target + ' is a ' + c.state + ', not an img2-owned symlink; refusing to touch it')
        else if (!underHome(c.resolved, H)) err(row.id, key + ': ' + target + ' -> ' + c.resolved + ' is outside ' + H + '; refusing to touch it')
        else if (c.dangling) err(row.id, key + ': ' + target + ' dangles (-> ' + c.resolved + ')')
        else if (!samePath(c.resolved, dir)) err(row.id, key + ': ' + target + ' points at ' + c.resolved + ', not at ' + dir)
      }

      const gatesFile = path.join(dir, 'gates.json')
      if (fs.existsSync(gatesFile)) {
        try {
          const rows = readRowsFile(gatesFile)
          for (const g of topoSort(rows, row.id + '/gates.json')) {
            if ('blocking' in g && typeof g.blocking !== 'boolean') err(row.id, 'gates.json: "' + g.id + '" has a non-boolean "blocking"')
            const bad = rowFinding(g, dir, true)
            if (bad) err(row.id, 'gates.json "' + g.id + '": ' + bad)
          }
        } catch (e) {
          err(row.id, e.message)
        }
      }
      const domainFile = path.join(dir, 'domain.json')
      if (fs.existsSync(domainFile)) {
        try {
          for (const finding of domainJsonFindings(dir, row.id)) err(row.id, finding)
        } catch (e) {
          err(row.id, 'domain.json: ' + e.message)
        }
      }
      const specSearchProfileFile = path.join(dir, 'spec_search_profile.json')
      if (fs.existsSync(specSearchProfileFile)) {
        try {
          for (const finding of specSearchProfileFindings(dir, row.id)) err(row.id, finding)
        } catch (e) {
          err(row.id, 'spec_search_profile.json: ' + e.message)
        }
      }

      const stepsFile = path.join(dir, 'steps.json')
      // provides.{from,to} declared by this plugin's own steps -- gathered while reading steps.json so
      // the manifest<->step cross-validation below (scoped to this one plugin) can run right after.
      const providesByPlugin = []
      if (fs.existsSync(stepsFile)) {
        try {
          const rows = readRowsFile(stepsFile)
          for (const s of rows) {
            if (typeof s.title !== 'string' || !s.title) err(row.id, 'steps.json: "' + (s.id || '?') + '" needs a string "title"')
            const bad = rowFinding(s, dir, false)
            if (bad) err(row.id, 'steps.json "' + (s.id || '?') + '": ' + bad)
            if ('provides' in s) {
              const pbad = providesFinding(s.provides, row.id)
              if (pbad) err(row.id, 'steps.json "' + (s.id || '?') + '" provides: ' + pbad)
              else {
                if (s.provides.from === 'sculpt-spec') {
                  const tbad = targetSiblingFinding(s)
                  if (tbad) err(row.id, 'steps.json "' + (s.id || '?') + '": ' + tbad)
                }
                providesByPlugin.push({ stepId: s.id, from: s.provides.from, to: s.provides.to })
                allProvidingSteps.push({ pluginId: row.id, stepId: s.id })
              }
            }
            allSteps.push(s)
          }
        } catch (e) {
          err(row.id, e.message)
        }
      }

      // Manifest <-> step cross-validation (emission-target-contract §D1). A "target edge" is a
      // manifest capability whose "from" is "sculpt-spec" -- the terminal, whole-artifact transform
      // this contract governs; every other capability edge (e.g. "image" -> ...) is an ordinary domain
      // capability, untouched by `provides` and unaffected by this check, which is why every shipped
      // plugin today (none declares "sculpt-spec" or "provides") sees zero doctor change here.
      if (manifest) {
        for (const cap of manifest.capabilities) {
          if (cap.from !== 'sculpt-spec') continue
          const hasStep = providesByPlugin.some((p) => p.from === cap.from && p.to === cap.to)
          if (!hasStep) {
            err(row.id, 'manifest capability ' + cap.from + ' -> ' + cap.to + ' has no providing step in steps.json')
          }
        }
        for (const p of providesByPlugin) {
          const hasEdge = manifest.capabilities.some((cap) => cap.from === p.from && cap.to === p.to)
          if (!hasEdge) {
            err(row.id, 'steps.json "' + p.stepId + '" provides ' + p.from + ' -> ' + p.to + ' but no manifest capability edge declares it')
          }
        }
        const byTo = new Map()
        for (const p of providesByPlugin) {
          if (!byTo.has(p.to)) byTo.set(p.to, [])
          byTo.get(p.to).push(p.stepId)
        }
        for (const [to, ids] of byTo) {
          if (ids.length > 1) {
            err(row.id, 'two steps provide kind "' + to + '": ' + ids.join(', ') + ' -- a kind must have exactly one providing step per plugin')
          }
        }
      }
    }

    try {
      topoSort(allSteps, 'steps (all plugins)')
    } catch (e) {
      err(null, e.message)
    }

    // A providing step must be terminal: nothing else in the merged step graph -- from any plugin --
    // may run after it (emission-target-contract: "a providing step ordered after a non-terminal step
    // is refused"). Runs regardless of whether topoSort above found a cycle: a cycle is reported on its
    // own, and this check still names any concrete non-terminal provider it can see.
    for (const entry of allProvidingSteps) {
      const dependents = allSteps.filter((s) => Array.isArray(s.after) && s.after.includes(entry.stepId)).map((s) => s.id)
      if (dependents.length) {
        err(entry.pluginId, 'steps.json "' + entry.stepId + '" provides an artifact but is not terminal -- ' + dependents.join(', ') + ' run(s) after it')
      }
    }

    const byEdge = new Map()
    for (const [id, m] of manifests) {
      for (const cap of m.capabilities) {
        const k = cap.from + ' -> ' + cap.to
        if (!byEdge.has(k)) byEdge.set(k, [])
        byEdge.get(k).push(id)
      }
    }
    for (const [k, ids] of byEdge) {
      if (ids.length > 1) warn(null, 'capability ' + k + ' is claimed by ' + ids.join(', ') + '; `img2 capabilities` refuses to resolve this edge -- pass --plugin <id> to disambiguate')
    }

    if (!findings.some((f) => f.level === 'FAIL')) {
      try {
        const targets = syncTargets(H, reg)
        // Same pre-sync rule cmdCapabilities applies: `img2 install` creates generated/ but only
        // add/remove/sync populate it, so a fresh install must not be reported as drifted.
        const neverSynced = generatedIndexTargets(H, computeGenerated(H, reg)).every((t) => !fs.existsSync(t.file))
        const drift = neverSynced
          ? []
          : targets.filter((t) => {
              try {
                return fs.readFileSync(t.file, 'utf8') !== t.want
              } catch {
                return true
              }
            })
        if (drift.length) err(null, 'generated artifacts are out of sync (' + drift.map((t) => t.file).join(', ') + '); run `img2 sync`')
      } catch (e) {
        err(null, e.message)
      }
    }
  }

  const fails = findings.filter((f) => f.level === 'FAIL').length
  const warns = findings.filter((f) => f.level === 'WARN').length

  if (opts.json) {
    console.log(JSON.stringify({ fails, warns, findings: findings.map((f) => ({ level: f.level, plugin: f.plugin, message: f.msg })) }))
    return fails ? EXIT.FAIL : EXIT.OK
  }

  ui.heading('Installation audit')
  if (findings.length) {
    ui.table(['Level', 'Plugin', 'Finding'], findings.map(finding => [
      finding.level, finding.plugin || '-', finding.msg,
    ]), { statusColumn: 0 })
  }
  ui.table(['Field', 'Value'], [
    ['Registered plugins', reg ? reg.plugins.length : 0],
    ['Failures', fails],
    ['Warnings', warns],
  ])
  return fails ? EXIT.FAIL : EXIT.OK
}

async function cmdSync(opts) {
  const H = resolveImg2Home(opts.home)
  ui.heading(opts.check ? 'Check generated files' : 'Sync generated files')
  ui.detail('Home', ui.path(H))
  if (opts.check) {
    syncAll(H, true)
    return EXIT.OK
  }
  acquireLock(H)
  try {
    syncAll(H, false)
    return EXIT.OK
  } finally {
    releaseLock()
  }
}

// ---------------------------------------------------------------- update

// A `link:` row is a symlink to a local dev checkout -- nothing to fetch, the working tree IS the
// current version. An `npm:` row's newest version comes from `npm view`; everything else is a git
// remote, whose newest reachable semver tag comes from `latestTagFor` (same helper `add` uses).
// Re-confirming an already-registered non-default-org source on every update, rather than trusting
// it forever once accepted, matches the existing trust boundary: `add --force` re-confirms too.
async function cmdUpdate(opts, args) {
  const H = resolveImg2Home(opts.home)
  const onlyId = args[0] || null
  const harnessOnly = onlyId === 'harness'
  ui.heading(opts.check ? 'Check harness and plugin updates' : 'Update harness and plugins')
  ui.table(['Field', 'Value'], [['Home', ui.path(H)], ['Selection', onlyId || 'Harness and all registered plugins']])
  acquireLock(H)
  let staging = null
  try {
    let updated = 0
    let pending = 0
    if (!onlyId || harnessOnly) {
      const h = advanceHarness(H, null, opts.check)
      if (h.status === 'pending') pending += 1
      ui.table(['Plugin', 'Status', 'Detail'], [['harness', h.status, h.tag || h.reason]], { statusColumn: 1 })
    }

    const reg = readRegistry(H)
    const rows = harnessOnly ? [] : (onlyId ? reg.plugins.filter((r) => r.id === onlyId) : [...reg.plugins]).sort((a, b) => a.id.localeCompare(b.id))
    if (onlyId && !harnessOnly && !rows.length) throw new CliError(EXIT.FAIL, 'no registered plugin "' + onlyId + '"')

    for (const row of rows) {
      if (row.repo.startsWith('link:')) {
        ui.table(['Plugin', 'Status', 'Ref', 'Source'], [[row.id, 'local', row.ref, row.repo]], { statusColumn: 1 })
        continue
      }

      let latest, fetch
      if (row.repo.startsWith('npm:')) {
        const name = row.repo.slice('npm:'.length)
        // One view up front decides whether there is anything to do; fetch (below) reuses its
        // result instead of viewing the same package a second time just to learn what it just did.
        const info = npmViewInfo(name)
        latest = info.version
        fetch = () => ({ staging: fetchNpmTarball(H, name, info.version), ref: info.version, resolvedSha: info.integrity })
      } else {
        const { url } = resolveSource(row.repo, true)
        latest = latestTagFor(url)
        if (!latest) {
          ui.table(['Plugin', 'Status', 'Ref', 'Source'], [[row.id, 'no tag', row.ref, row.repo]], { statusColumn: 1 })
          continue
        }
        fetch = () => resolveRefAndClone(H, row.repo, { ...opts, ref: latest, allowAnySource: true })
      }
      let cloned = null
      if (!row.repo.startsWith('npm:') && /^[0-9a-f]{40}$/.test(row.ref)) {
        cloned = await fetch()
        staging = cloned.staging
        const ancestor = (from, to) => { try { git(['merge-base', '--is-ancestor', from, to], staging); return true } catch { return false } }
        if (ancestor(cloned.resolvedSha, row.resolvedSha)) {
          fs.rmSync(staging, { recursive: true, force: true }); staging = null
          ui.table(['Plugin', 'Status', 'Ref'], [[row.id, 'kept SHA pin', row.ref]], { statusColumn: 1 })
          continue
        }
        if (!ancestor(row.resolvedSha, cloned.resolvedSha)) {
          throw new CliError(EXIT.REFUSED, row.id + ': release ' + latest + ' is unrelated to the installed SHA pin',
            'The pin was preserved. Select a reviewed descendant pin through setup or explicit add --ref; unrelated histories are never replaced automatically.')
        }
      }

      if (latest === row.ref) {
        ui.table(['Plugin', 'Status', 'Ref'], [[row.id, 'up to date', row.ref]], { statusColumn: 1 })
        continue
      }
      pending += 1
      if (opts.check) {
        ui.table(['Plugin', 'Status', 'Current', 'Latest'], [[row.id, 'pending', row.ref, latest]], { statusColumn: 1 })
        if (staging) { fs.rmSync(staging, { recursive: true, force: true }); staging = null }
        continue
      }

      cloned ??= await fetch()
      staging = cloned.staging
      const manifest = readManifest(staging)
      if (manifest.name !== row.id) {
        const bad = staging
        staging = null
        fs.rmSync(bad, { recursive: true, force: true })
        throw new CliError(EXIT.FAIL, row.id + ': updated manifest name "' + manifest.name + '" no longer matches the registered id')
      }
      const dest = cloneDir(H, row.id)
      const backup = moveToBackups(H, dest, row.id)
      ui.table(['Field', 'Value'], [['Previous checkout', ui.path(dest)], ['Backup', ui.path(backup)]])
      fs.renameSync(staging, dest)
      staging = null
      row.ref = cloned.ref
      row.resolvedSha = cloned.resolvedSha
      updated += 1
      ui.table(['Plugin', 'Status', 'Ref', 'Pin'], [[row.id, 'updated', row.ref, shortSha(row.resolvedSha)]], { statusColumn: 1 })
    }

    if (updated) {
      writeRegistry(H, reg)
      syncAll(H, false)
    }
    if (opts.check) {
      ui.table(['Field', 'Value'], [['Pending updates', pending]])
      return pending ? EXIT.FAIL : EXIT.OK
    }
    ui.table(['Field', 'Value'], [['Updated plugins', updated]])
    return EXIT.OK
  } finally {
    if (staging) fs.rmSync(staging, { recursive: true, force: true })
    releaseLock()
  }
}

// The one command an agent skill may run unprompted, so it takes no options at all (main() refuses
// any before reaching here): public catalog IDs only, add-only. The marker records the human's
// `install --auto-install` opt-in; it is not a barrier against an agent that can write $IMG2_HOME.
async function cmdEnsure(id) {
  const H = resolveImg2Home(null)
  const installHint = 'run: npx --yes @img2threejs/img2@' + harnessVersion() + ' install --yes --auto-install'
  if (!fs.existsSync(harnessDir(H))) {
    throw new CliError(EXIT.NEEDS_INPUT, 'no harness checkout at ' + harnessDir(H), installHint)
  }
  if (process.env.IMG2_AUTO_INSTALL === '0' || !fs.existsSync(autoInstallPath(H))) {
    throw new CliError(EXIT.NEEDS_INPUT, 'automatic plugin installation is not enabled', installHint)
  }
  const catalog = await getCatalog()
  const row = catalog.plugins.find((p) => p.id === id && p.access === 'public')
  if (!row) {
    throw new CliError(EXIT.REFUSED, '"' + id + '" is not a public official plugin ID', 'Run `img2 plugins` to see available IDs.')
  }

  const cli = harnessVersion()
  let checkout = '0.0.0'
  try {
    checkout = JSON.parse(fs.readFileSync(path.join(harnessDir(H), 'package.json'), 'utf8')).version
  } catch { /* unversioned checkout counts as behind */ }
  if (cmpSemver(parseSemver(checkout) || [0, 0, 0], parseSemver(cli)) < 0) {
    acquireLock(H)
    let h
    try {
      h = advanceHarness(H, 'v' + cli)
    } finally {
      releaseLock()
    }
    if (h.status !== 'updated') {
      throw new CliError(EXIT.FAIL, 'harness checkout ' + checkout + ' is older than this CLI ' + cli + ' and was not advanced: ' + h.reason)
    }
  }

  const registered = findRow(readRegistry(H), id)
  if (registered) {
    console.log(id + ' already installed ' + registered.ref)
    return EXIT.OK
  }
  await cmdAdd({ yes: true, plugin: id }, row.source)
  const added = findRow(readRegistry(H), id)
  console.log('ensured ' + id + ' ' + added.ref + ' ' + added.resolvedSha + ' profile-check: run forge/state.py init --help')
  return EXIT.OK
}

// ---------------------------------------------------------------- capability resolution (§13)

// A manifest that fails full validation (e.g. schema too new) may still be legible enough to see
// whether it claims the queried edge -- read the raw JSON ourselves rather than trusting readManifest,
// which throws before it ever looks at "capabilities" for exactly the cases this needs to see through.
function rawCapabilitiesClaim(manifestPath, from, to) {
  try {
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    return Array.isArray(raw.capabilities) && raw.capabilities.some((c) => c && c.from === from && c.to === to)
  } catch {
    return false
  }
}

// One source of truth for "is this plugin's declared work safe to hand to a caller". Doctor reports
// it as a finding; the query refuses on it. Both call commandFinding so they cannot drift apart.
//
// A malformed `provides` shape (bad version, missing artifact fields, an escaping artifact path) is
// checked here too, for the same reason: an artifact-path escape is a write-location safety issue, not
// merely a data-integrity one, so `capabilities` must refuse it exactly as `doctor` does. The
// manifest<->step cross-validation (edge-no-step, step-no-edge, duplicate providers, terminal
// ordering) is NOT re-derived here -- it needs the full registry and every plugin's steps, which
// `cmdDoctor` alone has; a plugin failing only one of those checks may still answer other edges via
// `capabilities` unaffected by this narrower gate. Recorded as a known scope limit, not a drift.
export function unsafeRowFinding(dir) {
  const pluginId = path.basename(dir)
  for (const name of ['steps.json', 'gates.json']) {
    const file = path.join(dir, name)
    if (!fs.existsSync(file)) continue
    let rows
    try {
      rows = readRowsFile(file)
    } catch (e) {
      return { file, reason: e.message }
    }
    for (const r of rows) {
      const bad = rowFinding(r, dir, name === 'gates.json')
      if (bad) return { file, reason: name + ' "' + (r && r.id) + '": ' + bad }
      if (name === 'steps.json' && r && 'provides' in r) {
        const pbad = providesFinding(r.provides, pluginId)
        if (pbad) return { file, reason: name + ' "' + r.id + '" provides: ' + pbad }
        if (r.provides.from === 'sculpt-spec') {
          const tbad = targetSiblingFinding(r)
          if (tbad) return { file, reason: name + ' "' + r.id + '": ' + tbad }
        }
      }
    }
  }
  return null
}

function buildProviderRow(H, dir, row, manifest) {
  const stepsFile = path.join(dir, 'steps.json')
  let steps = []
  if (fs.existsSync(stepsFile)) {
    // A non-program row is handed back as an instruction, never as argv -- there is nothing for the
    // caller to execute, so there is nothing for it to execute by accident.
    steps = topoSort(readRowsFile(stepsFile), row.id + '/steps.json').map((s) => {
      const actor = s.actor || 'program'
      const out =
        actor === 'program'
          ? { id: s.id, actor, argv: stepArgv(s.command, dir) }
          : // {plugin_dir} is resolved for an instruction too. A reader cannot expand it -- handing back
            // "Read {plugin_dir}/grimoire/..." tells an agent to read a path that does not exist.
            // {workspace} and {image} are deliberately left for the caller to fill by value, as in argv.
            { id: s.id, actor, instruction: s.command.replaceAll('{plugin_dir}', dir) }
      // Surfaced verbatim (no placeholder in provides.artifact.path to resolve): a caller resolving a
      // target edge needs the artifact kind and its workspace-relative path, not just that a step exists.
      if (s.provides) out.provides = s.provides
      return out
    })
  }
  const gatesFile = path.join(dir, 'gates.json')
  const gateRunner = fs.existsSync(gatesFile) ? { argv: gateRunnerArgv(H, dir) } : null
  return { plugin: row.id, version: manifest.version, resolvedSha: row.resolvedSha, dir, steps, gateRunner }
}

async function cmdCapabilities(opts) {
  const H = resolveImg2Home(opts.home)
  const from = opts.fromKind || null
  const to = opts.toKind || null
  const query = { from, to }
  const problems = []
  const addProblem = (plugin, p, reason) => problems.push({ plugin, path: p, reason })

  const finish = (status, providers) => {
    // `version` is the envelope's own schema version, not the harness version -- a consumer branches
    // on it. The harness version is advertised by `--version --json`.
    console.log(JSON.stringify({ version: 1, contract: CONTRACT_REVISION, query, status, providers, problems }))
    if (status === 'answered') return EXIT.OK
    if (status === 'ambiguous') return EXIT.NEEDS_INPUT
    return EXIT.FAIL
  }

  let reg
  try {
    reg = readRegistry(H)
  } catch (e) {
    addProblem(null, registryPath(H), e.message)
    return finish('data-fault', [])
  }

  // Registry insertion order is mutated by `img2 add --force`; sort by id so result order is stable.
  const rows = [...reg.plugins].sort((a, b) => a.id.localeCompare(b.id))
  const manifests = new Map()
  let claimedEdgeBroken = false

  for (const row of rows) {
    const dir = cloneDir(H, row.id)
    try {
      manifests.set(row.id, readManifest(dir))
    } catch (e) {
      const manifestPath = path.join(dir, 'plugin.json')
      addProblem(row.id, manifestPath, e.message)
      if (rawCapabilitiesClaim(manifestPath, from, to)) claimedEdgeBroken = true
    }
  }

  // A row that claims the queried edge but cannot be read makes the answer untrustworthy; a row
  // that is broken but irrelevant to this edge stays in problems[] while the answer still returns.
  if (claimedEdgeBroken) return finish('data-fault', [])

  const candidates = []
  for (const row of rows) {
    const manifest = manifests.get(row.id)
    if (!manifest) continue
    const matches = manifest.capabilities.filter((c) => c.from === from && c.to === to)
    if (matches.length === 0) continue
    const dir = cloneDir(H, row.id)
    if (matches.length > 1) {
      addProblem(
        row.id,
        path.join(dir, 'plugin.json'),
        'declares ' + from + ' -> ' + to + ' ' + matches.length + ' times; a provider is unresolvable for an edge it declares more than once',
      )
      continue
    }
    // The query must refuse exactly what doctor refuses. Without this the two disagree, and a caller
    // told to branch on `status` executes a command doctor had already failed -- on a
    // case-insensitive filesystem `Read foo.md` even resolves to /usr/bin/read and exits 0, so the
    // caller reads silent success. A provider with any unsafe row is not a usable answer for the
    // edge; it belongs in problems[], never in providers[].
    const unsafe = unsafeRowFinding(dir)
    if (unsafe) {
      addProblem(row.id, unsafe.file, unsafe.reason)
      claimedEdgeBroken = true
      continue
    }
    try {
      candidates.push(buildProviderRow(H, dir, row, manifest))
    } catch (e) {
      addProblem(row.id, dir, e.message)
      claimedEdgeBroken = true
    }
  }

  // Re-check after the row scan: a provider filtered out above claimed this edge, so an empty answer
  // here is a configuration fault, not absence.
  if (claimedEdgeBroken && !candidates.length) return finish('data-fault', [])

  let status, providers
  if (opts.plugin) {
    const named = candidates.find((c) => c.plugin === opts.plugin)
    if (!named) {
      if (!problems.some((p) => p.plugin === opts.plugin)) {
        addProblem(opts.plugin, cloneDir(H, opts.plugin), 'named --plugin does not claim ' + from + ' -> ' + to)
      }
      return finish('data-fault', [])
    }
    status = 'answered'
    providers = [named]
  } else if (candidates.length === 0) {
    status = 'answered'
    providers = []
  } else if (candidates.length === 1) {
    status = 'answered'
    providers = candidates
  } else {
    status = 'ambiguous'
    providers = candidates
  }

  // Drift is checked last (D-F order: registry -> manifests -> edge filter -> drift) and only when
  // every manifest read cleanly -- computeGenerated re-reads every manifest and throws on the first
  // bad one, so attempting it while problems[] is non-empty would reintroduce the exact hazard D-F
  // rejects reusing computeGenerated unguarded for.
  if (problems.length === 0) {
    let expected
    try {
      expected = computeGenerated(H, reg)
    } catch (e) {
      addProblem(null, harnessDir(H), e.message)
      return finish('data-fault', [])
    }
    const targets = generatedIndexTargets(H, expected)
    // `img2 install` creates generated/ but never populates it -- only `add`/`remove`/`sync` do. A
    // query must answer immediately after install without first requiring a mutating `sync`, so
    // "neither file exists yet" is the expected pre-sync state, not drift.
    const neverSynced = targets.every((t) => !fs.existsSync(t.file))
    const drift = neverSynced
      ? []
      : targets.filter((t) => {
          try {
            return fs.readFileSync(t.file, 'utf8') !== t.want
          } catch {
            return true
          }
        })
    if (drift.length) {
      for (const t of drift) addProblem(null, t.file, 'generated artifact drift; run `img2 sync`')
      return finish('data-fault', [])
    }
  }

  return finish(status, providers)
}

// Read-only discovery deliberately bypasses home, registry and install locks.
async function cmdPlugins(opts, args) {
  // Await writes because the dispatcher exits explicitly, including when stdout is a pipe.
  const write = text => new Promise((resolve, reject) => {
    process.stdout.write(text, err => err ? reject(err) : resolve())
  })
  try {
    if (args.length) throw new CliError(EXIT.REFUSED, 'plugins takes no positional arguments')
    for (const [key, value] of Object.entries(opts)) {
      if (['help', 'showVersion', 'json'].includes(key) || value === null || value === false) continue
      const flag = '--' + key.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase())
      throw new CliError(EXIT.REFUSED, 'plugins does not support ' + flag)
    }
    const result = await getCatalog()
    if (opts.json) {
      await write(JSON.stringify(result) + '\n')
    } else {
      ui.heading('Available plugins')
      ui.table(['Field', 'Value'], [
        ['Total', result.counts.total],
        ['Public sources', result.counts.public],
        ['Private sources', result.counts.private],
        ['npm CLIs', result.counts.npmClis],
        ['Updated', result.updatedAt],
        ['Catalog URL', CATALOG_URL],
      ])
      ui.info('Official, publicly announced catalog. Use img2 list for plugins registered on this machine.')
      if (result.counts.private) ui.info('Private sources require authorized Git access to the repository.')
      ui.info('Set up the harness with img2 install, then add a plugin by its ID.')
      ui.table(['Plugin', 'Access', 'npm CLI', 'Add command'], result.plugins.map(plugin => [
        plugin.id, plugin.access, plugin.npmCli || '-', 'img2 add ' + plugin.id,
      ]), { statusColumn: 1 })
      ui.heading('Plugin sources')
      ui.table(['Plugin', 'GitHub source', 'Description'], result.plugins.map(plugin => [
        plugin.id, plugin.source, plugin.description,
      ]))
      await write('')
    }
    return EXIT.OK
  } catch (error) {
    if (!opts.json) throw error
    await write(JSON.stringify({
      version: 1, status: 'error', source: CATALOG_URL,
      counts: null, plugins: [], error: error.message,
    }) + '\n')
    return error instanceof CliError ? error.code : EXIT.FAIL
  }
}

// ---------------------------------------------------------------- entry

const HELP_COMMANDS = [
  ['img2 install [--no-core]', 'Set up the harness, the pinned core and supported agent hosts'],
  ['img2 setup [--yes | --plugins a,b | --minimal] [--strict-hash]', 'Install the pinned core, four default domain plugins and full runtime; Jev is opt-in'],
  ['img2 core-path [--json]', 'Print where the pinned core router (forge/route.py) lives under $IMG2_HOME/core'],
  ['img2 route <route.py args>', 'Route with the host agent/model by default; forward core arguments unchanged, with managed Python and harness pins'],
  ['img2 core-run <script> [args]', 'Run another core script (e.g. preflight.py) the same way; pins are not added'],
  ['img2 plugins [--json]', 'Discover officially announced plugins'],
  ['img2 add <plugin-id>', 'Install by catalog ID: character, cs2, interior, jev, pixi2d'],
  ['img2 add <org/repo | url>', 'Install directly from a Git repository'],
  ['img2 add npm:<name>[@<version>]', 'Install a plugin package from npm'],
  ['img2 add --link <localpath>', 'Register a local checkout without cloning'],
  ['img2 list', 'List locally registered plugins'],
  ['img2 update [<id> | harness] [--check]', 'Update the harness checkout and managed plugins, or check for newer versions'],
  ['img2 ensure <plugin-id>', 'Add a public catalog plugin if missing (needs install --auto-install; takes no options)'],
  ['img2 remove <id>', 'Remove registration and owned host links; keep a backup'],
  ['img2 doctor [--json]', 'Audit installation health without executing plugin code'],
  ['img2 provision [--plan] [--yes] [--profile full|minimal] [--plugins a,b] [--skip <id>] [--offline]', 'Install and verify every runtime dependency (bpy, Chromium, three, vision, CS2, MCP) under $IMG2_HOME/runtime'],
  ['img2 provision --remove', 'Remove the provisioned runtime, cache and selectors (only what provisioning created)'],
  ['img2 doctor --runtime [--json]', 'Prove each provisioned runtime piece works with bounded probes (executes installed tools)'],
  ['img2 sync [--check]', 'Regenerate indexes or check for drift'],
  ['img2 capabilities [--from-kind <kind>] [--to-kind <kind>] [--plugin <id>]', 'Query providers; output is always JSON'],
  ['img2 --version [--json]', 'Show harness and contract versions'],
  ['img2 --help', 'Show this help'],
]

function printHelp() {
  ui.heading('Commands')
  ui.table(['Command', 'Purpose'], HELP_COMMANDS)
  ui.heading('Options')
  ui.table(['Option', 'Purpose'], [
    ['--from <path>', 'install: clone the harness from a local checkout'],
    ['--home <dir>', 'Use this absolute IMG2_HOME path'],
    ['--yes, -y', 'Never prompt'],
    ['--migrate-legacy', 'install: back up a legacy ~/.img2threejs/repo checkout'],
    ['--auto-install', 'install: record your opt-in for `img2 ensure` (public official plugins only)'],
    ['--ref <ref>', 'add: select a tag or branch; default newest semver tag'],
    ['--link <path>', 'add: symlink a local plugin checkout'],
    ['--force', 'add: back up and replace an existing registration'],
    ['--allow-any-source', 'Accept Git sources outside ' + DEFAULT_ORG + ' or npm packages outside @' + DEFAULT_ORG],
    ['--check', 'sync: check drift; update: report pending versions without replacing plugins'],
    ['--from-kind <kind>', 'capabilities: source kind'],
    ['--to-kind <kind>', 'capabilities: destination kind'],
    ['--plugin <id>', 'add: require this identity; capabilities: select this provider'],
    ['--json', 'version/doctor/plugins/provision --plan: machine-readable output; capabilities: implied'],
    ['--plan', 'provision: print the plan and sizes, write nothing'],
    ['--profile <full|minimal>, --minimal', 'provision: runtime profile; setup --minimal: four default domain plugins without Jev, full runtime'],
    ['--plugins <a,b,c>', 'setup/provision: select plugins; setup precedence: --plugins > --minimal > --yes'],
    ['--decider <model|jev>', 'route: core decision mode (default model); Jev requires explicit opt-in and consent'],
    ['--model-id <id>, --model-answers <file>', 'route: identify the host model and resume its hash-bound typed answers in core'],
    ['--token-budget <tokens>', 'route: forward the host-model routing budget to core; not a paid-call grant (Jev requires separate consent)'],
    ['--skip <dependency-id>', 'setup/provision: disable a dependency and everything needing it (repeatable)'],
    ['--offline', 'setup/provision: verified runtime cache only; setup also requires pinned local Git installs'],
    ['--allow-weak-hash', 'provision: explicitly accept weaker lock hashes; records a local SHA-256 (setup accepts them by default)'],
    ['--strict-hash', 'setup: refuse artifacts whose lock pins no SHA-256 instead of accepting them'],
    ['--no-core', 'install: skip checking out the pinned core'],
    ['--remove', 'provision: remove the provisioned runtime'],
    ['--runtime', 'doctor: probe the provisioned runtime instead of the installation'],
    ['--version, -v', 'Show version and exit'],
    ['--help, -h', 'Show help and exit'],
  ])
  ui.heading('Environment')
  ui.table(['Variable', 'Purpose'], [
    ['IMG2_HOME', 'Harness home; default ~/.img2'],
    ['IMG2THREEJS_HOME', 'Deprecated alias; emits a warning'],
    ['IMG2_AUTO_INSTALL', 'Set to 0 to disable `img2 ensure`'],
  ])
  ui.heading('Exit codes')
  ui.table(['Code', 'Meaning'], [
    [EXIT.OK, 'Success'], [EXIT.FAIL, 'Failure'],
    [EXIT.REFUSED, 'Refused'], [EXIT.NEEDS_INPUT, 'Interactive input required'],
  ])
}

const CORE_RUN_COMMANDS = ['route', 'core-run']

export function parseArgs(argv) {
  const opts = {
    home: null,
    from: null,
    ref: null,
    link: null,
    yes: false,
    force: false,
    migrateLegacy: false,
    autoInstall: false,
    allowAnySource: false,
    check: false,
    fromKind: null,
    toKind: null,
    plugin: null,
    json: false,
    plan: false,
    profile: null,
    minimal: false,
    plugins: null,
    skip: null,
    offline: false,
    allowWeakHash: false,
    strictHash: false,
    noCore: false,
    remove: false,
    runtime: false,
    help: false,
    showVersion: false,
  }
  const args = []
  let command = null
  const take = (name, v) => {
    if (v === undefined) throw new CliError(EXIT.REFUSED, name + ' needs a value')
    return v
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--help' || a === '-h') opts.help = true
    else if (a === '--version' || a === '-v') opts.showVersion = true
    else if (a === '--yes' || a === '-y') opts.yes = true
    else if (a === '--force') opts.force = true
    else if (a === '--migrate-legacy') opts.migrateLegacy = true
    else if (a === '--auto-install') opts.autoInstall = true
    else if (a === '--allow-any-source') opts.allowAnySource = true
    else if (a === '--check') opts.check = true
    else if (a === '--json') opts.json = true
    else if (a === '--plan') opts.plan = true
    else if (a === '--minimal') opts.minimal = true
    else if (a === '--offline') opts.offline = true
    else if (a === '--allow-weak-hash') opts.allowWeakHash = true
    else if (a === '--strict-hash') opts.strictHash = true
    else if (a === '--no-core') opts.noCore = true
    else if (a === '--remove') opts.remove = true
    else if (a === '--runtime') opts.runtime = true
    else if (a === '--profile') opts.profile = take(a, argv[++i])
    else if (a === '--plugins') opts.plugins = take(a, argv[++i])
    else if (a === '--skip') (opts.skip ??= []).push(take(a, argv[++i]))
    else if (a === '--home') opts.home = take(a, argv[++i])
    else if (a === '--from') opts.from = take(a, argv[++i])
    else if (a === '--ref') opts.ref = take(a, argv[++i])
    else if (a === '--link') opts.link = take(a, argv[++i])
    else if (a === '--from-kind') opts.fromKind = take(a, argv[++i])
    else if (a === '--to-kind') opts.toKind = take(a, argv[++i])
    else if (a === '--plugin') opts.plugin = take(a, argv[++i])
    else if (a.startsWith('-')) throw new CliError(EXIT.REFUSED, 'unknown option: ' + a, 'run --help for the flag list')
    else if (!command) {
      command = a
      if (CORE_RUN_COMMANDS.includes(a)) { args.push(...argv.slice(i + 1)); break }
    } else args.push(a)
  }
  return { command, opts, args }
}

// The version probe's `commands` list (§13, D-B) is derived from this table, not hand-written,
// so it cannot list a command the dispatcher does not actually have.
const COMMANDS = {
  install: (opts) => cmdInstall(opts),
  setup: (opts, args) => cmdSetup(opts, args),
  'core-path': (opts) => cmdCorePath(opts),
  route: (opts, args) => cmdCoreRun('route', opts, args),
  'core-run': (opts, args) => cmdCoreRun('core-run', opts, args),
  add: (opts, args) => cmdAdd(opts, args[0]),
  remove: (opts, args) => cmdRemove(opts, args[0]),
  list: (opts) => cmdList(opts),
  plugins: (opts, args) => cmdPlugins(opts, args),
  update: (opts, args) => cmdUpdate(opts, args),
  ensure: (opts, args) => cmdEnsure(args[0]),
  doctor: (opts) => cmdDoctor(opts),
  provision: (opts) => cmdProvision(opts),
  sync: (opts) => cmdSync(opts),
  capabilities: (opts) => cmdCapabilities(opts),
}

async function main() {
  if (Number(process.versions.node.split('.')[0]) < MIN_NODE) {
    console.error('img2: needs Node ' + MIN_NODE + ' or newer, found ' + process.versions.node)
    return EXIT.FAIL
  }
  const argv = process.argv.slice(2)
  const { command, opts, args } = parseArgs(argv)
  if (command === 'ensure' && (argv.length !== 2 || argv[0] !== 'ensure' || !NAME_RE.test(argv[1]))) {
    throw new CliError(EXIT.REFUSED, 'ensure takes exactly one official plugin ID and no options', 'usage: img2 ensure <plugin-id>')
  }
  if (opts.showVersion) {
    if (opts.json) {
      console.log(JSON.stringify({
        harness: harnessVersion(),
        maxPluginSchema: MAX_PLUGIN_SCHEMA,
        interfaces: { route: 1, setup: 1 },
        coreApi: CORE_API,
        contract: CONTRACT_REVISION,
        commands: Object.keys(COMMANDS),
      }))
      return EXIT.OK
    }
    ui.heading('Version')
    ui.table(['Field', 'Value'], [
      ['Harness', harnessVersion()],
      ['Plugin schema', MAX_PLUGIN_SCHEMA],
      ['Core API', CORE_API],
      ['Contract', CONTRACT_REVISION],
    ])
    return EXIT.OK
  }
  if (opts.help || !command) {
    printHelp()
    return opts.help ? EXIT.OK : EXIT.REFUSED
  }
  const handler = COMMANDS[command]
  if (!handler) {
    throw new CliError(EXIT.REFUSED, 'unknown command: ' + command, 'expected ' + Object.keys(COMMANDS).join(', '))
  }
  if (!opts.json && command !== 'capabilities' && command !== 'core-path' && !CORE_RUN_COMMANDS.includes(command)) ui.banner()
  return handler(opts, args)
}

const invokedDirectly = (() => {
  if (!process.argv[1]) return false
  try {
    return fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  process.on('SIGINT', () => {
    releaseLock()
    process.exit(EXIT.FAIL)
  })
  // Tables may exceed a pipe buffer; drain both streams before the explicit exit.
  const finish = async code => {
    await Promise.all([process.stdout, process.stderr].map(stream => new Promise((resolve, reject) => {
      stream.write('', error => error ? reject(error) : resolve())
    })))
    process.exit(code)
  }
  main()
    .then(finish)
    .catch(async (err) => {
      releaseLock()
      ui.error('img2', err.message, err.detail)
      await finish(err instanceof CliError ? err.code : EXIT.FAIL)
    })
}
