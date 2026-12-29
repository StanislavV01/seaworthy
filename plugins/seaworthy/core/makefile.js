// @ts-check

/** @typedef {{ deps: string[], lines: string[] }} Rule */
/** @typedef {{ rules: Map<string, Rule>, vars: Map<string, string>, includes: string[] }} Makefile */

/** Variables can refer to themselves or multiply, so expanded text stops growing here. */
const MAX_EXPANDED = 20_000

/** @returns {Makefile} */
export const emptyMakefile = () => ({ rules: new Map(), vars: new Map(), includes: [] })

/** @param {string} s */
const words = (s) => s.split(/\s+/).filter(Boolean)

/**
 * Adds to `mk` the parts of a makefile that say what a target runs. Conditionals are ignored, so
 * the rules of every branch count.
 * @param {string} text
 * @param {Makefile} mk
 */
export function readMakefile(text, mk) {
  /** @type {Rule[]} */
  let current = []
  for (const line of text.replace(/\\\r?\n\s*/g, ' ').split(/\r?\n/)) {
    if (line.startsWith('\t')) {
      for (const r of current) r.lines.push(line.trim())
      continue
    }
    const plain = line.replace(/(^|\s)#.*$/, '').trim()
    if (!plain) continue
    const include = plain.match(/^[-s]?include\s+(.+)$/)
    const assign = plain.match(/^(?:export\s+|override\s+)*([\w.-]+)\s*([?+!]|:{1,3})?=\s*(.*)$/)
    const rule = plain.match(/^([^:=]+)::?(?!=)([^;]*)(?:;(.*))?$/)
    if (include) mk.includes.push(include[1])
    else if (assign) assignVar(mk.vars, assign[1], assign[2] ?? '', assign[3])
    else if (rule) {
      current = words(rule[1]).map((name) => {
        const r = mk.rules.get(name) ?? { deps: [], lines: [] }
        mk.rules.set(name, r)
        r.deps.push(...words(rule[2]).filter((d) => d !== '|'))
        if (rule[3]?.trim()) r.lines.push(rule[3].trim())
        return r
      })
    }
  }
}

/** @param {Map<string, string>} vars @param {string} name @param {string} op @param {string} value */
function assignVar(vars, name, op, value) {
  const old = vars.get(name)
  if (op === '?' && old !== undefined) return
  // `:=` takes the values its variables have now. An `X = $(X)` that make itself would reject can
  // appear here because conditionals are ignored; it too builds on the earlier value.
  const now = op.startsWith(':') ? vars : new Map([[name, old ?? '']])
  const next = op === '+' ? `${old ?? ''} ${value}`.trim() : expandVars(value, now)
  vars.set(name, next.length > MAX_EXPANDED ? value : next)
}

/**
 * Replaces `$(NAME)` and `${NAME}` with simple variables; unknown ones stay as they are.
 * @param {string} s
 * @param {Map<string, string>} vars
 */
export const expand = (s, vars) => expandVars(s, vars).replace(/\$\$/g, '$')

/** @param {string} s @param {Map<string, string>} vars */
function expandVars(s, vars) {
  let out = s
  let budget = MAX_EXPANDED
  for (let i = 0; i < 5; i++) {
    const next = out.replace(/\$[({]([\w.-]+)[)}]/g, (all, n) => {
      const value = n === 'MAKE' ? 'make' : (vars.get(n) ?? all)
      if (value.length > budget) return all
      budget -= value.length
      return value
    })
    if (next === out) break
    out = next
  }
  return out
}

/**
 * Shell lines that run for these targets and everything they depend on.
 * @param {Makefile} mk
 * @param {string[]} targets the first target of the makefile when empty
 * @returns {string[]}
 */
export function recipesFor(mk, targets) {
  /** @type {Map<string, Rule[]>} */
  const exact = new Map()
  /** @type {{ pre: string, post: string, rule: Rule }[]} */
  const patterns = []
  let first = ''
  for (const [name, rule] of mk.rules) {
    for (const n of new Set(words(expand(name, mk.vars)))) {
      const at = n.indexOf('%')
      if (at >= 0) patterns.push({ pre: n.slice(0, at), post: n.slice(at + 1), rule })
      else {
        const same = exact.get(n)
        if (same) same.push(rule)
        else exact.set(n, [rule])
        if (!first && !n.startsWith('.')) first = n
      }
    }
  }
  /** @type {Set<Rule>} */
  const used = new Set()
  // Names as written are expanded once, and what comes out is only looked up. Expanding a result
  // again can yield a longer name every time when variables refer to each other. Both sets hold
  // finitely many names, so the walk always ends.
  const written = new Set(targets.length ? targets : first ? [first] : [])
  /** @type {Set<string>} */
  const looked = new Set()
  for (const raw of written) {
    for (const n of words(expand(raw, mk.vars))) {
      if (looked.has(n)) continue
      looked.add(n)
      const rules = [...(exact.get(n) ?? []), ...patterns.filter((p) => !used.has(p.rule) && n.startsWith(p.pre) && n.endsWith(p.post)).map((p) => p.rule)]
      for (const rule of rules) {
        if (used.has(rule)) continue
        used.add(rule)
        for (const d of rule.deps) written.add(d)
      }
    }
  }
  return [...used].flatMap((r) => r.lines).map((l) => expand(l.replace(/^[@+-]+\s*/, ''), mk.vars))
}
