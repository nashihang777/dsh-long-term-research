/**
 * Capability toggles (design doc §11.3).
 *
 * A toggle is the single place that answers "can this skill run here?". Three
 * kinds exist:
 *
 *   probe    — the machine either has the toolchain or it does not (TeX, Lean,
 *              matplotlib). Default follows the probe: present means on.
 *   opt-in   — needs a credential or a paid plan the plugin cannot supply
 *              (Exa, Firecrawl, S2, W&B, Overleaf, image API, MiniMax).
 *              Default off, and turning it on without a credential fails.
 *   absent   — decided not to ship (remote GPU, headless Chromium posters).
 *              Not a toggle at all: the row is reported as unavailable forever.
 *
 * Enabling a probe toggle whose tool is missing is an error, not a silent
 * downgrade: that is the whole point of §11's "never degrade silently".
 */

export const TOGGLE_KINDS = { PROBE: 'probe', OPT_IN: 'opt-in', ABSENT: 'absent' }

/**
 * Definitions. `capability` names the probe this toggle depends on, if any;
 * `credential` names the credential reference the user must fill before
 * enabling, and `credentialRef` is the exact name written through the host
 * credential service (an environment-variable style name).
 */
export const TOGGLES = [
  {
    key: 'tex.compile',
    kind: TOGGLE_KINDS.PROBE,
    capability: 'tex',
    defaultOn: true,
    affects: ['rh-paper-compile', 'rh-paper-slides', 'rh-paper-talk', 'rh-resubmit-pipeline'],
    labelKey: 'toggle.texCompile',
    hintKey: 'toggle.texCompileHint',
  },
  {
    key: 'plot.matplotlib',
    kind: TOGGLE_KINDS.PROBE,
    capability: 'matplotlib',
    defaultOn: true,
    affects: ['rh-paper-figure'],
    labelKey: 'toggle.matplotlib',
    hintKey: 'toggle.matplotlibHint',
  },
  {
    key: 'proof.lean',
    kind: TOGGLE_KINDS.PROBE,
    capability: 'lean',
    defaultOn: false,
    affects: ['rh-lean-formalize'],
    labelKey: 'toggle.lean',
    hintKey: 'toggle.leanHint',
  },
  {
    key: 'review.cross_model',
    kind: TOGGLE_KINDS.PROBE,
    capability: 'llm',
    defaultOn: true,
    affects: [],
    labelKey: 'toggle.crossModel',
    hintKey: 'toggle.crossModelHint',
  },
  {
    key: 'search.exa',
    kind: TOGGLE_KINDS.OPT_IN,
    capability: null,
    credential: 'exa',
    credentialRef: 'EXA_API_KEY',
    defaultOn: false,
    affects: [],
    labelKey: 'toggle.exa',
    hintKey: 'toggle.exaHint',
  },
  {
    key: 'search.firecrawl',
    kind: TOGGLE_KINDS.OPT_IN,
    capability: null,
    credential: 'firecrawl',
    credentialRef: 'FIRECRAWL_API_KEY',
    defaultOn: false,
    affects: [],
    labelKey: 'toggle.firecrawl',
    hintKey: 'toggle.firecrawlHint',
  },
  {
    key: 'search.s2_premium',
    kind: TOGGLE_KINDS.OPT_IN,
    capability: null,
    credential: 'semanticScholar',
    credentialRef: 'SEMANTIC_SCHOLAR_API_KEY',
    defaultOn: false,
    affects: [],
    labelKey: 'toggle.s2',
    hintKey: 'toggle.s2Hint',
  },
  {
    key: 'notify.feishu',
    kind: TOGGLE_KINDS.OPT_IN,
    capability: null,
    credential: 'feishuWebhook',
    credentialRef: 'FEISHU_WEBHOOK_URL',
    defaultOn: false,
    affects: ['rh-feishu-notify'],
    labelKey: 'toggle.feishu',
    hintKey: 'toggle.feishuHint',
  },
  {
    key: 'review.minimax',
    kind: TOGGLE_KINDS.OPT_IN,
    capability: null,
    credential: 'minimax',
    credentialRef: 'MINIMAX_API_KEY',
    defaultOn: false,
    affects: ['rh-auto-review-loop-minimax'],
    labelKey: 'toggle.minimax',
    hintKey: 'toggle.minimaxHint',
  },
  {
    key: 'monitor.wandb',
    kind: TOGGLE_KINDS.OPT_IN,
    capability: null,
    credential: 'wandb',
    credentialRef: 'WANDB_API_KEY',
    defaultOn: false,
    affects: [],
    labelKey: 'toggle.wandb',
    hintKey: 'toggle.wandbHint',
  },
  {
    key: 'sync.overleaf',
    kind: TOGGLE_KINDS.OPT_IN,
    capability: null,
    credential: 'overleaf',
    credentialRef: 'OVERLEAF_TOKEN',
    defaultOn: false,
    affects: ['rh-overleaf-sync'],
    labelKey: 'toggle.overleaf',
    hintKey: 'toggle.overleafHint',
  },
  {
    key: 'image.generate',
    kind: TOGGLE_KINDS.OPT_IN,
    capability: null,
    credential: 'imageApi',
    credentialRef: 'IMAGE_API_KEY',
    defaultOn: false,
    affects: ['rh-paper-illustration', 'rh-paper-illustration-image2'],
    labelKey: 'toggle.image',
    hintKey: 'toggle.imageHint',
  },
]

const BY_KEY = new Map(TOGGLES.map(toggle => [toggle.key, toggle]))

