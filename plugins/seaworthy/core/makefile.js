// @ts-check

/** @typedef {{ deps: string[], lines: string[] }} Rule */
/** @typedef {{ rules: Map<string, Rule>, vars: Map<string, string>, includes: string[] }} Makefile */

/**
 * Reads the parts of a makefile that say what a target runs. Conditionals are ignored, so every
 * branch counts.
 * @param {string} text
 * @returns {Makefile}
 */
export function parseMakefile(text) {
  /** @type {Makefile} */
  const mk = { rules: new Map(), vars: new Map(), includes: [] }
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
    const assign = plain.match(/^(?:export\s+|override\s+)*([\w.-]+)\s*(?:[?+!]|:{1,3})?=\s*(.*)$/)
    const rule = plain.match(/^([^:=]+)::?(?!=)([^;]*)(?:;(.*))?$/)
    if (include) mk.includes.push(...include[1].split(/\s+/))
    else if (assign) mk.vars.set(assign[1], assign[2])
    else if (rule) {
      current = rule[1].trim().split(/\s+/).map((name) => {
        const r = mk.rules.get(name) ?? { deps: [], lines: [] }
        mk.rules.set(name, r)
        r.deps.push(...rule[2].split(/\s+/).filter((d) => d && d !== '|'))
        if (rule[3]?.trim()) r.lines.push(rule[3].trim())
        return r
      })
    }
  }
  return mk
}

/**
 * Replaces `$(NAME)` and `${NAME}` with simple variables; unknown ones stay as they are.
 * @param {string} s
 * @param {Map<string, string>} vars
 */
export function expand(s, vars) {
  let out = s
  for (let i = 0; i < 5; i++) {
    const next = out.replace(/\$[({]([\w.-]+)[)}]/g, (all, n) => (n === 'MAKE' ? 'make' : (vars.get(n) ?? all)))
    if (next === out) break
    out = next
  }
  return out.replace(/\$\$/g, '$')
}

/**
 * Shell lines that run for these targets and everything they depend on.
 * @param {Makefile} mk
 * @param {string[]} targets the first target of the makefile when empty
 * @returns {string[]}
 */
export function recipesFor(mk, targets) {
  /** @type {string[]} */
  const lines = []
  const seen = new Set()
  const first = [...mk.rules.keys()].find((t) => !t.startsWith('.') && !t.includes('%'))
  const queue = targets.length ? [...targets] : first ? [first] : []
  while (queue.length) {
    const t = expand(/** @type {string} */ (queue.shift()), mk.vars)
    if (/\s/.test(t)) {
      queue.push(...t.split(/\s+/).filter(Boolean))
      continue
    }
    if (seen.has(t)) continue
    seen.add(t)
    for (const [name, rule] of mk.rules) {
      const n = expand(name, mk.vars)
      const [pre, post] = n.split('%')
      if (n !== t && !(post !== undefined && t.startsWith(pre) && t.endsWith(post))) continue
      queue.push(...rule.deps)
      lines.push(...rule.lines.map((l) => expand(l.replace(/^[@+-]+\s*/, ''), mk.vars)))
    }
  }
  return lines
}
