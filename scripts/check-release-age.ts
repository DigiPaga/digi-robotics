// Fails when bun.lock gains a package version younger than MIN_AGE_DAYS.
//
// bunfig.toml's minimumReleaseAge only applies while Bun resolves versions. A
// lockfile written elsewhere (a bot, an old Bun, a hand edit) skips it, so CI
// checks every name@version that is new in this PR's bun.lock against the npm
// registry's publish time.
//
//   bun scripts/check-release-age.ts <base-lockfile> <head-lockfile>
//
// It also fails when an entry points outside the npm registry, or when a
// name@version already in the base lockfile changes its tarball or integrity.
// Exits 1 on a too-young version, on a version the registry does not know, or
// when the registry cannot be reached (fail closed).

const MIN_AGE_DAYS = 7
const REGISTRY = 'https://registry.npmjs.org'

type LockPackages = Record<string, unknown[]>

/** Walks the JSON text and throws on a key repeated within one object.
 * Keys are compared after JSON unescaping. */
function assertNoDuplicateKeys(text: string, path: string): void {
  type Frame = { kind: 'object'; keys: Set<string>; expectKey: boolean } | { kind: 'array' }
  const stack: Frame[] = []
  let i = 0
  while (i < text.length) {
    const c = text[i]
    const top = stack[stack.length - 1]
    if (c === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      if (top?.kind === 'object' && top.expectKey) {
        const key = JSON.parse(text.slice(i, j + 1)) as string
        if (top.keys.has(key)) throw new Error(`${path}: duplicate key ${JSON.stringify(key)}`)
        top.keys.add(key)
        top.expectKey = false
      }
      i = j + 1
      continue
    }
    if (c === '{') stack.push({ kind: 'object', keys: new Set(), expectKey: true })
    else if (c === '[') stack.push({ kind: 'array' })
    else if (c === '}' || c === ']') stack.pop()
    else if (c === ',' && top?.kind === 'object') top.expectKey = true
    i++
  }
}

/** Drops trailing commas before } or ], outside strings only. */
function stripTrailingCommas(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const c = text[i]
    if (c === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      out += text.slice(i, j + 1)
      i = j + 1
      continue
    }
    if (c === ',') {
      let j = i + 1
      while (j < text.length && /\s/.test(text[j] as string)) j++
      if (text[j] === '}' || text[j] === ']') {
        i++
        continue
      }
    }
    out += c
    i++
  }
  return out
}

async function readLock(path: string): Promise<LockPackages> {
  const file = Bun.file(path)
  if (!(await file.exists())) return {}
  // bun.lock is JSON with trailing commas.
  const raw = await file.text()
  // JSON.parse keeps the last duplicate key, Bun the first: refuse any
  // duplicate key, at any depth, so both read the same lockfile.
  assertNoDuplicateKeys(raw, path)
  const text = stripTrailingCommas(raw)
  return (JSON.parse(text).packages ?? {}) as LockPackages
}

const SEMVER = /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/
const problems: string[] = []

/** Splits "name@spec" at the package-name separator (scoped names keep their
 * leading @), the way Bun does. */
function splitId(id: string): [string, string] | null {
  const at = id.indexOf('@', id.startsWith('@') ? 1 : 0)
  return at <= 0 ? null : [id.slice(0, at), id.slice(at + 1)]
}

/** The only tarball URL accepted for name@version. */
function registryTarball(name: string, version: string): string {
  const base = name.startsWith('@') ? name.split('/')[1] : name
  return `${REGISTRY}/${name}/-/${base}-${version}.tgz`
}

/** name@version -> every "url|integrity" seen for it. Anything that is not a
 * plain npm-registry release (workspace aside) is reported. */
