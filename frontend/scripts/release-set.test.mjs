// @ts-nocheck
/**
 * 现场简报故障的补报与位置纠正。
 *
 * 覆盖：保留现场原报、补报纠正、初查凭据与交班、转派与正式核定、
 * 私有位置领取权限，以及同一发布回执下多张故障单互不覆盖。
 */

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it, expect, beforeEach } from 'vitest'

const script = resolve(dirname(fileURLToPath(import.meta.url)), 'release-set.mjs')

function writeFile(root, path, content) {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), content)
}

function sourceMap(sources) {
  return JSON.stringify({ version: 3, sources, names: [], mappings: 'AAAA' })
}

/** 造一个最小生产构建：公开脚本 30 行，私有映射指向源码。 */
function buildFixture(root) {
  const files = {
    'index.html': '<!doctype html><div id="app"></div>',
    'desk.html': '<!doctype html><div id="desk"></div>',
    'assets/app.js': Array.from({ length: 30 }, (_, index) => `line(${index + 1});`).join('\n'),
    'assets/app.js.map': sourceMap(['src/main.ts']),
    'assets/desk.js': 'desk();\n',
    'assets/desk.js.map': sourceMap(['src/desk.ts']),
    'assets/app.css': 'body{color:#000}',
  }
  for (const [path, content] of Object.entries(files)) writeFile(root, path, content)
}

function run(root, ...args) {
  try {
    const output = execFileSync(process.execPath, [script, ...args.map(String)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { ok: true, value: JSON.parse(output) }
  } catch (error) {
    return { ok: false, message: String(error.stderr || error.message).trim() }
  }
}

let workspace
let duty
let release

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'release-set-test-'))
  const build = join(workspace, 'build')
  release = join(workspace, 'release')
  duty = join(workspace, 'duty')
  mkdirSync(build)
  buildFixture(build)
  expect(run(workspace, 'pack', 'R1', build, release).ok).toBe(true)
  expect(run(workspace, 'deploy', duty, 'D1', 'prod', release).ok).toBe(true)
})

function incident(id, line = 500, reporter = '陈工') {
  return run(duty, 'report', duty, id, 'D1', 'assets/app.js', line, 1, '--reporter', reporter)
}

describe('按原故障号补报与一次纠正', () => {
  it('保留现场原报，补报纠正后可复查', () => {
    expect(incident('INC-1').ok).toBe(true)
    expect(run(duty, 'resolve', duty, 'INC-1').ok).toBe(false)

    const supplement = run(duty, 'supplement', duty, 'INC-1', '--line', 10, '--column', 1, '--approved-for-initial', '--note', '现场交回')
    expect(supplement.ok).toBe(true)
    expect(supplement.value.id).toBe('SUP-INC-1-1')

    expect(run(duty, 'correct', duty, 'INC-1', '--line', 10, '--column', 1, '--supplement', 'SUP-INC-1-1').ok).toBe(true)
    const detail = run(duty, 'detail', duty, 'INC-1', '--by', '陈工')
    expect(detail.value.original).toEqual({ line: 500, column: 1 })
    expect(detail.value.correction).toEqual({ line: 10, column: 1, supplementId: 'SUP-INC-1-1' })
  })

  it('不在这份发布脚本内的补报不能登记，也不能覆盖第一次纠正', () => {
    incident('INC-1')
    expect(run(duty, 'supplement', duty, 'INC-1', '--line', 500, '--column', 1).ok).toBe(false)
    expect(run(duty, 'supplement', duty, 'INC-1', '--line', 10, '--column', 1).ok).toBe(true)
    expect(run(duty, 'correct', duty, 'INC-1', '--line', 10, '--column', 1).ok).toBe(true)
    const second = run(duty, 'correct', duty, 'INC-1', '--line', 11, '--column', 1)
    expect(second.ok).toBe(false)
    expect(second.message).toContain('已经纠正过一次')
  })

  it('同一位置的补报重复提交只留一份', () => {
    incident('INC-1')
    const first = run(duty, 'supplement', duty, 'INC-1', '--line', 10, '--column', 1)
    const again = run(duty, 'supplement', duty, 'INC-1', '--line', 10, '--column', 1)
    expect(again.value.id).toBe(first.value.id)
    expect(again.value.existing).toBe(true)
  })
})

