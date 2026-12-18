const SYMBOL_MAP: Readonly<Record<string, string>> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', varpi: 'ϖ',
  rho: 'ρ', varrho: 'ϱ', sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ',
  phi: 'φ', varphi: 'ϕ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
  Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  sum: '∑', prod: '∏', coprod: '∐', int: '∫', iint: '∬', iiint: '∭', oint: '∮',
  infty: '∞', partial: '∂', nabla: '∇', hbar: 'ℏ', ell: 'ℓ', Re: 'ℜ', Im: 'ℑ',
  pm: '±', mp: '∓', times: '×', cdot: '·', div: '÷', ast: '∗', star: '⋆', circ: '∘',
  le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠', approx: '≈', equiv: '≡',
  sim: '∼', simeq: '≃', cong: '≅', propto: '∝', ll: '≪', gg: '≫',
  to: '→', rightarrow: '→', leftarrow: '←', leftrightarrow: '↔',
  Rightarrow: '⇒', Leftarrow: '⇐', Leftrightarrow: '⇔', mapsto: '↦',
  in: '∈', notin: '∉', ni: '∋', subset: '⊂', subseteq: '⊆', supset: '⊃', supseteq: '⊇',
  cup: '∪', cap: '∩', setminus: '∖', emptyset: '∅', varnothing: '∅',
  forall: '∀', exists: '∃', neg: '¬', lnot: '¬', land: '∧', wedge: '∧', lor: '∨', vee: '∨',
  therefore: '∴', because: '∵', cdots: '⋯', ldots: '…', dots: '…', vdots: '⋮', ddots: '⋱',
  angle: '∠', perp: '⊥', parallel: '∥', degree: '°', prime: '′',
  langle: '⟨', rangle: '⟩', lceil: '⌈', rceil: '⌉', lfloor: '⌊', rfloor: '⌋',
  quad: '  ', qquad: '    ', ',': ' ', ';': ' ', ':': ' ', '!': '',
}

const SUPERSCRIPTS: Readonly<Record<string, string>> = {
  '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹',
  '+': '⁺', '-': '⁻', '=': '⁼', '(': '⁽', ')': '⁾', n: 'ⁿ', i: 'ⁱ',
}

const SUBSCRIPTS: Readonly<Record<string, string>> = {
  '0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄', '5': '₅', '6': '₆', '7': '₇', '8': '₈', '9': '₉',
  '+': '₊', '-': '₋', '=': '₌', '(': '₍', ')': '₎',
  a: 'ₐ', e: 'ₑ', h: 'ₕ', i: 'ᵢ', j: 'ⱼ', k: 'ₖ', l: 'ₗ', m: 'ₘ', n: 'ₙ', o: 'ₒ', p: 'ₚ', r: 'ᵣ', s: 'ₛ', t: 'ₜ', u: 'ᵤ', v: 'ᵥ', x: 'ₓ',
}

function readBraced(src: string, start: number): { content: string; next: number } | null {
  if (src[start] !== '{') return null
  let depth = 0
  for (let i = start; i < src.length; i++) {
    const ch = src[i]
    if (ch === '\\') {
      i++
      continue
    }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return { content: src.slice(start + 1, i), next: i + 1 }
    }
  }
  return null
}

function mapScript(str: string, table: Readonly<Record<string, string>>): string | null {
  let out = ''
  for (const ch of str) {
    const mapped = table[ch]
    if (!mapped) return null
    out += mapped
  }
  return out
}