function registryVersions(packages: LockPackages, label: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  for (const [key, entry] of Object.entries(packages)) {
    const id = entry[0]
    if (typeof id !== 'string') continue
    const parts = splitId(id)
    if (!parts) continue
    const [name, spec] = parts
    if (spec.startsWith('workspace:') && !spec.includes('://')) continue
    if (!SEMVER.test(spec) || /\.(tgz|tar|tar\.gz)$/i.test(spec)) {
      if (label === 'head') problems.push(`${key}: ${id} is not a registry version`)
      continue
    }
    const version = spec.replace(/^v/, '')
    const url = typeof entry[1] === 'string' ? entry[1] : ''
    if (url !== '' && url !== registryTarball(name, version)) {
      if (label === 'head') problems.push(`${id}: tarball ${url} is not ${registryTarball(name, version)}`)
      continue
    }
    const integrity = typeof entry[3] === 'string' ? entry[3] : ''
    const id2 = `${name}@${version}`
    if (!out.has(id2)) out.set(id2, new Set())
    out.get(id2)?.add(`${url}|${integrity}`)
  }
  return out
}

type Release = { publishedAt: Date; integrity: string }

type Packument = {
  time?: Record<string, string>
  versions?: Record<string, { dist?: { integrity?: string } }>
}

async function fetchPackument(name: string): Promise<Packument> {
  const url = `${REGISTRY}/${name.replace('/', '%2F')}`
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { accept: 'application/json' } })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return (await res.json()) as Packument
    } catch (err) {
      if (attempt >= 3) throw err
      await Bun.sleep(2000 * attempt)
    }
  }
}

function releaseOf(doc: Packument, name: string, version: string): Release {
  const t = doc.time?.[version]
  const date = t ? new Date(t) : null
  if (!date || Number.isNaN(date.getTime())) throw new Error(`no valid publish time for ${name}@${version}`)
  const integrity = doc.versions?.[version]?.dist?.integrity
  if (!integrity) throw new Error(`no published integrity for ${name}@${version}`)
  return { publishedAt: date, integrity }
}

const [basePath, headPath] = Bun.argv.slice(2)
if (!basePath || !headPath) {
  console.error('usage: bun scripts/check-release-age.ts <base-lockfile> <head-lockfile>')
  process.exit(2)
}

const before = registryVersions(await readLock(basePath), 'base')
const after = registryVersions(await readLock(headPath), 'head')
const added: string[] = []
for (const [id, prints] of after) {
  const old = before.get(id)
  if (old === undefined) {
    added.push(id)
    continue
  }
  for (const fp of prints) {
    if (!old.has(fp)) problems.push(`${id}: tarball or integrity changed for an existing version`)
  }
}
added.sort()
console.log(`${added.length} new package version(s) in bun.lock`)

const now = Date.now()
const failures: string[] = [...problems]

// Bounded concurrency: a bootstrap run (base has no bun.lock) or a lockfile
// maintenance PR checks well over a thousand versions; one at a time is too slow.
const CONCURRENCY = 8
// Several versions of one package share one packument fetch.
const packuments = new Map<string, Promise<Awaited<ReturnType<typeof fetchPackument>>>>()

async function checkOne(id: string): Promise<void> {
  const [name, version] = splitId(id) as [string, string]
  try {
    let p = packuments.get(name)
    if (!p) {
      p = fetchPackument(name)
      packuments.set(name, p)
    }
    const doc = await p
    const rel = releaseOf(doc, name, version)
    const days = (now - rel.publishedAt.getTime()) / 86_400_000
    if (days < MIN_AGE_DAYS) failures.push(`${id} is ${days.toFixed(1)} days old`)
    // The bytes Bun installs are pinned by the lockfile integrity: it must be
    // the one npm published for this version, whatever registry serves it.
    for (const fp of after.get(id) ?? []) {
      const integrity = fp.slice(fp.indexOf('|') + 1)
      if (integrity !== rel.integrity) failures.push(`${id}: lockfile integrity differs from npm's`)
    }
  } catch (err) {
    failures.push(`${id}: ${(err as Error).message}`)
  }
}

let next = 0
await Promise.all(
  Array.from({ length: Math.min(CONCURRENCY, added.length) }, async () => {
    while (next < added.length) await checkOne(added[next++] as string)
  }),
)
failures.sort()

if (failures.length) {
  console.error(`::error::Versions younger than ${MIN_AGE_DAYS} days or unverifiable:`)
  for (const f of failures) console.error(`  ${f}`)
  process.exit(1)
}
console.log(`all new versions are at least ${MIN_AGE_DAYS} days old`)

export {}