export function toggleDefinition(key) {
  return BY_KEY.get(key) ?? null
}

/**
 * Default value for one toggle, given the probe results.
 *
 * A probe toggle defaults to "on" only when its toolchain is present, so a
 * fresh profile on a machine without TeX reports `tex.compile` as off rather
 * than claiming a capability it does not have.
 */
export function defaultToggleValue(toggle, probes) {
  if (toggle.kind === TOGGLE_KINDS.ABSENT) return false
  if (toggle.kind === TOGGLE_KINDS.OPT_IN) return false
  if (toggle.capability === null) return toggle.defaultOn === true
  const probe = probes?.[toggle.capability]
  if (probe === undefined) return false
  return toggle.defaultOn === true ? probe.ok === true : probe.ok === true
}

/** The stored settings object, filled with defaults for anything missing. */
export function normalizeToggles(stored, probes) {
  const out = {}
  for (const toggle of TOGGLES) {
    const wanted = stored !== null && typeof stored === 'object' ? stored[toggle.key] : undefined
    out[toggle.key] = typeof wanted === 'boolean' ? wanted : defaultToggleValue(toggle, probes)
  }
  return out
}

/**
 * Validate a proposed change. Returns the new map plus per-key problems.
 *
 * Rules, straight from §11:
 *   - an absent capability can never be enabled;
 *   - a probe toggle cannot be enabled when the probe says the tool is missing;
 *   - an opt-in toggle cannot be enabled without its credential.
 */
export function applyToggleChanges(current, changes, { probes, credentials }) {
  const next = { ...current }
  const problems = []
  for (const [key, value] of Object.entries(changes ?? {})) {
    const toggle = BY_KEY.get(key)
    if (toggle === undefined) {
      problems.push({ key, code: 'unknown-toggle' })
      continue
    }
    if (value !== true) {
      next[key] = false
      continue
    }
    if (toggle.kind === TOGGLE_KINDS.ABSENT) {
      problems.push({ key, code: 'not-provided' })
      continue
    }
    if (toggle.kind === TOGGLE_KINDS.PROBE && toggle.capability !== null) {
      const probe = probes?.[toggle.capability]
      if (probe === undefined || probe.ok !== true) {
        problems.push({ key, code: 'tool-missing', capability: toggle.capability, detail: probe?.detail ?? null })
        continue
      }
    }
    if (toggle.kind === TOGGLE_KINDS.OPT_IN) {
      const filled = credentials?.[toggle.credential] === true
      if (!filled) {
        problems.push({ key, code: 'credential-missing', credential: toggle.credential })
        continue
      }
    }
    next[key] = true
  }
  return { toggles: next, problems }
}

/**
 * Whether a skill may run under the current toggles.
 *
 * Two independent reasons can block it: a declared toolchain whose toggle is off
 * (TeX, Lean, matplotlib), and an explicit per-skill gate (image generation,
 * Overleaf, MiniMax review, Feishu) where the default path is degraded rather
 * than absent.
 */
export function skillAvailability(skillKey, requires, toggles) {
  const reasons = []
  const push = toggle => {
    // A skill can be blocked by the same toggle through two routes (a declared
    // toolchain plus an explicit per-skill gate); report it once.
    if (reasons.some(reason => reason.toggle === toggle)) return
    reasons.push({ code: 'toggle-off', toggle })
  }
  const need = Array.isArray(requires) ? requires : []
  if (need.includes('tex') && toggles['tex.compile'] !== true) push('tex.compile')
  if (need.includes('lean') && toggles['proof.lean'] !== true) push('proof.lean')
  for (const toggle of TOGGLES) {
    if (!Array.isArray(toggle.affects) || !toggle.affects.includes(skillKey)) continue
    if (toggles[toggle.key] !== true) push(toggle.key)
  }
  return { available: reasons.length === 0, reasons }
}

/** The view the settings page renders: one row per toggle with live state. */
export function toggleView(toggles, probes, credentials, t) {
  return TOGGLES.map(toggle => {
    const probe = toggle.capability === null ? null : (probes?.[toggle.capability] ?? null)
    const credentialReady = toggle.credential === undefined ? null : credentials?.[toggle.credential] === true
    let state = 'ready'
    if (toggle.kind === TOGGLE_KINDS.ABSENT) state = 'absent'
    else if (toggle.kind === TOGGLE_KINDS.PROBE && (probe === null || probe.ok !== true)) state = 'missing'
    else if (toggle.kind === TOGGLE_KINDS.OPT_IN && credentialReady !== true) state = 'needs-credential'
    return {
      key: toggle.key,
      kind: toggle.kind,
      label: t(toggle.labelKey),
      hint: t(toggle.hintKey),
      enabled: toggles[toggle.key] === true,
      state,
      canEnable: state === 'ready',
      capability: toggle.capability,
      probeDetail: probe?.detail ?? null,
      credential: toggle.credential ?? null,
      // The exact name a user can paste into the credential field, and how to
      // proceed when the row cannot be switched on yet.
      credentialRef: toggle.credentialRef ?? null,
      credentialReady: credentialReady === true,
      affects: toggle.affects ?? [],
      // One line telling the user the next concrete step for this row.
      nextStep: state === 'missing'
        ? t('toggle.nextInstall', { detail: probe?.detail ?? '' })
        : (state === 'needs-credential'
          ? t('toggle.nextCredential', { ref: toggle.credentialRef ?? '' })
          : t('toggle.nextReady')),
    }
  })
}
