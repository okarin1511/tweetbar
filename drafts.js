// Drafts tweets from what you actually shipped: new git commits in the repos you
// allowlisted plus your commits on GitHub, turned into tweets in your voice by `claude -p` (runs on your
// Claude Code login, no API key). Drafts are only ever suggestions; nothing here
// posts anything.
const { execFile, spawn } = require('child_process')
const crypto = require('crypto')
const path = require('path')
const fs = require('fs')

const MODEL = 'sonnet'
// GitHub orgs whose repos never feed drafts, public or private: your employer's.
// Override with `githubExcludeOrgs` in settings.json.
const EXCLUDE_ORGS = ['chatdaddy']
const CLAUDE_TIMEOUT_MS = 180000

const run = (cmd, args) => new Promise((resolve, reject) =>
  execFile(cmd, args, { maxBuffer: 4e6 }, (err, out) => (err ? reject(err) : resolve(out.trim()))))

// GUI-launched apps don't get your shell PATH, so ask a login shell once per tool.
const bins = {}
async function findBin(name) {
  if (!bins[name]) bins[name] = await run('/bin/zsh', ['-lc', `command -v ${name}`]).catch(() => '')
  if (!bins[name]) throw new Error(`\`${name}\` CLI not found on your PATH`)
  return bins[name]
}

async function askClaude(prompt, cwd) {
  const bin = await findBin('claude')
  return new Promise((resolve, reject) => {
    const p = spawn(bin, ['-p', '--model', MODEL, '--no-session-persistence'], { cwd })
    let out = '', err = ''
    const timer = setTimeout(() => p.kill(), CLAUDE_TIMEOUT_MS)
    p.stdout.on('data', d => { out += d })
    p.stderr.on('data', d => { err += d })
    p.on('error', e => { clearTimeout(timer); reject(e) })
    p.on('close', code => {
      clearTimeout(timer)
      code === 0 ? resolve(out) : reject(new Error(err.trim().split('\n').pop() || `claude exited with ${code}`))
    })
    p.stdin.end(prompt)
  })
}

// For each repo: its HEAD and your commits since the last scan (last 24h on the
// first scan, or when forced).
async function readActivity(repos, seen) {
  const results = await Promise.all(repos.map(async repo => {
    try {
      const head = await run('git', ['-C', repo, 'rev-parse', 'HEAD'])
      if (seen[repo] === head) return null
      const email = await run('git', ['-C', repo, 'config', 'user.email']).catch(() => '')
      const args = ['-C', repo, 'log', '--no-merges', '-n', '30', '--pretty=format:- %s%n%b', '--shortstat']
      if (email) args.push(`--author=${email}`)
      args.push(seen[repo] ? `${seen[repo]}..HEAD` : '--since=24 hours ago')
      const log = await run('git', args).catch(() => '')
      return { repo, name: path.basename(repo), head, log: log.slice(0, 5000) }
    } catch {
      return null // not a git repo, or no commits yet
    }
  }))
  return results.filter(Boolean)
}

// Your GitHub activity since `since`: commits in repos you own (public and
// private), plus commits and pull requests in other people's *public* repos, so
// open source work counts. Never read: orgs in `excludeOrgs` (your employer's,
// even its public repos) and anyone else's private repos (client work).
// GitHub search only indexes default branches, which is where merged open
// source work lands. Three fixed requests, 50 results each.
let ghLogin = null
async function readGithub({ since, skip, excludeOrgs }) {
  const gh = await findBin('gh')
  if (!ghLogin) ghLogin = await run(gh, ['api', 'user', '--jq', '.login'])
  const me = ghLogin, notOrgs = excludeOrgs.map(o => `-org:${o}`).join(' ')
  const search = (kind, q, sort) => run(gh, ['api', '-X', 'GET', `search/${kind}`, '-f', `q=${q}`, '-f', `sort=${sort}`, '-f', 'per_page=50'])
    .then(out => JSON.parse(out).items || [])
  const [own, others, prs] = await Promise.all([
    search('commits', `author:${me} user:${me} merge:false committer-date:>${since}`, 'committer-date'),
    search('commits', `author:${me} -user:${me} ${notOrgs} is:public merge:false committer-date:>${since}`, 'committer-date'),
    search('issues', `type:pr author:${me} -user:${me} ${notOrgs} is:public updated:>${since}`, 'updated'),
  ])
  const excluded = new Set(excludeOrgs.map(o => o.toLowerCase()))
  const safe = (owner, isPrivate) => owner === me || (!isPrivate && !excluded.has(owner.toLowerCase()))

  const byRepo = new Map()
  const add = (repo, oss, line) => {
    const r = byRepo.get(repo) || { name: repo, oss, lines: [] }
    r.lines.push(line); byRepo.set(repo, r)
  }

  // Pull requests you opened or got merged in the window (not ones that only got comments).
  const prRepos = new Set()
  for (const pr of prs) {
    const repo = pr.repository_url.split('/repos/')[1], owner = repo.split('/')[0]
    if (!safe(owner, false)) continue
    const merged = pr.pull_request?.merged_at, opened = pr.created_at
    const what = merged && isoSeconds(new Date(merged)) > since ? 'PR merged' : isoSeconds(new Date(opened)) > since ? 'opened PR' : null
    if (!what) continue
    prRepos.add(repo)
    add(repo, true, `- ${what}: ${pr.title.trim()}${pr.body ? `\n  ${pr.body.trim().replace(/\s+/g, ' ').slice(0, 300)}` : ''}`)
  }

  // Forks and mirrors repeat the same commit; keep it once, preferring the repo
  // you also have PRs in (the real upstream).
  const commits = [...own, ...others].filter(it => safe(it.repository.owner.login, it.repository.private))
    .sort((a, b) => prRepos.has(b.repository.full_name) - prRepos.has(a.repository.full_name))
  const seenSha = new Set()
  for (const it of commits) {
    if (seenSha.has(it.sha)) continue
    seenSha.add(it.sha)
    const mine = it.repository.owner.login === me
    const repo = mine ? it.repository.name : it.repository.full_name
    if (mine && skip.includes(repo)) continue
    add(repo, !mine, `- ${it.commit.message.trim()}`)
  }

  const times = [...commits.map(it => it.commit.committer.date), ...prs.map(pr => pr.updated_at)].map(t => isoSeconds(new Date(t)))
  const latest = times.reduce((a, b) => (b > a ? b : a), since)
  return { latest, activity: [...byRepo.values()].map(r => ({ name: r.name, oss: r.oss, log: r.lines.join('\n').slice(0, 5000) })) }
}