function replaceFracAndSqrt(input: string): string {
  let s = input
  for (let pass = 0; pass < 6; pass++) {
    let changed = false
    let out = ''
    let i = 0
    while (i < s.length) {
      if (s.startsWith('\\frac', i) && !/[a-zA-Z]/.test(s[i + 5] ?? '')) {
        let pos = i + 5
        while (pos < s.length && s[pos] === ' ') pos++
        const num = readBraced(s, pos)
        if (num) {
          pos = num.next
          while (pos < s.length && s[pos] === ' ') pos++
          const den = readBraced(s, pos)
          if (den) {
            const n = num.content.trim()
            const d = den.content.trim()
            const nWrap = n.length > 1 && /[+\-\s]/.test(n) ? `(${n})` : n
            const dWrap = d.length > 1 && /[+\-\s]/.test(d) ? `(${d})` : d
            out += `${nWrap} / ${dWrap}`
            i = den.next
            changed = true
            continue
          }
        }
      }
      if (s.startsWith('\\sqrt', i) && !/[a-zA-Z]/.test(s[i + 5] ?? '')) {
        let pos = i + 5
        let rootPrefix = '√'
        if (s[pos] === '[') {
          const close = s.indexOf(']', pos + 1)
          if (close > pos) {
            const deg = s.slice(pos + 1, close).trim()
            rootPrefix = deg === '3' ? '∛' : deg === '4' ? '∜' : `${mapScript(deg, SUPERSCRIPTS) ?? deg}√`
            pos = close + 1
          }
        }
        while (pos < s.length && s[pos] === ' ') pos++
        const arg = readBraced(s, pos)
        if (arg) {
          const inner = arg.content.trim()
          out += inner.length <= 2 ? `${rootPrefix}${inner}` : `${rootPrefix}(${inner})`
          i = arg.next
          changed = true
          continue
        }
      }
      out += s[i]
      i++
    }
    s = out
    if (!changed) break
  }
  return s
}

/**
 * Convert a LaTeX math expression into clean, selectable typographic Unicode suitable for
 * Canvas 2D / WebGL page rendering (zero SVG foreignObject tainting, 100% offline).
 */
export function formatLatexToUnicode(latex: string): string {
  const trimmed = latex.trim()
  if (!trimmed) return ''

  let s = trimmed
    .replace(/\\begin\{(?:aligned|align\*?|equation\*?|gather\*?|split)\}/g, '')
    .replace(/\\end\{(?:aligned|align\*?|equation\*?|gather\*?|split)\}/g, '')
    .replace(/\\\\/g, '\n')
    .replace(/&=/g, '=')
    .replace(/&/g, ' ')
    .replace(/\\(?:left|right|big|Big|bigg|Bigg)\b/g, '')
    .replace(/\\(?:text|mathrm|mathbf|mathit|mathsf|operatorname)\{([^{}]*)\}/g, '$1')
    .replace(/\\(?:mathbb|mathcal)\{([A-Z])\}/g, '$1')

  s = replaceFracAndSqrt(s)

  // Replace known LaTeX symbols & operators
  s = s.replace(/\\([a-zA-Z]+|[,;:!])/g, (full, cmd: string) => {
    if (cmd in SYMBOL_MAP) return SYMBOL_MAP[cmd]!
    return full
  })

  // Superscripts `^{...}` or `^x`
  s = s.replace(/\^\{([^{}]+)\}|\^([0-9a-zA-Z+-])/g, (_full, braced?: string, single?: string) => {
    const raw = (braced ?? single ?? '').trim()
    const mapped = mapScript(raw, SUPERSCRIPTS)
    return mapped ?? `^(${raw})`
  })

  // Subscripts `_{...}` or `_x`
  s = s.replace(/_\{([^{}]+)\}|_([0-9a-zA-Z+-])/g, (_full, braced?: string, single?: string) => {
    const raw = (braced ?? single ?? '').trim()
    const mapped = mapScript(raw, SUBSCRIPTS)
    return mapped ?? `_${raw}`
  })

  // Remove remaining harmless grouping braces while keeping explicit \{ \}
  s = s
    .replace(/\\\{/g, '⦃')
    .replace(/\\\}/g, '⦄')
    .replace(/[{}]/g, '')
    .replace(/⦃/g, '{')
    .replace(/⦄/g, '}')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()

  return s || trimmed
}
