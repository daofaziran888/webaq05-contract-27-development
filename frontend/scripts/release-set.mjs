import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { SourceMap } from 'node:module'

const entryNames = ['index.html', 'desk.html']

async function listFiles(directory, prefix = '') {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const path = prefix + entry.name
    if (entry.isDirectory()) {
      files.push(...await listFiles(join(directory, entry.name), `${path}/`))
    } else if (entry.isFile()) {
      files.push(path)
    } else {
      throw new Error(`发布目录仅接受常规文件：${path}`)
    }
  }
  return files.sort()
}

function releaseId(version) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(version)) throw new Error('发布编号无效')
  return version
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function writeArtifact(directory, path, bytes) {
  const output = join(directory, path)
  await mkdir(dirname(output), { recursive: true })
  await writeFile(output, bytes, { flag: 'wx' })
}

async function readManifest(directory) {
  return JSON.parse(await readFile(join(directory, 'release.json'), 'utf8'))
}

function isWithin(parent, child) {
  const path = relative(parent, child)
  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..')
}

function checkPublicFile(path, bytes) {
  if (/\.map$/i.test(path)) throw new Error(`公开发布物含有调试映射：${path}`)
  if (!/\.(?:html|m?js|css)$/i.test(path)) return
  if (/(?:\/\/|\/\*)[#@]\s*sourceMappingURL\s*=/.test(bytes.toString('utf8'))) {
    throw new Error(`公开发布物引用了调试映射：${path}`)
  }
}

async function pack(version, build, output) {
  releaseId(version)
  if (isWithin(build, output) || isWithin(output, build)) throw new Error('构建目录与交接目录必须分开')
  const files = await listFiles(build)
  for (const entry of entryNames) {
    if (!files.includes(entry)) throw new Error(`构建缺少入口：${entry}`)
  }
  await mkdir(dirname(output), { recursive: true })
  const stage = await mkdtemp(join(dirname(output), '.release-set-'))
  try {
    const publicRoot = join(stage, 'public')
    const privateRoot = join(stage, 'private')
    await mkdir(publicRoot)
    await mkdir(privateRoot, { mode: 0o700 })
    const artifacts = Object.create(null)
    const maps = Object.create(null)
    for (const file of files) {
      const bytes = await readFile(join(build, file))
      if (/\.map$/i.test(file)) {
        const generated = file.slice(0, -4)
        if (!files.includes(generated)) throw new Error(`调试映射缺少对应发布物：${file}`)
        const parsed = JSON.parse(bytes.toString('utf8'))
        if (parsed.version !== 3 || !Array.isArray(parsed.sources)) throw new Error(`调试映射格式无效：${file}`)
        maps[generated] = { path: file, sha256: sha256(bytes), sourceCount: parsed.sources.length }
        await writeArtifact(privateRoot, file, bytes)
      } else {
        checkPublicFile(file, bytes)
        artifacts[file] = { sha256: sha256(bytes), bytes: bytes.length }
        await writeArtifact(publicRoot, file, bytes)
      }
    }
    const manifest = { format: 1, version, entries: entryNames, artifacts, maps }
    await writeFile(join(stage, 'release.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
    await verify(stage)
    await rename(stage, output)
    return { version, publicFiles: Object.keys(artifacts).length, privateMaps: Object.keys(maps).length }
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

async function verify(directory) {
  const manifest = await readManifest(directory)
  if (manifest.format !== 1) throw new Error('该版本的交接档案无法读取')
  releaseId(manifest.version)
  const publicRoot = join(directory, 'public')
  const privateRoot = join(directory, 'private')
  const publicFiles = await listFiles(publicRoot)
  const privateFiles = await listFiles(privateRoot)
  if (publicFiles.length !== Object.keys(manifest.artifacts).length) throw new Error('公开文件数与交接记录不符')
  if (privateFiles.length !== Object.keys(manifest.maps).length) throw new Error('私有映射数与交接记录不符')
  for (const entry of entryNames) {
    if (!publicFiles.includes(entry)) throw new Error(`公开目录缺少入口：${entry}`)
  }
  for (const path of publicFiles) {
    const bytes = await readFile(join(publicRoot, path))
    checkPublicFile(path, bytes)
    const identity = Object.hasOwn(manifest.artifacts, path) ? manifest.artifacts[path] : null
    if (!identity || identity.bytes !== bytes.length || identity.sha256 !== sha256(bytes)) {
      throw new Error(`公开文件与交接记录不符：${path}`)
    }
  }
  for (const path of privateFiles) {
    const generated = path.slice(0, -4)
    const identity = Object.hasOwn(manifest.maps, generated) ? manifest.maps[generated] : null
    if (!path.endsWith('.map') || !identity || identity.path !== path || !publicFiles.includes(generated)) {
      throw new Error(`私有映射缺少匹配的公开文件：${path}`)
    }
    if (identity.sha256 !== sha256(await readFile(join(privateRoot, path)))) {
      throw new Error(`私有映射与交接记录不符：${path}`)
    }
  }
  return { version: manifest.version, publicFiles: publicFiles.length, privateMaps: privateFiles.length }
}

async function readMap(directory, artifact) {
  const verified = await verify(directory)
  const { maps } = await readManifest(directory)
  if (!Object.hasOwn(maps, artifact)) throw new Error(`该发布没有此公开文件的调试映射：${artifact}`)
  const bytes = await readFile(join(directory, 'private', maps[artifact].path), 'utf8')
  return { version: verified.version, artifact, map: JSON.parse(bytes) }
}

async function sources(directory, artifact) {
  const data = await readMap(directory, artifact)
  return { version: data.version, artifact, sources: data.map.sources }
}

function parsePosition(lineText, columnText) {
  const line = Number(lineText)
  const column = Number(columnText)
  if (!/^[1-9]\d*$/.test(lineText) || !/^[1-9]\d*$/.test(columnText) ||
      !Number.isSafeInteger(line) || !Number.isSafeInteger(column)) throw new Error('行列从 1 开始计数')
  return { line, column }
}

async function trace(directory, artifact, lineText, columnText) {
  const { line, column } = parsePosition(lineText, columnText)
  const data = await readMap(directory, artifact)
  const script = await readFile(join(directory, 'public', artifact), 'utf8')
  const generatedLine = script.split(/\r?\n/)[line - 1]
  if (!generatedLine || column > generatedLine.length) throw new Error('所报行列不在这份发布脚本内')
  const original = new SourceMap(data.map).findOrigin(line, column)
  if (!original.fileName || original.lineNumber < 1 || original.columnNumber < 1) throw new Error('该发布位置没有源码坐标')
  return { version: data.version, artifact, line, column, original }
}

async function compare(previous, candidate) {
  const [before, after] = await Promise.all([verify(previous), verify(candidate)])
  const [a, b] = await Promise.all([readManifest(previous), readManifest(candidate)])
  const fileChanges = []
  for (const path of [...new Set([...Object.keys(a.artifacts), ...Object.keys(b.artifacts)])].sort()) {
    const oldFile = a.artifacts[path]
    const newFile = b.artifacts[path]
    const oldMap = a.maps[path]
    const newMap = b.maps[path]
    const publicChange = !oldFile ? 'added' : !newFile ? 'removed' : oldFile.sha256 === newFile.sha256 ? 'same' : 'changed'
    const privateChange = !oldMap && !newMap ? 'none' : !oldMap ? 'added' : !newMap ? 'removed' : oldMap.sha256 === newMap.sha256 ? 'same' : 'changed'
    fileChanges.push({ path, publicChange, privateChange })
  }
  return { previous: before.version, candidate: after.version, fileChanges }
}

async function locate(catalog, artifact, digest) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('发布文件摘要无效')
  const entries = await readdir(catalog, { withFileTypes: true })
  const matches = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const directory = join(catalog, entry.name)
    let manifest
    try {
      manifest = await readManifest(directory)
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    if (!Object.hasOwn(manifest.artifacts, artifact) || manifest.artifacts[artifact].sha256 !== digest) continue
    await verify(directory)
    matches.push({ version: manifest.version, directory: entry.name, hasPrivateMap: Object.hasOwn(manifest.maps, artifact) })
  }
  matches.sort((a, b) => a.directory.localeCompare(b.directory))
  return { artifact, digest, matches }
}

async function loadRecord(root, category, id) {
  return JSON.parse(await readFile(join(root, category, `${releaseId(id)}.json`), 'utf8'))
}

async function optionalRecord(root, category, id) {
  try {
    return await loadRecord(root, category, id)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

// 两个值班窗口可能同时给同一张故障单补报、纠正或结案。凡是会改写同一卷宗的办理
// 都先争取锁目录：拿不到就短暂重试，仍拿不到才让值班员稍后重新提交，
// 免得两处各写一份、互相覆盖已落盘的证据。
async function withLock(root, category, id, task) {
  const lock = join(root, category, `.${releaseId(id)}.lock`)
  await mkdir(dirname(lock), { recursive: true })
  let acquired = false
  for (let attempt = 0; attempt < 20 && !acquired; attempt += 1) {
    try {
      await mkdir(lock)
      acquired = true
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      if (attempt === 19) throw new Error('这张故障单正在另一处办理，请稍后重新提交')
      await new Promise(resolveWait => setTimeout(resolveWait, 25))
    }
  }
  try {
    return await task()
  } finally {
    await rm(lock, { recursive: true, force: true })
  }
}

async function writeRecord(root, category, id, value) {
  const directory = join(root, category)
  await mkdir(directory, { recursive: true })
  const output = join(directory, `${releaseId(id)}.json`)
  const stage = `${output}.${process.pid}.tmp`
  await writeFile(stage, JSON.stringify(value, null, 2) + '\n')
  await rename(stage, output)
  return value
}

// 补报与初查/转派记录只追加、不改写：同一份原故障的现场原报始终留在 incidents/ 下，
// 后来的位置证据各自成卷，复核时可以逐份回看。
function parseOptions(args) {
  const positional = []
  const options = Object.create(null)
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]
    if (value.startsWith('--')) {
      const separator = value.indexOf('=')
      if (separator > 0) {
        options[value.slice(2, separator)] = value.slice(separator + 1)
        continue
      }
      const key = value.slice(2)
      const next = args[index + 1]
      if (next === undefined || next.startsWith('--')) {
        options[key] = true
      } else {
        options[key] = next
        index += 1
      }
    } else {
      positional.push(value)
    }
  }
  return { positional, options }
}

function listOption(value) {
  if (typeof value !== 'string') return []
  return value.split(',').map(item => item.trim()).filter(Boolean)
}

function now() {
  return new Date().toISOString()
}

// 补报、纠正与班组记录都是给后来人复查的定位证据，行列必须真的落在这份发布脚本内。
async function ensureInScript(root, deploymentId, artifact, line, column) {
  const deployment = await loadRecord(root, 'deployments', deploymentId)
  const script = await readFile(join(deployment.release, 'public', artifact), 'utf8')
  const generatedLine = script.split(/\r?\n/)[line - 1]
  if (!generatedLine || column > generatedLine.length) throw new Error('所报行列不在这份发布脚本内')
}

// 班组记录：同一张故障单的另一份定位材料，只点给有阅览权的负责人。
async function recordTeamNote(root, id, incidentId, lineText, columnText, readers, label) {
  releaseId(id)
  releaseId(incidentId)
  const incident = await loadRecord(root, 'incidents', incidentId)
  const position = parsePosition(lineText, columnText)
  if (!readers.length) throw new Error('班组记录至少需要一名可阅人员')
  await ensureInScript(root, incident.deploymentId, incident.artifact, position.line, position.column)
  return putRecord(root, 'team-notes', id, {
    id, incidentId, label: label || '班组记录', ...position, readers,
    deploymentId: incident.deploymentId, artifact: incident.artifact, recordedAt: now(),
  })
}

// 补报：保留原故障号，位置可以与本单原报不同；原报不改。
async function recordSupplement(root, incidentId, values) {
  const incident = await loadRecord(root, 'incidents', incidentId)
  const deploymentId = values.deploymentId || incident.deploymentId
  const artifact = values.artifact || incident.artifact
  if (deploymentId !== incident.deploymentId || artifact !== incident.artifact) {
    throw new Error('补报须按原故障号的发布回执和公开脚本登记')
  }
  const deployment = await loadRecord(root, 'deployments', deploymentId)
  if (!Object.hasOwn(deployment.artifactDigests, artifact)) throw new Error('该发布回执没有此公开文件')
  const { line, column } = parsePosition(values.line, values.column)
  await ensureInScript(root, deploymentId, artifact, line, column)
  return withLock(root, 'supplements', incidentId, async () => {
    const existing = await optionalRecord(root, 'supplements', incidentId)
    const items = existing?.items ?? []
    const known = items.find(item => item.line === line && item.column === column && item.approvedForInitial === Boolean(values.approvedForInitial))
    if (known) return { ...known, existing: true }
    const supplement = {
      id: `SUP-${incidentId}-${items.length + 1}`,
      incidentId,
      deploymentId,
      artifact,
      line,
      column,
      note: values.note || '',
      approvedForInitial: Boolean(values.approvedForInitial),
      recordedBy: values.by || '',
      recordedAt: now(),
    }
    await writeRecord(root, 'supplements', incidentId, { incidentId, items: [...items, supplement] })
    return supplement
  })
}

// 一次纠正：同一张故障只认定一份补报作为纠正证据，日后可再核对但不能被后来的补报改写。
async function acceptCorrection(root, incidentId, position, options = {}) {
  const incident = await loadRecord(root, 'incidents', incidentId)
  const { line, column } = parsePosition(String(position.line), String(position.column))
  await ensureInScript(root, incident.deploymentId, incident.artifact, line, column)
  return withLock(root, 'corrections', incidentId, async () => {
    const resolved = await optionalRecord(root, 'resolved', incidentId)
    if (resolved) throw new Error('该故障已正式结案，迟到的补报只能留档，不能改写正式位置')
    const formal = await optionalRecord(root, 'formal-positions', incidentId)
    if (formal) throw new Error('该故障已有负责人正式核定的位置，补报不能覆盖正式位置')
    const previous = await optionalRecord(root, 'corrections', incidentId)
    if (previous) {
      if (previous.line === line && previous.column === column) return { ...previous, existing: true }
      throw new Error('该故障已经纠正过一次，不能再覆盖')
    }
    let supplement = null
    const supplements = await optionalRecord(root, 'supplements', incidentId)
    if (options.supplementId) {
      supplement = supplements?.items.find(item => item.id === options.supplementId)
      if (!supplement) throw new Error('没有找到这份补报')
      if (supplement.line !== line || supplement.column !== column) throw new Error('补报位置与要纠正的位置不符')
    } else {
      // 未指明补报时自动挂上同位置的最后一份，免得纠正丢掉“已获准用于初查”的凭据。
      supplement = [...(supplements?.items ?? [])].reverse().find(item => item.line === line && item.column === column) ?? null
    }
    const correction = {
      incidentId,
      deploymentId: incident.deploymentId,
      artifact: incident.artifact,
      line,
      column,
      supplementId: supplement?.id ?? null,
      approvedForInitial: Boolean(supplement?.approvedForInitial ?? options.approvedForInitial),
      correctedBy: options.by || '',
      correctedAt: now(),
    }
    await writeRecord(root, 'corrections', incidentId, correction)
    return correction
  })
}

async function issueInitialCredential(root, incidentId, by) {
  await loadRecord(root, 'incidents', incidentId)
  return withLock(root, 'initials', incidentId, async () => {
    const assignment = await optionalRecord(root, 'assignments', incidentId)
    if (assignment) throw new Error('本单已转派给负责人，报修人没有初查位置可领')
    const resolved = await optionalRecord(root, 'resolved', incidentId)
    if (resolved) throw new Error('该故障已正式结案，不能再出初查凭据')
    const correction = await optionalRecord(root, 'corrections', incidentId)
    if (!correction) throw new Error('还没有可用于初查的补报纠正')
    if (!correction.approvedForInitial) throw new Error('这份补报尚未获准用于初查')
    const previous = await optionalRecord(root, 'initials', incidentId)
    if (previous) return { ...previous, existing: true }
    const documentNo = `IC-${incidentId}`
    const credential = {
      documentNo,
      incidentId,
      deploymentId: correction.deploymentId,
      artifact: correction.artifact,
      line: correction.line,
      column: correction.column,
      supplementId: correction.supplementId,
      issuedBy: by || '',
      issuedAt: now(),
    }
    credential.digest = sha256(Buffer.from(JSON.stringify(credential)))
    await writeRecord(root, 'initials', incidentId, credential)
    return credential
  })
}

async function acknowledgeInitial(root, incidentId, by, credentialNo) {
  const credential = await loadRecord(root, 'initials', incidentId)
  if (!by) throw new Error('点收初查凭据需要填写报修人')
  if (credentialNo && credentialNo !== credential.documentNo) throw new Error('这份初查凭据不属于该故障单')
  const incident = await loadRecord(root, 'incidents', incidentId)
  const reporter = incident.reporter || by
  if (incident.reporter && by !== reporter) throw new Error('非本单报修人不能点收这份初查凭据')
  return withLock(root, 'receipts', incidentId, async () => {
    const previous = await optionalRecord(root, 'receipts', incidentId)
    if (previous) {
      if (previous.receivedBy !== by) throw new Error('这份初查凭据已由其他报修人点收')
      return { ...previous, existing: true }
    }
    const receipt = {
      incidentId,
      documentNo: credential.documentNo,
      credentialDigest: credential.digest,
      receivedBy: by,
      receivedAt: now(),
    }
    await writeRecord(root, 'receipts', incidentId, receipt)
    return receipt
  })
}

async function handOverInitial(root, incidentId, from, to, credentialNo) {
  if (!to) throw new Error('交班需要填写接班人员')
  const incident = await loadRecord(root, 'incidents', incidentId)
  const assignment = await optionalRecord(root, 'assignments', incidentId)
  if (assignment) throw new Error('本单已转派给负责人，不能按初查事项交班')
  const resolved = await optionalRecord(root, 'resolved', incidentId)
  if (resolved) throw new Error('该故障已正式结案，不能再交班')
  const credential = await optionalRecord(root, 'initials', incidentId)
  if (!credential) throw new Error('还没有实际初查凭据，无法交回本次现场核对')
  const receipt = await optionalRecord(root, 'receipts', incidentId)
  if (!receipt) throw new Error('报修人尚未点收初查凭据，仅留待核的单不能交班')
  if (credentialNo && credentialNo !== credential.documentNo) throw new Error('这份初查凭据不属于该故障单')
  const holder = from || receipt.receivedBy
  if (holder !== receipt.receivedBy) throw new Error('只有已点收初查凭据的报修人才能交班')
  return withLock(root, 'handovers', incidentId, async () => {
    const previous = await optionalRecord(root, 'handovers', incidentId)
    if (previous) {
      if (previous.to !== to) throw new Error('本次现场核对已经交班，不能重复交给其他人')
      return { ...previous, existing: true }
    }
    const handover = {
      incidentId,
      scope: '初查',
      documentNo: credential.documentNo,
      credentialDigest: credential.digest,
      from: holder,
      to,
      handedAt: now(),
      closed: false,
    }
    await writeRecord(root, 'handovers', incidentId, handover)
    return handover
  })
}

async function assignIncident(root, incidentId, to, by, noteId) {
  if (!to) throw new Error('转派需要填写负责人员')
  const incident = await loadRecord(root, 'incidents', incidentId)
  const [credential, resolved] = await Promise.all([
    optionalRecord(root, 'initials', incidentId),
    optionalRecord(root, 'resolved', incidentId),
  ])
  if (credential) throw new Error('本单已出初查凭据，不能转派；请按初查事项交班')
  if (resolved) throw new Error('该故障已正式结案，不能再转派')
  let note = null
  if (noteId) {
    note = await loadRecord(root, 'team-notes', noteId)
    if (note.incidentId !== incidentId) throw new Error('这份班组记录不属于该故障单')
    if (!note.readers.includes(to)) throw new Error('被转派人不能阅览这份班组记录')
  }
  return withLock(root, 'assignments', incidentId, async () => {
    // 交班与转派互斥：另一个窗口可能刚为这张单出了初查或办过交班。
    const [initial, handover] = await Promise.all([
      optionalRecord(root, 'initials', incidentId),
      optionalRecord(root, 'handovers', incidentId),
    ])
    if (initial || handover) throw new Error('本单已按初查事项交班，不能转派')
    const previous = await optionalRecord(root, 'assignments', incidentId)
    if (previous) {
      if (previous.to !== to) throw new Error('本单已经转派，不能重复转给其他人')
      return { ...previous, existing: true }
    }
    const assignment = {
      incidentId,
      to,
      by: by || '',
      noteId: note?.id ?? null,
      original: { line: incident.line, column: incident.column },
      assignedAt: now(),
    }
    await writeRecord(root, 'assignments', incidentId, assignment)
    return assignment
  })
}

// 负责人用另一份班组记录正式核定位置；只看这一份原单的证据，不借其他故障单结案。
async function verifyFormalPosition(root, incidentId, by, noteId) {
  const incident = await loadRecord(root, 'incidents', incidentId)
  if (!by) throw new Error('正式核定需要填写负责人')
  if (!noteId) throw new Error('正式核定需要另一份班组记录')
  const note = await loadRecord(root, 'team-notes', noteId)
  if (note.incidentId !== incidentId) throw new Error('这份班组记录不属于该故障单，不能借来结案')
  if (!note.readers.includes(by)) throw new Error('负责人不能阅览这份班组记录')
  return withLock(root, 'formal-positions', incidentId, async () => {
    const [assignment, credential] = await Promise.all([
      optionalRecord(root, 'assignments', incidentId),
      optionalRecord(root, 'initials', incidentId),
    ])
    if (!assignment && !credential) throw new Error('该故障还没有初查凭据或转派记录，正式位置无从核定')
    if (assignment && by !== assignment.to) throw new Error('只有被转派的负责人才能正式核定位置')
    const resolved = await optionalRecord(root, 'resolved', incidentId)
    if (resolved) throw new Error('该故障已正式结案，不能再改正式位置')
    const previous = await optionalRecord(root, 'formal-positions', incidentId)
    if (previous) {
      if (previous.line === note.line && previous.column === note.column) return { ...previous, existing: true }
      throw new Error('该故障的正式位置已经核定，不能再改')
    }
    const formal = {
      incidentId,
      deploymentId: incident.deploymentId,
      artifact: incident.artifact,
      line: note.line,
      column: note.column,
      noteId: note.id,
      verifiedBy: by,
      verifiedAt: now(),
    }
    await writeRecord(root, 'formal-positions', incidentId, formal)
    return formal
  })
}

function privatePeople(incident, assignment, handover, receipt) {
  return new Set([incident.reporter, assignment?.to, handover?.to, receipt?.receivedBy].filter(Boolean))
}

async function incidentDetail(root, incidentId, options = {}) {
  const incident = await loadRecord(root, 'incidents', incidentId)
  const [supplements, correction, initial, receipt, handover, assignment, formal, resolved] = await Promise.all([
    optionalRecord(root, 'supplements', incidentId),
    optionalRecord(root, 'corrections', incidentId),
    optionalRecord(root, 'initials', incidentId),
    optionalRecord(root, 'receipts', incidentId),
    optionalRecord(root, 'handovers', incidentId),
    optionalRecord(root, 'assignments', incidentId),
    optionalRecord(root, 'formal-positions', incidentId),
    optionalRecord(root, 'resolved', incidentId),
  ])
  const by = options.by || ''
  const people = privatePeople(incident, assignment, handover, receipt)
  // 初查与正式位置是私有位置：只有本单报修人、已交班的接班人、被转派的负责人
  // 或已点收凭据的人才能领取；未署名查看不返回私有行列。
  const visible = Boolean(by) && people.has(by)
  if (by && people.size && !visible) throw new Error('非本单人员不得领取初查或正式的私有位置')
  const route = assignment ? 'assign' : initial ? 'initial' : null
  const state = resolved ? '已办结' : formal ? '正式已核定' : assignment ? '已转派' : handover ? '初查已交班' : initial ? '初查已出' : '待核对'
  const result = {
    incidentId,
    deploymentId: incident.deploymentId,
    artifact: incident.artifact,
    original: { line: incident.line, column: incident.column },
    reporter: incident.reporter || null,
    state,
    route,
    supplementCount: supplements?.items.length ?? 0,
    correction: correction
      ? visible
        ? { line: correction.line, column: correction.column, supplementId: correction.supplementId }
        : { supplementId: correction.supplementId }
      : null,
    assignment: assignment ? { to: assignment.to, noteId: assignment.noteId, original: assignment.original } : null,
    handover: handover ? { from: handover.from, to: handover.to, scope: handover.scope, closed: handover.closed } : null,
    receipt: receipt ? { receivedBy: receipt.receivedBy, documentNo: receipt.documentNo } : null,
    resolved: resolved
      ? { source: resolved.positionSource ?? 'original', ...(visible ? { line: resolved.line, column: resolved.column } : {}) }
      : null,
    handoverable: Boolean(initial && receipt && !handover && !assignment && !resolved),
  }
  if (visible) {
    // 初查路线凭实发凭据核对先前位置；转派路线只核对原交办和正式位置。
    if (initial && options.credential && options.credential !== initial.documentNo) throw new Error('这份初查凭据不属于该故障单')
    if (initial) {
      result.initial = {
        documentNo: initial.documentNo,
        line: initial.line,
        column: initial.column,
        issuedBy: initial.issuedBy,
        issuedAt: initial.issuedAt,
        digest: initial.digest,
      }
    }
    if (formal) {
      result.formal = {
        line: formal.line,
        column: formal.column,
        noteId: formal.noteId,
        verifiedBy: formal.verifiedBy,
        verifiedAt: formal.verifiedAt,
      }
    }
  }
  return result
}

async function putRecord(root, category, id, value) {
  const directory = join(root, category)
  await mkdir(directory, { recursive: true })
  await writeArtifact(directory, `${releaseId(id)}.json`, JSON.stringify(value, null, 2) + '\n')
  return value
}

async function recordDeployment(root, id, channel, release) {
  releaseId(id)
  releaseId(channel)
  const { version } = await verify(release)
  const manifest = await readManifest(release)
  return putRecord(root, 'deployments', id, {
    id, channel, version, release, entries: manifest.entries,
    artifactDigests: Object.fromEntries(Object.entries(manifest.artifacts).map(([path, item]) => [path, item.sha256])),
    recordedAt: new Date().toISOString(),
  })
}

async function recordIncident(root, id, deploymentId, artifact, lineText, columnText, reporter) {
  releaseId(id)
  const deployment = await loadRecord(root, 'deployments', deploymentId)
  const position = parsePosition(lineText, columnText)
  if (!Object.hasOwn(deployment.artifactDigests, artifact)) throw new Error('该发布回执没有此公开文件')
  return putRecord(root, 'incidents', id, {
    id, deploymentId, artifact, ...position, digest: deployment.artifactDigests[artifact],
    reporter: reporter || '',
    recordedAt: now(),
  })
}

async function resolveIncident(root, id) {
  return withLock(root, 'resolved', id, async () => {
    const incident = await loadRecord(root, 'incidents', id)
    const deployment = await loadRecord(root, 'deployments', incident.deploymentId)
    const manifest = await readManifest(deployment.release)
    if (manifest.version !== deployment.version || !Object.hasOwn(manifest.artifacts, incident.artifact) ||
        manifest.artifacts[incident.artifact].sha256 !== incident.digest) {
      throw new Error('当前档案与故障单保存的发布凭据不符')
    }
    const [assignment, initial, formal] = await Promise.all([
      optionalRecord(root, 'assignments', id),
      optionalRecord(root, 'initials', id),
      optionalRecord(root, 'formal-positions', id),
    ])
    // 转派与初查两条路线都要等负责人正式核定；没有核定的单不得结案，
    // 迟到的补报也不能替负责人把位置定下来。
    if ((assignment || initial) && !formal) {
      throw new Error('正式结案仍待负责人核定位置')
    }
    const position = formal
      ? await trace(deployment.release, formal.artifact, String(formal.line), String(formal.column))
      : await trace(deployment.release, incident.artifact, String(incident.line), String(incident.column))
    const result = {
      incidentId: id,
      deploymentId: deployment.id,
      channel: deployment.channel,
      ...position,
      positionSource: formal ? 'formal' : 'original',
    }
    const previous = await optionalRecord(root, 'resolved', id)
    if (previous) {
      if (JSON.stringify(previous) !== JSON.stringify(result)) throw new Error('本次定位与已完成的故障记录不符')
      return previous
    }
    return writeRecord(root, 'resolved', id, result)
  })
}

const usage = '用法：release-set.mjs pack <编号> <构建目录> <交接目录> | verify <交接目录> | sources <交接目录> <公开脚本> | trace <交接目录> <公开脚本> <行> <列> | compare <上一版交接目录> <候选交接目录> | locate <交接目录的上级目录> <公开文件> <SHA-256> | deploy <值班档案目录> <发布回执编号> <部署渠道> <交接目录> | report <值班档案目录> <故障号> <发布回执编号> <公开脚本> <行> <列> [--reporter <报修人>] | resolve <值班档案目录> <故障号> | supplement <值班档案目录> <原故障号> --line <行> --column <列> [--approved-for-initial] [--note <说明>] [--by <登记人>] | correct <值班档案目录> <原故障号> --line <行> --column <列> [--supplement <补报编号>] [--by <纠正人>] | team-note <值班档案目录> <记录编号> <原故障号> <行> <列> --readers <可阅人员,...> [--label <说明>] | detail <值班档案目录> <原故障号> [--by <查看人>] [--credential <初查凭据编号>] | issue-initial <值班档案目录> <原故障号> [--by <出件人>] | receive-initial <值班档案目录> <原故障号> --by <报修人> [--credential <初查凭据编号>] | handover-initial <值班档案目录> <原故障号> --to <接班人员> [--from <交班人员>] [--credential <初查凭据编号>] | assign <值班档案目录> <原故障号> --to <负责人员> [--by <转派人>] [--note <班组记录编号>] | formal-verify <值班档案目录> <原故障号> --by <负责人> --note <班组记录编号>'

const [action, ...args] = process.argv.slice(2)
try {
  let result
  if (action === 'pack' && args.length === 3) result = await pack(args[0], resolve(args[1]), resolve(args[2]))
  else if (action === 'verify' && args.length === 1) result = await verify(resolve(args[0]))
  else if (action === 'sources' && args.length === 2) result = await sources(resolve(args[0]), args[1])
  else if (action === 'trace' && args.length === 4) result = await trace(resolve(args[0]), args[1], args[2], args[3])
  else if (action === 'compare' && args.length === 2) result = await compare(resolve(args[0]), resolve(args[1]))
  else if (action === 'locate' && args.length === 3) result = await locate(resolve(args[0]), args[1], args[2])
  else if (action === 'deploy' && args.length === 4) result = await recordDeployment(resolve(args[0]), args[1], args[2], resolve(args[3]))
  else if (action === 'report') {
    const { positional, options } = parseOptions(args)
    if (positional.length !== 6) throw new Error(usage)
    result = await recordIncident(resolve(positional[0]), positional[1], positional[2], positional[3], positional[4], positional[5], options.reporter)
  } else if (action === 'resolve' && args.length === 2) result = await resolveIncident(resolve(args[0]), args[1])
  else if (action === 'supplement') {
    const { positional, options } = parseOptions(args)
    if (positional.length !== 2) throw new Error(usage)
    result = await recordSupplement(resolve(positional[0]), positional[1], {
      line: options.line, column: options.column, note: options.note, by: options.by,
      approvedForInitial: options['approved-for-initial'] === true || options['approved-for-initial'] === 'true',
      deploymentId: options.deployment, artifact: options.artifact,
    })
  } else if (action === 'correct') {
    const { positional, options } = parseOptions(args)
    if (positional.length !== 2) throw new Error(usage)
    result = await acceptCorrection(resolve(positional[0]), positional[1], { line: options.line, column: options.column }, {
      supplementId: options.supplement, by: options.by,
    })
  } else if (action === 'team-note') {
    const { positional, options } = parseOptions(args)
    if (positional.length !== 5) throw new Error(usage)
    result = await recordTeamNote(resolve(positional[0]), positional[1], positional[2], positional[3], positional[4], listOption(options.readers), options.label)
  } else if (action === 'detail') {
    const { positional, options } = parseOptions(args)
    if (positional.length !== 2) throw new Error(usage)
    result = await incidentDetail(resolve(positional[0]), positional[1], { by: options.by, credential: options.credential })
  } else if (action === 'issue-initial') {
    const { positional, options } = parseOptions(args)
    if (positional.length !== 2) throw new Error(usage)
    result = await issueInitialCredential(resolve(positional[0]), positional[1], options.by)
  } else if (action === 'receive-initial') {
    const { positional, options } = parseOptions(args)
    if (positional.length !== 2) throw new Error(usage)
    result = await acknowledgeInitial(resolve(positional[0]), positional[1], options.by, options.credential)
  } else if (action === 'handover-initial') {
    const { positional, options } = parseOptions(args)
    if (positional.length !== 2) throw new Error(usage)
    result = await handOverInitial(resolve(positional[0]), positional[1], options.from, options.to, options.credential)
  } else if (action === 'assign') {
    const { positional, options } = parseOptions(args)
    if (positional.length !== 2) throw new Error(usage)
    result = await assignIncident(resolve(positional[0]), positional[1], options.to, options.by, options.note)
  } else if (action === 'formal-verify') {
    const { positional, options } = parseOptions(args)
    if (positional.length !== 2) throw new Error(usage)
    result = await verifyFormalPosition(resolve(positional[0]), positional[1], options.by, options.note)
  } else throw new Error(usage)
  console.log(JSON.stringify(result, null, 2))
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