describe('初查路线', () => {
  function prepareInitial(id = 'INC-1', reporter = '陈工') {
    incident(id, 500, reporter)
    run(duty, 'supplement', duty, id, '--line', 10, '--column', 1, '--approved-for-initial')
    run(duty, 'correct', duty, id, '--line', 10, '--column', 1, '--supplement', `SUP-${id}-1`)
  }

  it('出初查凭据需报修人点收后才能按初查事项交班', () => {
    prepareInitial()
    expect(run(duty, 'handover-initial', duty, 'INC-1', '--to', '接班乙').ok).toBe(false)
    const issued = run(duty, 'issue-initial', duty, 'INC-1', '--by', '值班员甲')
    expect(issued.value.documentNo).toBe('IC-INC-1')
    expect(run(duty, 'handover-initial', duty, 'INC-1', '--to', '接班乙', '--credential', 'IC-INC-1').ok).toBe(false)

    expect(run(duty, 'receive-initial', duty, 'INC-1', '--by', '吴九').ok).toBe(false)
    expect(run(duty, 'receive-initial', duty, 'INC-1', '--by', '陈工', '--credential', 'IC-INC-1').ok).toBe(true)
    const handover = run(duty, 'handover-initial', duty, 'INC-1', '--to', '接班乙', '--from', '陈工', '--credential', 'IC-INC-1')
    expect(handover.ok).toBe(true)
    expect(handover.value.scope).toBe('初查')
    expect(handover.value.closed).toBe(false)
  })

  it('只留一张待核的单不能交班，出过初查也不能直接结案', () => {
    incident('INC-1')
    expect(run(duty, 'handover-initial', duty, 'INC-1', '--to', '接班乙').ok).toBe(false)

    prepareInitial()
    run(duty, 'issue-initial', duty, 'INC-1')
    run(duty, 'receive-initial', duty, 'INC-1', '--by', '陈工')
    run(duty, 'handover-initial', duty, 'INC-1', '--to', '接班乙', '--from', '陈工')
    const closed = run(duty, 'resolve', duty, 'INC-1')
    expect(closed.ok).toBe(false)
    expect(closed.message).toContain('正式结案仍待负责人核定位置')
  })

  it('接班人与报修人分别重开原单都能凭实发凭据核对先前位置', () => {
    prepareInitial()
    run(duty, 'issue-initial', duty, 'INC-1')
    run(duty, 'receive-initial', duty, 'INC-1', '--by', '陈工')
    run(duty, 'handover-initial', duty, 'INC-1', '--to', '接班乙', '--from', '陈工')

    const successor = run(duty, 'detail', duty, 'INC-1', '--by', '接班乙', '--credential', 'IC-INC-1')
    expect(successor.value.initial.line).toBe(10)
    const reporter = run(duty, 'detail', duty, 'INC-1', '--by', '陈工')
    expect(reporter.value.initial.documentNo).toBe('IC-INC-1')
    expect(run(duty, 'detail', duty, 'INC-1', '--by', '接班乙', '--credential', 'IC-OTHER').ok).toBe(false)
  })
})