const isoSeconds = d => d.toISOString().replace(/\.\d+Z$/, 'Z')

function buildPrompt({ handle, pastTweets, activity }) {
  const voice = pastTweets.length
    ? pastTweets.map(t => `<tweet>${t}</tweet>`).join('\n')
    : '(no past tweets yet: write casual, lowercase-leaning, first person)'
  const work = activity.map(a => `## ${a.name}${a.oss ? ' (open source: someone else\'s public project they contributed to)' : ''}\n${a.log}`).join('\n\n')
  return `You draft build-in-public tweets for ${handle ? '@' + handle : 'a developer'}.

Here is what they shipped recently (their own commits and pull requests, per project):

${work}

Here are some of their past tweets, for voice only:
${voice}

Write 1 or 2 tweet drafts about this work. Rules:
- Each under 260 characters. First person. Sound like the past tweets, not like marketing.
- Be concrete: name the actual thing built, the bug hit, or the lesson learned. A specific detail beats a summary.
- For open source contributions, name the project and say what the contribution does ("got a PR merged into X that ..."). Don't claim to own or maintain someone else's project.
- No hashtags. No "excited to announce". No emojis unless the past tweets use them. No thread numbering.
- Never mention employers, clients, customers, internal systems, credentials, or anything that reads as confidential.
- If the work is too trivial to be worth a tweet (typos, formatting, version bumps), write nothing.

Output each draft wrapped in <draft></draft> tags and nothing else.`
}

const parseDrafts = out => [...out.matchAll(/<draft>([\s\S]*?)<\/draft>/g)]
  .map(m => m[1].trim())
  .filter(t => t && [...t].length <= 280)

function createDrafter({ dir, settings, getContext, onChange }) {
  const file = path.join(dir, 'drafts.json')
  const list = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return [] } }
  const save = drafts => { try { fs.writeFileSync(file, JSON.stringify(drafts)) } catch {} onChange(drafts) }
  const make = (text, source) => ({ id: crypto.randomUUID(), text, source, at: new Date().toISOString() })
  let busy = null
  let github = { login: null, error: null }

  // Returns how many drafts were added. `force` re-reads the last 24h even if
  // those commits were already drafted from, replacing those repos' old drafts
  // with fresh options instead of piling up near-duplicates.
  function scan({ force = false } = {}) {
    if (busy) return busy
    busy = (async () => {
      const { draftRepos = [], seen = {}, githubOn = true, githubSince, githubExcludeOrgs = EXCLUDE_ORGS } = settings.read()
      const all = await readActivity(draftRepos, force ? {} : seen)
      // GitHub is optional (teammates may not have `gh`), so a failure there is
      // recorded for the sources panel instead of failing the whole scan.
      const since = force || !githubSince ? isoSeconds(new Date(Date.now() - 24 * 3600e3)) : githubSince
      const gh = githubOn
        ? await readGithub({ since, skip: draftRepos.map(r => path.basename(r)), excludeOrgs: githubExcludeOrgs })
          .then(r => { github = { login: ghLogin, error: null }; return r }, err => { github = { login: ghLogin, error: err.message }; return null })
        : null
      const markSeen = () => settings.write({
        seen: { ...seen, ...Object.fromEntries(all.map(a => [a.repo, a.head])) },
        ...(gh && { githubSince: gh.latest > (githubSince || '') ? gh.latest : githubSince }),
      })
      const activity = [...all.filter(a => a.log), ...(gh ? gh.activity : [])]
      if (!activity.length) { markSeen(); return 0 }
      const out = await askClaude(buildPrompt({ ...getContext(), activity }), dir)
      const added = parseDrafts(out).map(t => make(t, activity.map(a => a.name).join(', ')))
      markSeen()
      const keep = force ? list().filter(d => !activity.some(a => d.source.split(', ').includes(a.name))) : list()
      if (added.length) save([...keep, ...added])
      return added.length
    })().finally(() => { busy = null })
    return busy
  }

  return {
    list,
    scan,
    add: (text, source = 'agent') => save([...list(), make(String(text).trim(), source)]),
    remove: id => save(list().filter(d => d.id !== id)),
    get: id => list().find(d => d.id === id),
    githubStatus: () => ({ on: settings.read().githubOn !== false, excludeOrgs: settings.read().githubExcludeOrgs || EXCLUDE_ORGS, ...github }),
  }
}

module.exports = { createDrafter }