describe('转派路线', () => {
  function prepareAssignment(id = 'INC-2', reporter = '林工') {
    incident(id, 500, reporter)
    run(duty, 'team-note', duty, 'TN-2', id, 12, 3, '--readers', '负责人周,林工')
    run(duty, 'assign', duty, id, '--to', '负责人周', '--by', '值班员甲', '--note', 'TN-2')
  }

  it('只转给能阅览另一份班组记录的负责人', () => {
    incident('INC-2', 500, '林工')
    run(duty, 'team-note', duty, 'TN-2', 'INC-2', 12, 3, '--readers', '负责人周')
    expect(run(duty, 'assign', duty, 'INC-2', '--to', '吴九', '--note', 'TN-2').ok).toBe(false)
    expect(run(duty, 'assign', duty, 'INC-2', '--to', '负责人周', '--note', 'TN-2').ok).toBe(true)
  })

  it('负责人正式核定后原报修人和下一班分别重开原单', () => {
    prepareAssignment()
    expect(run(duty, 'issue-initial', duty, 'INC-2').ok).toBe(false)
    expect(run(duty, 'formal-verify', duty, 'INC-2', '--by', '吴九', '--note', 'TN-2').ok).toBe(false)

    expect(run(duty, 'formal-verify', duty, 'INC-2', '--by', '负责人周', '--note', 'TN-2').ok).toBe(true)
    const resolved = run(duty, 'resolve', duty, 'INC-2')
    expect(resolved.value.line).toBe(12)
    expect(resolved.value.positionSource).toBe('formal')

    const reporter = run(duty, 'detail', duty, 'INC-2', '--by', '林工')
    expect(reporter.value.formal).toMatchObject({ line: 12, column: 3 })
    expect(reporter.value.initial).toBeUndefined()
    expect(reporter.value.assignment.original).toEqual({ line: 500, column: 1 })
  })

  it('转派路线只核对原交办和正式位置', () => {
    prepareAssignment()
    run(duty, 'formal-verify', duty, 'INC-2', '--by', '负责人周', '--note', 'TN-2')
    const detail = run(duty, 'detail', duty, 'INC-2', '--by', '负责人周')
    expect(detail.value.initial).toBeUndefined()
    expect(detail.value.correction).toBe(null)
    expect(run(duty, 'handover-initial', duty, 'INC-2', '--to', '接班乙').ok).toBe(false)
  })

  it('负责人不能借别的故障单的班组记录结案', () => {
    prepareAssignment()
    incident('INC-3', 500, '林工')
    run(duty, 'team-note', duty, 'TN-3', 'INC-3', 22, 4, '--readers', '负责人周')
    expect(run(duty, 'formal-verify', duty, 'INC-2', '--by', '负责人周', '--note', 'TN-3').ok).toBe(false)
  })
})

describe('迟到的补报与多张同发布故障单', () => {
  it('已办结的单收回迟到补报只留档，不改正式位置', () => {
    incident('CLOSED', 20, '周工')
    expect(run(duty, 'resolve', duty, 'CLOSED').value.positionSource).toBe('original')
    expect(run(duty, 'supplement', duty, 'CLOSED', '--line', 21, '--column', 1).ok).toBe(true)
    const corrected = run(duty, 'correct', duty, 'CLOSED', '--line', 21, '--column', 1)
    expect(corrected.ok).toBe(false)
    expect(run(duty, 'resolve', duty, 'CLOSED').value.line).toBe(20)
  })

  it('两张单按各自原号办理，另一张不能借已办结单提前结案', () => {
    incident('CLOSED', 20, '周工')
    incident('OPEN', 500, '陈工')
    run(duty, 'resolve', duty, 'CLOSED')
    run(duty, 'supplement', duty, 'OPEN', '--line', 19, '--column', 1)
    run(duty, 'correct', duty, 'OPEN', '--line', 19, '--column', 1, '--supplement', 'SUP-OPEN-1')
    const blocked = run(duty, 'resolve', duty, 'OPEN')
    expect(blocked.ok).toBe(false)
    expect(run(duty, 'detail', duty, 'OPEN', '--by', '陈工').value.original.line).toBe(500)
  })
})

describe('私有位置领取权限', () => {
  it('非本单人员拿不到初查或正式位置', () => {
    incident('INC-1', 500, '陈工')
    run(duty, 'supplement', duty, 'INC-1', '--line', 10, '--column', 1, '--approved-for-initial')
    run(duty, 'correct', duty, 'INC-1', '--line', 10, '--column', 1, '--supplement', 'SUP-INC-1-1')
    run(duty, 'issue-initial', duty, 'INC-1')
    run(duty, 'team-note', duty, 'TN-1', 'INC-1', 11, 2, '--readers', '陈工')
    run(duty, 'formal-verify', duty, 'INC-1', '--by', '陈工', '--note', 'TN-1')
    run(duty, 'resolve', duty, 'INC-1')

    expect(run(duty, 'detail', duty, 'INC-1', '--by', '吴九').ok).toBe(false)
    const anonymous = run(duty, 'detail', duty, 'INC-1')
    expect(anonymous.value.initial).toBeUndefined()
    expect(anonymous.value.formal).toBeUndefined()
    expect(anonymous.value.resolved.line).toBeUndefined()
    expect(readFileSync(join(duty, 'initials', 'INC-1.json'), 'utf8')).toContain('IC-INC-1')
  })
})
