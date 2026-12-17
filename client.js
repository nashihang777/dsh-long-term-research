/**
 * Client half of the research workbench.
 *
 * One full-page main-column panel reached from a single icon in the global left
 * rail. Every visible string comes from the shared dictionary in `locale/`
 * (fetched over the local API), so the Settings page can switch the interface
 * language without a rebuild; the dictionary is also what the Host uses for its
 * validation labels and errors.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-research-workbench',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useMemo, useRef, useCallback } = React

    const NS = 'researchWorkbench'
    const PANEL_ID = 'research'
    const API = '/dsh-research-workbench/api'

    // ------------------------------------------------------------------- i18n

    // Filled from the local API at startup and whenever the language changes.
    let DICT = {}
    let FALLBACK = null

    function fill(text, params) {
      if (params === undefined || params === null) return text
      let out = text
      for (const [name, value] of Object.entries(params)) out = out.split(`{${name}}`).join(String(value))
      return out
    }

    function T(key, params) {
      const value = DICT[key] ?? (FALLBACK === null ? undefined : FALLBACK[key])
      if (typeof value === 'string') return fill(value, params)
      return key
    }

    async function loadDictionary(lang) {
      try {
        const response = await fetch(`${API}/locale?lang=${encodeURIComponent(lang)}`)
        const body = await response.json()
        if (body.ok !== true) return false
        DICT = body.dictionary ?? {}
        if (FALLBACK === null && lang !== 'zh') {
          // Fetch Chinese once as the fallback layer so a missing English key
          // degrades to readable Chinese instead of a raw key.
          try {
            const zh = await (await fetch(`${API}/locale?lang=zh`)).json()
            if (zh.ok === true) FALLBACK = zh.dictionary ?? {}
          } catch { /* no fallback available */ }
        }
        return true
      } catch {
        // Report the failure instead of pretending the language changed.
        return false
      }
    }

    // The Settings draft lives outside the component so switching tabs does not
    // silently throw away an unsaved language choice.
    let SETTINGS_DRAFT = null

    // Library filters, kept at module scope so switching tabs and coming back
    // does not silently reset what the user was looking at.
    let SKILL_FILTER = { query: '', category: 'all', source: 'all', onlyRecommended: false, onlyUnavailable: false }
    let WORKFLOW_FILTER = { query: '', source: 'all', group: 'all', onlyRunnable: false }
    let TEMPLATE_FILTER = { query: '', kind: 'all', source: 'all', genre: 'all', tag: 'all', sort: 'updated', page: 0 }

    // The client context, captured in apply() so components can reach services.
    let CLIENT_CTX = null

    /**
     * Ask the operating system for a folder.
     *
     * `uiWorkspace.pickDirectory()` is the desktop app's own directory dialog: it
     * runs in the Electron main process and returns an absolute path. In a plain
     * browser there is no such bridge (the web File System API yields a handle,
     * not a path), so this reports `null` and the caller falls back to the
     * built-in browser.
     */
    async function pickFolderNative() {
      const service = CLIENT_CTX === null
        ? null
        : (typeof CLIENT_CTX.get === 'function' ? CLIENT_CTX.get('uiWorkspace') : CLIENT_CTX.uiWorkspace)
      if (service === undefined || service === null || typeof service.pickDirectory !== 'function') return null
      try {
        const picked = await service.pickDirectory()
        return typeof picked === 'string' && picked.trim() !== '' ? picked.trim() : null
      } catch {
        return null
      }
    }

    // -------------------------------------------------------------------- data

    async function apiGet(query) {
      const response = await fetch(`${API}${query}`, { headers: { accept: 'application/json' } })
      const body = await response.json().catch(() => ({}))
      if (!response.ok || body.ok === false) throw new Error(body.error || T('common.requestFailed', { status: response.status }))
      return body
    }

    async function apiPost(type, payload) {
      const response = await fetch(`${API}/action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type, payload: payload ?? {} }),
      })
      const body = await response.json().catch(() => ({}))
      if (!response.ok || body.ok === false) throw new Error(body.error || T('common.requestFailed', { status: response.status }))
      return body
    }

    /**
     * Stage a picked file with the Host and get back the path it stored.
     *
     * A file dialog gives the page a File object, never a filesystem path; the
     * template reader needs a path. This route is the bridge, and it is deliberately
     * separate from `apiPost` because its body limit is sized for documents.
     */
    async function apiUpload(file) {
      const data = await new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onerror = () => reject(new Error(T('wizard.templateFileUnreadable')))
        reader.onload = () => {
          const result = String(reader.result ?? '')
          const comma = result.indexOf(',')
          resolve(comma >= 0 ? result.slice(comma + 1) : result)
        }
        reader.readAsDataURL(file)
      })
      const response = await fetch(`${API}/upload`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: String(file?.name ?? ''), data }),
      })
      const body = await response.json().catch(() => ({}))
      if (!response.ok || body.ok === false) throw new Error(body.error || T('common.requestFailed', { status: response.status }))
      return body
    }

    const STATUS_TONE = { draft: 'idle', running: 'brand', completed: 'ok', failed: 'error' }

    /** The roles a model can be assigned to, in page order. */
    const MODEL_ROLE_LABELS = [
      { key: 'default', labelKey: 'role.default', hintKey: 'role.defaultHint' },
      { key: 'reviewer', labelKey: 'role.reviewer', hintKey: 'role.reviewerHint' },
      { key: 'judge', labelKey: 'role.judge', hintKey: 'role.judgeHint' },
    ]

    /**
     * Best-effort model family from its id, mirroring the host's notion closely
     * enough to warn about a same-family reviewer. It only feeds a warning: a wrong
     * guess makes the badge noisy, never makes a gate pass.
     */
    function familyOfModel(model) {
      const id = String(model ?? '').toLowerCase()
      if (id === '') return ''
      for (const family of ['deepseek', 'claude', 'gpt', 'gemini', 'qwen', 'glm', 'llama', 'mistral', 'moonshot', 'kimi', 'doubao', 'ernie']) {
        if (id.includes(family)) return family
      }
      return id.split(/[-_/.]/)[0] ?? ''
    }

    function taskStatus(key) { return T(`task.status.${key}`) }
    function stageStatus(key) { return T(`stage.status.${key}`) }

    /** A stage tone: done means "claims finished, not verified yet", hence warn. */
    function stageTone(status) {
      if (status === 'accepted') return 'ok'
      if (status === 'done') return 'warn'
      if (status === 'failed') return 'error'
      if (status === 'escalated') return 'error'
      if (status === 'running') return 'brand'
      return undefined
    }

    /** Local wall-clock time; the Host stores UTC, so never slice the ISO text. */
    function fmtTime(iso) {
      if (typeof iso !== 'string' || iso === '') return ''
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return String(iso).slice(0, 16).replace('T', ' ')
      const pad = value => String(value).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    // ------------------------------------------------------------------ styles

    const CSS = `
      /* 基础排版：以 14px 为正文基准，行距放宽，数字用等宽数字以便对齐 */
      .rw-root { display: flex; flex-direction: column; height: 100%; min-height: 0; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base); font-size: 14px; line-height: 1.55; -webkit-font-smoothing: antialiased; }
      .rw-header { display: flex; align-items: flex-start; gap: 14px; padding: 18px 22px 12px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
      .rw-title { font-size: 19px; font-weight: 650; line-height: 26px; letter-spacing: 0.01em; }
      .rw-subtitle { font-size: 13px; color: var(--dsw-alias-label-secondary); margin-top: 3px; line-height: 1.5; }
      .rw-spacer { flex: 1; }

      /* 页签：选中态用底部品牌色条，比只换背景更容易一眼看出当前在哪 */
      .rw-tabs { display: flex; gap: 8px; padding: 12px 22px 0; flex-wrap: wrap; border-bottom: 1px solid var(--dsw-alias-border-l1); }
      .rw-tab { border: 1px solid transparent; border-bottom: none; background: transparent; color: var(--dsw-alias-label-secondary); padding: 8px 15px; border-radius: 9px 9px 0 0; cursor: pointer; font-size: 14px; font-weight: 500; line-height: 20px; margin-bottom: -1px; transition: color 0.15s, background 0.15s; }
      .rw-tab:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); }
      .rw-tab[data-active="1"] { background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l1); border-bottom: 2px solid var(--dsw-alias-brand-primary); font-weight: 600; }
      .rw-body { flex: 1; min-height: 0; overflow: auto; padding: 16px 22px 32px; }
      .rw-toolbar { display: flex; align-items: center; gap: 10px; margin-bottom: 14px; flex-wrap: wrap; }

      /* 按钮：加高度、加字重、补悬停与焦点反馈，尺寸够大好点 */
      .rw-btn { display: inline-flex; align-items: center; justify-content: center; gap: 7px; min-height: 34px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); padding: 7px 14px; border-radius: 9px; font-size: 14px; font-weight: 500; line-height: 20px; cursor: pointer; font-family: inherit; transition: background 0.15s, border-color 0.15s, box-shadow 0.15s, transform 0.05s; }
      .rw-btn:hover:not(:disabled) { border-color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-bg-layer-2); }
      .rw-btn:active:not(:disabled) { transform: translateY(1px); }
      .rw-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
      .rw-btn:disabled { opacity: 0.5; cursor: not-allowed; }
      .rw-btn[data-kind="primary"] { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-base); font-weight: 600; box-shadow: 0 1px 2px rgba(0,0,0,0.14); }
      .rw-btn[data-kind="primary"]:hover:not(:disabled) { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); filter: brightness(1.08); }
      .rw-btn[data-kind="danger"] { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); font-weight: 600; }
      .rw-btn[data-kind="danger"]:hover:not(:disabled) { border-color: var(--dsw-alias-state-error-primary); background: var(--dsw-alias-bg-layer-2); }
      .rw-btn[data-kind="ghost"] { background: transparent; border-color: transparent; color: var(--dsw-alias-label-primary); }
      .rw-btn[data-kind="ghost"]:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); border-color: var(--dsw-alias-border-l1); }
      .rw-btn[data-size="sm"] { min-height: 28px; padding: 4px 11px; font-size: 13px; line-height: 18px; border-radius: 8px; font-weight: 500; }

      .rw-card { border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); border-radius: 12px; padding: 14px 16px; }
      .rw-card + .rw-card { margin-top: 12px; }
      .rw-section { font-size: 13.5px; font-weight: 650; color: var(--dsw-alias-label-primary); margin: 20px 0 10px; letter-spacing: 0.02em; padding-left: 9px; border-left: 3px solid var(--dsw-alias-brand-primary); line-height: 1.4; }
      .rw-section:first-child { margin-top: 0; }

      .rw-input, .rw-textarea, .rw-select { width: 100%; box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); border-radius: 9px; padding: 8px 11px; font-size: 14px; font-family: inherit; line-height: 20px; min-height: 36px; transition: border-color 0.15s, box-shadow 0.15s; }
      .rw-input::placeholder, .rw-textarea::placeholder { color: var(--dsw-alias-label-secondary); opacity: 0.85; }
      .rw-input:focus, .rw-textarea:focus, .rw-select:focus { outline: none; border-color: var(--dsw-alias-brand-primary); box-shadow: 0 0 0 1px var(--dsw-alias-brand-primary); }
      .rw-textarea { min-height: 96px; resize: vertical; line-height: 1.6; }
      .rw-textarea[data-mono="1"] { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 13px; }
      .rw-field { display: flex; flex-direction: column; gap: 6px; margin-bottom: 12px; }
      .rw-label { font-size: 13px; font-weight: 500; color: var(--dsw-alias-label-secondary); }
      .rw-hint { font-size: 12.5px; color: var(--dsw-alias-label-secondary); opacity: 0.92; line-height: 1.6; }

      /* 标签：字号上调并把字重提到 600，颜色是靠边框与文字同时表达 */
      .rw-tag { display: inline-flex; align-items: center; gap: 5px; border-radius: 999px; padding: 2px 10px; font-size: 12px; font-weight: 600; line-height: 19px; border: 1px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2); white-space: nowrap; }
      .rw-tag[data-tone="brand"] { color: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); background: transparent; }
      .rw-tag[data-tone="ok"] { color: var(--dsw-alias-state-success-primary); border-color: var(--dsw-alias-state-success-primary); background: transparent; }
      .rw-tag[data-tone="warn"] { color: var(--dsw-alias-state-warn-primary); border-color: var(--dsw-alias-state-warn-primary); background: transparent; }
      .rw-tag[data-tone="error"] { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); background: transparent; }

      /* 表格：斑马纹 + 更大行距，长表更容易横向对齐着看 */
      .rw-table { width: 100%; border-collapse: collapse; font-size: 14px; table-layout: fixed; }
      .rw-table td, .rw-table th { overflow-wrap: anywhere; }
      .rw-cell-clip { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .rw-table th { text-align: left; font-weight: 600; font-size: 13px; color: var(--dsw-alias-label-secondary); padding: 10px; border-bottom: 1px solid var(--dsw-alias-border-l2); white-space: nowrap; letter-spacing: 0.02em; }
      .rw-table td { padding: 11px 10px; border-bottom: 1px solid var(--dsw-alias-border-l1); vertical-align: middle; }
      .rw-table tbody tr:nth-child(even) { background: var(--dsw-alias-bg-layer-1); }
      .rw-table tbody tr:hover { background: var(--dsw-alias-bg-layer-2); }
      .rw-table tbody tr:last-child td { border-bottom: none; }
      .rw-table tr[data-clickable="1"] { cursor: pointer; }

      .rw-name { font-weight: 600; }
      .rw-muted { color: var(--dsw-alias-label-secondary); }
      .rw-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px; font-variant-numeric: tabular-nums; }
      .rw-progress { height: 6px; border-radius: 3px; background: var(--dsw-alias-bg-layer-2); overflow: hidden; min-width: 72px; }
      .rw-progress > i { display: block; height: 100%; background: var(--dsw-alias-brand-primary); }
      .rw-row { display: flex; align-items: center; gap: 9px; }
      .rw-col { display: flex; flex-direction: column; gap: 9px; }
      .rw-grid { display: grid; gap: 12px; }
      .rw-row input[type="checkbox"], .rw-check input[type="checkbox"] { width: 15px; height: 15px; accent-color: var(--dsw-alias-brand-primary); flex: none; cursor: pointer; }

      .rw-modal-backdrop { position: fixed; inset: 0; background: rgba(0,0,0,0.4); display: flex; align-items: center; justify-content: center; z-index: 60; padding: 24px; }
      .rw-modal { background: var(--dsw-alias-bg-overlay); border: 1px solid var(--dsw-alias-border-l2); border-radius: 14px; box-shadow: 0 24px 60px rgba(0,0,0,0.3); display: flex; flex-direction: column; max-height: calc(100vh - 64px); width: min(880px, calc(100vw - 48px)); }
      .rw-modal-head { padding: 16px 20px 12px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
      .rw-modal-body { padding: 16px 20px; overflow: auto; }
      .rw-modal-foot { padding: 12px 20px 16px; border-top: 1px solid var(--dsw-alias-border-l1); display: flex; gap: 10px; justify-content: flex-end; flex-wrap: wrap; }

      /* ---- guided tour (coach marks) ---- */
      /* A spotlight over the real panel, not a slide deck: one short sentence per
         step, placed next to the control it is talking about. Steps whose control
         cannot be on screen at the same time (the wizard is itself a modal) show a
         small diagram instead, so the tour never becomes a wall of text. */
      /* Fixed, not absolute: the spotlight is measured in viewport coordinates, and the
         wizard it must point into is itself a fixed overlay. Anchoring the dim to a
         positioned ancestor would put the hole somewhere other than the target. */
      .rw-tour { position: fixed; inset: 0; z-index: 90; display: block; }
      .rw-tour-dim { position: absolute; border-radius: 10px; border: 2px solid var(--dsw-alias-brand-primary); box-shadow: 0 0 0 9999px rgba(0,0,0,0.55); pointer-events: none; transition: left .16s ease, top .16s ease, width .16s ease, height .16s ease; }
      .rw-tour-dim.is-solid { inset: 0; border: 0; border-radius: 0; box-shadow: none; background: rgba(0,0,0,0.55); }
      .rw-tour-callout { position: absolute; display: flex; flex-direction: column; gap: 8px; padding: 14px 15px 12px; border-radius: 12px; background: var(--dsw-alias-bg-overlay); border: 1px solid var(--dsw-alias-border-l2); box-shadow: 0 18px 44px rgba(0,0,0,0.32); max-height: calc(100% - 20px); overflow: auto; overscroll-behavior: contain; }
      .rw-tour-callout.is-centred { position: relative; width: min(420px, 92%); margin: auto; top: auto; left: auto; }
      .rw-tour.is-docked .rw-tour-callout { position: absolute; left: 10px; right: 10px; bottom: 10px; top: auto; width: auto; }
      .rw-tour.is-sheet .rw-tour-callout { position: absolute; inset: 10px; width: auto; height: auto; }
      .rw-tour.is-sheet .rw-tour-hint, .rw-tour.is-sheet .rw-tour-dots { display: none; }
      .rw-tour:has(.is-centred) { display: flex; align-items: center; justify-content: center; }
      .rw-tour-head { display: flex; align-items: center; gap: 8px; }
      .rw-tour-step { font-size: 12px; font-weight: 650; color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1); border-radius: 999px; padding: 1px 8px; flex: none; }
      .rw-tour-title { font-size: 15px; font-weight: 650; flex: 1; min-width: 0; }
      .rw-tour-close { appearance: none; border: 0; background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; padding: 3px 7px; border-radius: 7px; font-size: 15px; line-height: 1; flex: none; }
      .rw-tour-close:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
      .rw-tour-line { margin: 0; font-size: 14px; line-height: 1.6; color: var(--dsw-alias-label-primary); }
      .rw-tour-hint { margin: 0; font-size: 12.5px; line-height: 1.55; color: var(--dsw-alias-label-secondary); }
      .rw-tour-dots { display: flex; gap: 5px; align-items: center; justify-content: center; padding: 2px 0; flex-wrap: wrap; }
      .rw-tour-dot { appearance: none; width: 7px; height: 7px; padding: 0; border: 0; border-radius: 999px; background: var(--dsw-alias-border-l2); cursor: pointer; }
      .rw-tour-dot.is-done { background: var(--dsw-alias-brand-primary); opacity: .45; }
      .rw-tour-dot.is-active { background: var(--dsw-alias-brand-primary); width: 18px; opacity: 1; }
      .rw-tour-actions { display: flex; align-items: center; gap: 6px; margin-top: 2px; }

      .rw-stage-rail { display: flex; gap: 0; overflow-x: auto; padding: 4px 2px 12px; }
      .rw-stage { position: relative; min-width: 210px; max-width: 240px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); border-radius: 11px; padding: 12px 14px; margin-right: 28px; cursor: pointer; transition: border-color 0.15s, box-shadow 0.15s; }
      .rw-stage:hover { border-color: var(--dsw-alias-border-l2); }
      .rw-stage:after { content: ""; position: absolute; right: -28px; top: 28px; width: 28px; height: 2px; background: var(--dsw-alias-border-l2); }
      .rw-stage:last-child:after { display: none; }
      .rw-stage[data-active="1"] { border-color: var(--dsw-alias-brand-primary); box-shadow: 0 0 0 1px var(--dsw-alias-brand-primary) inset; }
      .rw-stage[data-status="done"] { border-color: var(--dsw-alias-state-success-primary); }
      .rw-stage[data-status="failed"] { border-color: var(--dsw-alias-state-error-primary); }
      .rw-stage[data-status="running"] { border-color: var(--dsw-alias-brand-primary); }
      .rw-stage[data-status="escalated"] { border-color: var(--dsw-alias-state-error-primary); border-style: dashed; }
      .rw-stage-idx { font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
      /* The canvas is RECESSED and the cards are raised: a raised card on a raised
         canvas gives the eye no edge to follow, which is why the outlines read as
         invisible. Base underneath, layer-1 on top, plus a shadow for depth. */
      .rw-flow-canvas { position: relative; border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; background: var(--dsw-alias-bg-base); overflow: auto; padding: 12px; }
      .rw-flow-card {
        position: absolute;
        box-sizing: border-box;
        border: 1.5px solid var(--dsw-alias-border-l2);
        background: var(--dsw-alias-bg-layer-1);
        border-radius: 10px;
        padding: 10px 12px;
        cursor: pointer;
        overflow: hidden;
        box-shadow: 0 1px 3px rgba(15, 23, 42, 0.14), 0 1px 1px rgba(15, 23, 42, 0.08);
        transition: border-color 0.15s, box-shadow 0.15s;
      }
      .rw-flow-card:hover { border-color: var(--dsw-alias-brand-primary); box-shadow: 0 4px 14px rgba(15, 23, 42, 0.18); }
      .rw-flow-card[data-active="1"] { border-color: var(--dsw-alias-brand-primary); box-shadow: 0 0 0 2px var(--dsw-alias-brand-primary), 0 4px 14px rgba(15, 23, 42, 0.18); }
      /* A three-pixel status stripe on the left edge: readable without depending on
         colour alone, and it survives the card being selected. */
      .rw-flow-card[data-status="running"] { border-left: 3px solid var(--dsw-alias-brand-primary); }
      .rw-flow-card[data-status="completed"] { border-left: 3px solid var(--dsw-alias-state-success-primary); }
      .rw-flow-card[data-status="failed"] { border-left: 3px solid var(--dsw-alias-state-error-primary); }
      .rw-flow-card[data-status="draft"] { border-left: 3px solid var(--dsw-alias-state-idle-primary); }

      /* 提示条：左侧加 3px 色条，颜色不只靠文字 */
      .rw-banner { border-radius: 10px; padding: 10px 13px; font-size: 13.5px; line-height: 1.6; border: 1px solid; border-left-width: 3px; }
      .rw-banner[data-tone="ok"] { color: var(--dsw-alias-state-success-primary); border-color: var(--dsw-alias-state-success-primary); background: transparent; }
      .rw-banner[data-tone="warn"] { color: var(--dsw-alias-state-warn-primary); border-color: var(--dsw-alias-state-warn-primary); background: transparent; }
      .rw-banner[data-tone="error"] { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); background: transparent; }
      .rw-banner[data-tone="info"] { color: var(--dsw-alias-label-secondary); border-color: var(--dsw-alias-border-l1); }

      .rw-check { display: flex; gap: 10px; align-items: flex-start; padding: 8px 0; border-bottom: 1px dashed var(--dsw-alias-border-l1); }
      .rw-check:last-child { border-bottom: none; }
      /* 开关：滑道 + 滑块，状态另外用文字写一遍，不只靠颜色 */
      .rw-switch { display: inline-flex; align-items: center; gap: 9px; min-height: 34px; padding: 5px 13px 5px 6px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font-size: 13.5px; font-family: inherit; line-height: 20px; cursor: pointer; transition: border-color 0.15s, background 0.15s, color 0.15s; }
      .rw-switch:hover:not(:disabled) { border-color: var(--dsw-alias-brand-primary); }
      .rw-switch:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
      .rw-switch:disabled { opacity: 0.6; cursor: not-allowed; }
      .rw-switch[data-on="1"] { border-color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
      .rw-switch-track { position: relative; display: block; width: 34px; height: 18px; border-radius: 999px; background: var(--dsw-alias-border-l2); flex: none; transition: background 0.15s; }
      .rw-switch[data-on="1"] .rw-switch-track { background: var(--dsw-alias-brand-primary); }
      .rw-switch-knob { position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 50%; background: var(--dsw-alias-bg-base); box-shadow: 0 1px 2px rgba(0,0,0,0.28); transition: transform 0.15s ease; }
      .rw-switch[data-on="1"] .rw-switch-knob { transform: translateX(16px); }
      .rw-switch-text { white-space: nowrap; }
      .rw-dot { width: 9px; height: 9px; border-radius: 50%; margin-top: 7px; flex: none; }
      .rw-dot[data-s="pass"] { background: var(--dsw-alias-state-success-primary); }
      .rw-dot[data-s="warn"] { background: var(--dsw-alias-state-warn-primary); }
      .rw-dot[data-s="fail"] { background: var(--dsw-alias-state-error-primary); }
      .rw-empty { border: 1px dashed var(--dsw-alias-border-l2); border-radius: 12px; padding: 38px 22px; text-align: center; color: var(--dsw-alias-label-secondary); font-size: 14px; }
      .rw-chip { display: inline-flex; align-items: center; gap: 7px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); border-radius: 9px; padding: 5px 11px; font-size: 13px; cursor: pointer; transition: border-color 0.15s, background 0.15s; }
      .rw-chip:hover { border-color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-bg-layer-2); }
      .rw-chip[data-on="1"] { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); font-weight: 600; }
      .rw-scroll { max-height: 260px; overflow: auto; }
      .rw-toast { position: fixed; right: 24px; bottom: 24px; z-index: 80; border-radius: 11px; padding: 11px 15px; font-size: 14px; line-height: 1.5; box-shadow: 0 10px 30px rgba(0,0,0,0.22); background: var(--dsw-alias-bg-overlay); border: 1px solid var(--dsw-alias-border-l2); max-width: 440px; }
      .rw-toast[data-tone="error"] { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }
      .rw-split { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 12px; }
      /* Debugging pane: the document reads like a page, the review column like a list. */
      .rw-doc { background: var(--dsw-alias-bg-base); border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; padding: 14px 16px; max-height: 62vh; overflow: auto; line-height: 1.75; }
      .rw-doc-h1 { font-size: 19px; font-weight: 650; margin: 14px 0 8px; }
      .rw-doc-h2 { font-size: 16.5px; font-weight: 620; margin: 13px 0 7px; }
      .rw-doc-h3 { font-size: 15px; font-weight: 600; margin: 11px 0 6px; }
      .rw-doc-p { margin: 0 0 9px; }
      .rw-doc-li { margin: 0 0 6px; padding-left: 14px; position: relative; }
      .rw-doc-li:before { content: "·"; position: absolute; left: 2px; }
      .rw-doc-img { margin: 8px 0 12px; padding: 8px 10px; border: 1px dashed var(--dsw-alias-border-l2); border-radius: 8px; color: var(--dsw-alias-label-secondary); font-size: 12.5px; }
      .rw-doc-img img { border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); }
      .rw-doc-img[data-marked="1"] img { outline: 2px solid var(--dsw-alias-state-warn-primary); outline-offset: 2px; }
      .rw-doc-table { border-collapse: collapse; width: 100%; margin: 8px 0 12px; font-size: 13px; }
      .rw-doc-table td { border: 1px solid var(--dsw-alias-border-l1); padding: 5px 7px; vertical-align: top; }
      .rw-doc-table tr:first-child td { background: var(--dsw-alias-bg-layer-2); font-weight: 600; }
      .rw-doc-block { position: relative; }
      .rw-doc-block[data-marked="1"] { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 16%, transparent); border-radius: 4px; }
         places a kind covers. color-mix(in srgb, …) is used deliberately: the oklab form
         places a kind covers. color-mix in srgb is used deliberately: the oklab form
         does not compute in this Chromium and painted nothing at all. */
      .rw-mark { border-radius: 2px; cursor: pointer; padding: 0 1px; box-decoration-break: clone; -webkit-box-decoration-break: clone; }
      .rw-mark[data-kind="info-error"] { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 26%, transparent); text-decoration: underline; text-decoration-color: var(--dsw-alias-state-error-primary); text-decoration-thickness: 2px; }
      .rw-mark[data-kind="needs-work"] { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 28%, transparent); text-decoration: underline; text-decoration-color: var(--dsw-alias-state-warn-primary); text-decoration-thickness: 2px; }
      .rw-mark[data-kind="delete"] { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 16%, transparent); text-decoration: line-through; text-decoration-color: var(--dsw-alias-state-error-primary); }
      .rw-mark[data-kind="format"] { background: color-mix(in srgb, var(--dsw-alias-label-secondary) 20%, transparent); }
      .rw-mark[data-kind="table"] { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, transparent); text-decoration: underline; text-decoration-color: var(--dsw-alias-brand-primary); }
      .rw-mark[data-kind="image"] { background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 24%, transparent); text-decoration: underline; text-decoration-color: var(--dsw-alias-state-success-primary); }
      .rw-mark[data-kind="missing"] { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 16%, transparent); text-decoration: underline dashed; text-decoration-color: var(--dsw-alias-state-warn-primary); }
      .rw-mark[data-kind="other"] { background: color-mix(in srgb, var(--dsw-alias-label-secondary) 14%, transparent); }
      /* The selected mark keeps its own colour and gains an outline, so the eye finds it
         without losing what it means. */
      .rw-mark[data-selected="1"] { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
      /* The marking popup floats at the selection, like the reference pane: a toolbar at the
         top of the page makes the user look away from the text they just selected. */
      /* The run feed: one line per event, detail folded until asked for. */
      .rw-feed { max-height: 58vh; overflow: auto; border: 1px solid var(--dsw-alias-border-l1); border-radius: 9px; background: var(--dsw-alias-bg-base); padding: 6px 8px; }
      .rw-feed-row { display: flex; gap: 6px; align-items: baseline; flex-wrap: wrap; padding: 3px 2px; border-radius: 6px; font-size: 13px; line-height: 1.5; }
      /* Raw streaming can put thousands of rows here; skip layout for the off-screen ones. */
      .rw-feed-row { content-visibility: auto; contain-intrinsic-size: 0 22px; }
      /* Reasoning folds: the colour and the caret say so without a legend. */
      .rw-feed-row[data-folded="1"] { background: color-mix(in srgb, var(--dsw-alias-label-secondary) 8%, transparent); border-radius: 6px; }
      .rw-feed-row[data-folded="1"]:hover { background: color-mix(in srgb, var(--dsw-alias-label-secondary) 14%, transparent); }
      .rw-feed-row:hover { background: var(--dsw-alias-bg-layer-2); }
      .rw-feed-row[data-level="error"] .rw-feed-title { color: var(--dsw-alias-state-error-primary); }
      .rw-feed-row[data-level="ok"] .rw-feed-title { color: var(--dsw-alias-state-success-primary); }
      .rw-feed-row[data-level="warn"] .rw-feed-title { color: var(--dsw-alias-state-warn-primary); }
      .rw-feed-row[data-level="muted"] .rw-feed-title { color: var(--dsw-alias-label-secondary); }
      .rw-feed-time { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11.5px; color: var(--dsw-alias-label-secondary); flex: 0 0 auto; }
      .rw-feed-caret { color: var(--dsw-alias-label-secondary); flex: 0 0 auto; width: 12px; }
      .rw-feed-title { flex: 1 1 240px; min-width: 0; overflow-wrap: anywhere; }
      .rw-feed-detail { flex: 1 1 100%; margin: 2px 0 4px 30px; padding: 6px 8px; border-left: 2px solid var(--dsw-alias-border-l2); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--dsw-alias-label-secondary); max-height: 240px; overflow: auto; }      /* 叙述块：当对话正文读，不当等宽日志读 */
      .rw-feed-prose { padding: 4px 2px 6px; font-size: 13.5px; line-height: 1.62; color: var(--dsw-alias-label-primary); }
      .rw-feed-prose-text { overflow-wrap: anywhere; }
      /* 叙述里的 Markdown：标题、列表、表格、代码、链接都按可读的版式呈现 */
      .rw-md { overflow-wrap: anywhere; }
      .rw-md > :first-child { margin-top: 0; }
      .rw-md > :last-child { margin-bottom: 0; }
      .rw-md-p { margin: 0 0 8px; }
      .rw-md-h { font-weight: 650; line-height: 1.4; margin: 12px 0 6px; color: var(--dsw-alias-label-primary); }
      .rw-md-h1 { font-size: 16px; }
      .rw-md-h2 { font-size: 15px; }
      .rw-md-h3 { font-size: 14px; }
      .rw-md-h4 { font-size: 13.5px; }
      .rw-md-list { margin: 0 0 8px; padding-left: 20px; }
      .rw-md-list .rw-md-list { margin: 3px 0 0; }
      .rw-md-li { margin: 2px 0; line-height: 1.6; }
      .rw-md-li-text { white-space: normal; }
      .rw-md-code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; padding: 1px 4px; border-radius: 4px; background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1); word-break: break-word; }
      .rw-md-pre { margin: 6px 0 10px; padding: 8px 10px; border-radius: 8px; background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1); overflow-x: auto; max-height: 240px; }
      .rw-md-pre .rw-md-codeblock { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; line-height: 1.55; white-space: pre; border: 0; background: transparent; padding: 0; }
      .rw-md-quote { margin: 6px 0 10px; padding: 2px 0 2px 10px; border-left: 3px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary); }
      .rw-md-quote .rw-md-p { margin-bottom: 4px; }
      .rw-md-hr { border: 0; border-top: 1px solid var(--dsw-alias-border-l1); margin: 10px 0; }
      .rw-md-link { color: var(--dsw-alias-brand-primary); text-decoration: underline; word-break: break-all; }
      .rw-md-filelink { border-bottom: 1px dashed var(--dsw-alias-border-l2); word-break: break-all; }
      .rw-md-strong { font-weight: 650; }
      /* 表格：表头深色底、斑马纹、细边框；窄栏放不下时横向滚动，不挤压成一条线 */
      .rw-md-tablewrap { margin: 6px 0 10px; max-width: 100%; overflow-x: auto; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-base); }
      .rw-md-table { border-collapse: collapse; width: 100%; font-size: 12.5px; line-height: 1.55; }
      .rw-md-th { background: var(--dsw-alias-bg-layer-2); padding: 6px 9px; font-weight: 600; text-align: left; border-bottom: 1px solid var(--dsw-alias-border-l2); white-space: nowrap; color: var(--dsw-alias-label-primary); }
      .rw-md-td { padding: 6px 9px; border-bottom: 1px solid var(--dsw-alias-border-l1); vertical-align: top; }
      .rw-md-tr:nth-child(even) { background: color-mix(in srgb, var(--dsw-alias-label-secondary) 5%, transparent); }
      .rw-md-table tbody tr:last-child .rw-md-td { border-bottom: none; }
      .rw-md-br { line-height: 1; }
      /* 长叙述折叠：保留整份 Markdown 结构，只按高度收起并渐隐底部；点「展开」看全 */
      .rw-feed-prose-text .rw-md[data-clamped="1"] { max-height: 20em; overflow: hidden; -webkit-mask-image: linear-gradient(to bottom, #000 calc(100% - 44px), transparent); mask-image: linear-gradient(to bottom, #000 calc(100% - 44px), transparent); }
      .rw-feed-more { margin-top: 2px; padding: 0; border: 0; background: transparent; color: var(--dsw-alias-brand-primary); font-size: 12.5px; font-family: inherit; line-height: 1.4; cursor: pointer; }
      .rw-feed-more:hover { text-decoration: underline; }
      .rw-feed-row[data-open="1"] { background: var(--dsw-alias-bg-layer-1); }
      .rw-feed-row[data-kind="thought"], .rw-feed-row[data-kind="tools"], .rw-feed-row[data-kind="noise"] { font-size: 12.5px; }
      .rw-markbar { position: fixed; z-index: 70; transform: translate(-50%, -100%); width: 300px; display: flex; flex-direction: column; gap: 8px; padding: 10px 11px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 11px; background: var(--dsw-alias-bg-overlay); box-shadow: 0 10px 30px rgba(15, 23, 42, 0.28); }
      .rw-markbar-title { font-size: 13px; font-weight: 650; }
      .rw-markbar-quote { font-size: 12.5px; line-height: 1.45; color: var(--dsw-alias-label-secondary); max-height: 54px; overflow: hidden; border-left: 2px solid var(--dsw-alias-border-l2); padding-left: 8px; }
      .rw-markbar-cats { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; }
      .rw-markbar-cat { appearance: none; font: inherit; font-size: 12.5px; text-align: left; padding: 5px 7px; border-radius: 7px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); cursor: pointer; display: flex; gap: 6px; align-items: center; }
      .rw-markbar-cat:hover { border-color: var(--dsw-alias-brand-primary); }
      .rw-markbar-cat[data-active="1"] { border-color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent); }
      .rw-markbar-swatch { width: 12px; height: 12px; border-radius: 3px; flex: 0 0 auto; }
      .rw-markbar-row { display: flex; gap: 6px; justify-content: flex-end; flex-wrap: wrap; }
      .rw-mark-row { border: 1px solid var(--dsw-alias-border-l1); border-radius: 9px; padding: 8px 10px; cursor: pointer; }
      .rw-mark-row[data-active="1"] { border-color: var(--dsw-alias-brand-primary); box-shadow: 0 0 0 1px var(--dsw-alias-brand-primary) inset; }
      .rw-mark-row[data-status="resolved"] { opacity: 0.62; }
      /* A block revealed from the review column keeps an outline long enough to find. */
      .rw-doc-block[data-revealed="1"] { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; border-radius: 4px; }
      .rw-kv { display: grid; grid-template-columns: 170px minmax(0, 1fr); gap: 10px 14px; align-items: start; }
      .rw-kv > .rw-label { padding-top: 3px; }
      @media (max-width: 1020px) { .rw-split { grid-template-columns: minmax(0, 1fr); } .rw-kv { grid-template-columns: minmax(0, 1fr); } }
    `

    // ---------------------------------------------------------------- primitives

    function Style() {
      return h('style', { dangerouslySetInnerHTML: { __html: CSS } })
    }

    function Btn({ children, onClick, kind, size, disabled, title, type }) {
      return h('button', {
        className: 'rw-btn',
        type: type ?? 'button',
        'data-kind': kind,
        'data-size': size,
        disabled: disabled === true,
        title,
        onClick: disabled === true ? undefined : onClick,
      }, children)
    }

    function Tag({ children, tone, title }) {
      return h('span', { className: 'rw-tag', 'data-tone': tone, title }, children)
    }

    /**
     * An on/off control for a yes-or-no question.
     *
     * A checkbox would do the same job, but these answers are decisions ("search
     * patents this round?"), and a switch states the current setting as text beside
     * the knob instead of leaving the meaning to whether a small box is ticked.
     */
    function Switch({ checked, onChange, label, id, disabled }) {
      const on = checked === true
      return h('button', {
        type: 'button',
        role: 'switch',
        id,
        'aria-checked': on ? 'true' : 'false',
        className: 'rw-switch',
        'data-on': on ? '1' : '0',
        disabled: disabled === true,
        onClick: disabled === true ? undefined : () => onChange(on !== true),
      },
      h('span', { className: 'rw-switch-track', 'aria-hidden': 'true' }, h('span', { className: 'rw-switch-knob' })),
      h('span', { className: 'rw-switch-text' }, label))
    }

    function Dot({ status }) {
      return h('span', { className: 'rw-dot', 'data-s': status })
    }

    function Progress({ done, total }) {
      const ratio = total <= 0 ? 0 : Math.max(0, Math.min(100, Math.round((done / total) * 100)))
      return h('span', { className: 'rw-progress', style: { width: 86 }, title: `${done}/${total}` },
        h('i', { style: { width: `${ratio}%` } }))
    }

    function Field({ label, hint, children, id }) {
      return h('div', { className: 'rw-field' },
        label === undefined ? null : h('span', { className: 'rw-label', id }, label),
        children,
        hint === undefined ? null : h('span', { className: 'rw-hint' }, hint))
    }

    function Modal({ title, subtitle, children, footer, onClose, width }) {
      const onKeyDown = useCallback(event => {
        if (event.key === 'Escape') onClose()
      }, [onClose])
      useEffect(() => {
        document.addEventListener('keydown', onKeyDown)
        return () => document.removeEventListener('keydown', onKeyDown)
      }, [onKeyDown])
      return h('div', {
        className: 'rw-modal-backdrop',
        role: 'presentation',
        onMouseDown: event => { if (event.target === event.currentTarget) onClose() },
      },
      h('div', { className: 'rw-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': typeof title === 'string' ? title : undefined, style: width === undefined ? undefined : { width } },
        h('div', { className: 'rw-modal-head' },
          h('div', { className: 'rw-title' }, title),
          subtitle === undefined ? null : h('div', { className: 'rw-subtitle' }, subtitle)),
        h('div', { className: 'rw-modal-body' }, children),
        footer === undefined ? null : h('div', { className: 'rw-modal-foot' }, footer)))
    }

    function Empty({ title, hint, action }) {
      return h('div', { className: 'rw-empty' },
        h('div', { className: 'rw-name', style: { marginBottom: 4 } }, title),
        hint === undefined ? null : h('div', null, hint),
        action === undefined ? null : h('div', { style: { marginTop: 12, display: 'flex', justifyContent: 'center' } }, action))
    }

    function Spinner() {
      return h('span', { className: 'rw-hint' }, T('common.loading'))
    }

    function Toast({ toast }) {
      if (toast === null) return null
      return h('div', { className: 'rw-toast', 'data-tone': toast.tone, role: 'status', 'aria-live': 'polite' }, toast.text)
    }

    // ------------------------------------------------------------------ task tree

    function buildTree(tasks) {
      const byId = new Map(tasks.map(task => [task.id, task]))
      const childrenOf = new Map()
      const roots = []
      for (const task of tasks) {
        if (task.parentId !== null && task.parentId !== undefined && byId.has(task.parentId)) {
          const list = childrenOf.get(task.parentId) ?? []
          list.push(task)
          childrenOf.set(task.parentId, list)
        } else {
          roots.push(task)
        }
      }
      return { byId, childrenOf, roots }
    }

    function flattenTree(tree, id, depth, out) {
      out.push({ task: tree.byId.get(id), depth })
      for (const child of tree.childrenOf.get(id) ?? []) flattenTree(tree, child.id, depth + 1, out)
      return out
    }

    function layoutTree(tree) {
      const positions = new Map()
      let leaf = 0
      const place = (id, depth) => {
        const children = tree.childrenOf.get(id) ?? []
        let y
        if (children.length === 0) {
          y = leaf
          leaf += 1
        } else {
          const ys = children.map(child => place(child.id, depth + 1))
          y = (Math.min(...ys) + Math.max(...ys)) / 2
        }
        positions.set(id, { x: depth, y })
        return y
      }
      for (const root of tree.roots) place(root.id, 0)
      return { positions, rows: Math.max(1, leaf) }
    }

    // One set of numbers drives both the card box and the connector geometry.
    //
    // These used to disagree — the layout assumed a 232px card while the stylesheet
    // drew 248px — so the connector started 20px inside the card it was leaving and
    // the visible run was a stub hidden under the arrow head. The card's own width and
    // height are now applied inline from these constants, so CSS cannot drift away
    // from them again.
    const FLOW_CARD_W = 248
    const FLOW_CARD_H = 90
    const FLOW_GAP_X = 104
    const FLOW_GAP_Y = 56
    const FLOW_PAD = 18
    const FLOW_STUB = 6
    const FLOW_PITCH_X = FLOW_CARD_W + FLOW_GAP_X
    const FLOW_PITCH_Y = FLOW_CARD_H + FLOW_GAP_Y

    function TaskFlow({ tasks, activeId, onOpen, selectable, selected, onToggleSelect }) {
      const tree = useMemo(() => buildTree(tasks), [tasks])
      const layout = useMemo(() => layoutTree(tree), [tree])
      const nodes = [...layout.positions.entries()]
      const maxX = Math.max(0, ...nodes.map(([, p]) => p.x))
      const maxY = Math.max(0, ...nodes.map(([, p]) => p.y))
      // Size from the far card edge, not from a column count: a centered parent sits
      // at a fractional y, so counting rows would clip the lowest card.
      const width = Math.max(320, maxX * FLOW_PITCH_X + FLOW_PAD * 2 + FLOW_CARD_W)
      const height = Math.max(FLOW_CARD_H + FLOW_PAD * 2, maxY * FLOW_PITCH_Y + FLOW_PAD * 2 + FLOW_CARD_H)
      const cardLeft = pos => pos.x * FLOW_PITCH_X + FLOW_PAD
      const cardTop = pos => pos.y * FLOW_PITCH_Y + FLOW_PAD
      const edges = []
      for (const [id, pos] of nodes) {
        for (const child of tree.childrenOf.get(id) ?? []) {
          const childPos = layout.positions.get(child.id)
          if (childPos === undefined) continue
          // Start past the card's right edge and stop before the child's left edge, so
          // the whole run stays visible instead of hiding beneath either card.
          const x1 = cardLeft(pos) + FLOW_CARD_W + FLOW_STUB
          const y1 = cardTop(pos) + FLOW_CARD_H / 2
          const x2 = cardLeft(childPos) - FLOW_STUB
          const y2 = cardTop(childPos) + FLOW_CARD_H / 2
          const mid = (x1 + x2) / 2
          edges.push({ id: `${id}-${child.id}`, d: `M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}` })
        }
      }
      return h('div', { className: 'rw-flow-canvas', style: { width: '100%', minHeight: height + FLOW_PAD * 2 } },
        h('div', { style: { position: 'relative', width, height } },
          h('svg', { width, height, style: { position: 'absolute', inset: 0, pointerEvents: 'none' } },
            edges.map(edge => h('path', {
              key: edge.id,
              // A class of its own: the arrow marker is also a <path>, so anything
              // selecting connectors by tag would count it too.
              className: 'rw-flow-edge',
              'data-edge': edge.id,
              d: edge.d,
              fill: 'none',
              // order-l2 on the recessed canvas was too faint to see at 20px long;
              // label-secondary is a readable grey in both themes.
              stroke: 'var(--dsw-alias-label-secondary)',
              strokeWidth: 1.6,
              markerEnd: 'url(#rw-arrow)',
            })),
            h('defs', null, h('marker', {
              id: 'rw-arrow', viewBox: '0 0 8 8', refX: 6, refY: 4,
              markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse',
            }, h('path', { d: 'M 0 0 L 8 4 L 0 8 z', fill: 'var(--dsw-alias-label-secondary)' })))),
          // The cards must be SIBLINGS of the <svg>, not children of it: a browser
          // parses `<div>` inside `<svg>` as an unknown SVG element and drops it, so
          // the canvas showed an empty dashed box with no cards at all.
          nodes.map(([id, pos]) => {
            const task = tree.byId.get(id)
            if (task === undefined) return null
            return h('div', {
              key: id,
              className: 'rw-flow-card',
              'data-active': id === activeId ? '1' : '0',
              'data-status': task.status,
              // The box is sized from the same constants the connectors use, so the
              // line always starts exactly at the card's edge.
              style: {
                left: cardLeft(pos),
                top: cardTop(pos),
                width: FLOW_CARD_W,
                height: FLOW_CARD_H,
              },
              onClick: () => onOpen(task.id),
              title: `${task.name}\n${task.workflowName}\n${task.folder}`,
            },
            h('div', { className: 'rw-row', style: { gap: 6 } },
              selectable === true
                ? h('input', {
                  type: 'checkbox',
                  'aria-label': T('a11y.selectTask', { name: task.name }),
                  checked: selected !== undefined && selected.has(id),
                  onChange: event => { event.stopPropagation(); onToggleSelect(id) },
                  onClick: event => event.stopPropagation(),
                })
                : null,
              h('span', { className: 'rw-name rw-cell-clip' }, task.name),
              task.parentId === null ? null : h(Tag, { tone: 'brand' }, T('task.forkTag', { index: task.forkStage ?? '' }))),
            h('div', { className: 'rw-hint rw-cell-clip', style: { margin: '4px 0 6px' } }, task.workflowName),
            h('div', { className: 'rw-row', style: { gap: 6 } },
              h(Progress, { done: task.progress.done, total: task.progress.total }),
              h('span', { className: 'rw-hint' }, `${task.progress.done}/${task.progress.total}`),
              h(Tag, { tone: STATUS_TONE[task.status] }, taskStatus(task.status))))
          })))
    }

    function TaskTable({ tasks, activeId, onOpen, selected, onToggleSelect, onToggleAll, onPreview, onDuplicate, onDebug }) {
      const tree = useMemo(() => buildTree(tasks), [tasks])
      const rows = useMemo(() => {
        const out = []
        for (const root of tree.roots) flattenTree(tree, root.id, 0, out)
        return out
      }, [tree])
      const allSelected = tasks.length > 0 && selected.size === tasks.length
      return h('table', { className: 'rw-table' },
        h('thead', null, h('tr', null,
          h('th', { style: { width: 34 } }, h('input', { type: 'checkbox', 'aria-label': T('a11y.selectAll'), checked: allSelected, onChange: onToggleAll })),
          h('th', null, T('table.task')),
          h('th', null, T('table.workflow')),
          h('th', null, T('table.folder')),
          h('th', { style: { width: 120 } }, T('table.progress')),
          h('th', { style: { width: 88 } }, T('table.status')),
          h('th', { style: { width: 130 } }, T('table.updated')),
          h('th', { style: { width: 132 } }, T('table.actions')))),
        h('tbody', null, rows.map(({ task, depth }) => h('tr', {
          key: task.id,
          'data-clickable': '1',
          style: { background: task.id === activeId ? 'var(--dsw-alias-bg-layer-1)' : undefined },
          onClick: () => onOpen(task.id),
        },
        h('td', { onClick: event => event.stopPropagation() },
          h('input', {
            type: 'checkbox',
            'aria-label': T('a11y.selectTask', { name: task.name }),
            checked: selected.has(task.id),
            onChange: () => onToggleSelect(task.id),
          })),
        h('td', null,
          h('div', { className: 'rw-row', style: { gap: 6, paddingLeft: depth * 18 } },
            depth > 0 ? h('span', { className: 'rw-muted', 'aria-hidden': true }, '↳') : null,
            h('span', { className: 'rw-name rw-cell-clip', title: task.name }, task.name),
            task.parentId === null ? null : h(Tag, { tone: 'brand' }, T('task.inheritTag', { index: task.forkStage ?? '' })),
            task.status === 'running' && task.activeStage !== null ? h(Tag, null, T('task.currentTag', { title: task.activeStage.title })) : null)),
        h('td', { className: 'rw-muted rw-cell-clip', title: task.workflowName }, task.workflowName),
        h('td', { className: 'rw-mono rw-muted rw-cell-clip', title: task.folder }, task.folder),
        h('td', null, h('div', { className: 'rw-row', style: { gap: 6 } }, h(Progress, { done: task.progress.done, total: task.progress.total }), h('span', { className: 'rw-hint' }, `${task.progress.done}/${task.progress.total}`))),
        h('td', null, h(Tag, { tone: STATUS_TONE[task.status] }, taskStatus(task.status))),
        h('td', { className: 'rw-hint' }, fmtTime(task.updatedAt)),
        h('td', { onClick: event => event.stopPropagation() },
          h('div', { className: 'rw-row', style: { gap: 4 } },
            h(Btn, { size: 'sm', kind: 'ghost', onClick: () => onPreview(task) }, T('table.preview')),
            h(Btn, { size: 'sm', kind: 'ghost', onClick: () => onDuplicate(task) }, T('table.duplicate')),
            // Debugging reads a finished deliverable, so it is offered only once the task
            // is completed; the tooltip explains the greyed-out state instead of leaving
            // the user guessing.
            h(Btn, {
              size: 'sm',
              kind: 'ghost',
              disabled: task.status !== 'completed',
              title: task.status === 'completed' ? undefined : T('table.debugNeedsCompleted'),
              onClick: () => onDebug(task),
            }, T('table.debug')),
            h(Btn, { size: 'sm', kind: 'ghost', onClick: () => onOpen(task.id) }, T('table.enter'))))))))
    }

    // -------------------------------------------------------------------- report

    function ContractBlock({ contracts }) {
      const rows = [
        ['review', contracts?.review],
        ['acceptance', contracts?.acceptance],
        ['exit', contracts?.exit],
      ]
      const items = rows.map(([key, value]) => {
        const text = String(value ?? '')
        const empty = text.trim() === ''
        return h('div', { key, className: 'rw-card', style: { padding: '8px 10px' } },
          h('div', { className: 'rw-label' }, T(`contracts.${key}`)),
          h('div', {
            style: {
              lineHeight: '1.65',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              maxHeight: 160,
              overflow: 'auto',
              color: empty ? 'var(--dsw-alias-state-warn-primary)' : undefined,
            },
          }, empty ? T('report.contractEmpty') : text))
      })
      return h('div', { className: 'rw-col', style: { gap: 6 } }, items)
    }

    function PreflightIntro({ detail, data, confirmed, onToggle, onRun, busy, report }) {
      const skillsByKey = new Map(data.skills.map(skill => [skill.key, skill]))
      const needs = new Map()
      for (const stage of detail.stages) {
        const skill = skillsByKey.get(stage.skillKey)
        for (const need of (skill?.requires ?? ['none'])) {
          if (need === 'none') continue
          const list = needs.get(need) ?? []
          list.push(skill?.name ?? stage.skillKey)
          needs.set(need, list)
        }
      }
      const caps = data.capabilities ?? {}
      return h('div', { className: 'rw-col', style: { gap: 8 } },
        h('div', { className: 'rw-hint' }, report === null ? T('preflight.intro') : T('preflight.introAgain')),
        h('div', { className: 'rw-label' }, T('preflight.components', { count: detail.stages.length })),
        h('div', { className: 'rw-card', style: { padding: '8px 10px' } },
          detail.stages.map(stage => h('div', { key: stage.id, className: 'rw-row', style: { gap: 6, padding: '2px 0' } },
            h('span', { className: 'rw-stage-idx', style: { width: 20 } }, `${stage.index}`),
            h('span', { className: 'rw-name', style: { fontWeight: 500 } }, stage.title),
            h('span', { className: 'rw-hint' }, stage.skillKey)))),
        h('div', { className: 'rw-label' }, T('preflight.tools')),
        needs.size === 0
          ? h('div', { className: 'rw-hint' }, T('preflight.noTools'))
          : h('div', { className: 'rw-col', style: { gap: 4 } },
            [...needs.entries()].map(([need, users]) => {
              const cap = caps[need]
              const ok = cap?.ok === true
              return h('div', { key: need, className: 'rw-row', style: { gap: 6 } },
                h(Dot, { status: ok ? 'pass' : 'fail' }),
                h('span', { className: 'rw-name', style: { fontWeight: 500 } }, need),
                h('span', { className: 'rw-hint' }, ok ? (cap?.detail ?? T('preflight.available')) : T('preflight.unavailable', { detail: cap?.detail ?? T('preflight.notProbed') })),
                h('span', { className: 'rw-hint' }, `（${[...new Set(users)].join('、')}）`))
            })),
        h('div', { className: 'rw-banner', 'data-tone': 'info' }, T('preflight.outputLanguage', { lang: data.settings.outputLanguageLabel })),
        report === null
          ? h('label', {
            className: 'rw-card',
            style: { display: 'flex', gap: 8, alignItems: 'flex-start', cursor: 'pointer', padding: '9px 11px' },
          },
          h('input', { type: 'checkbox', checked: confirmed, onChange: event => onToggle(event.target.checked), style: { marginTop: 3 } }),
          h('span', null, T('preflight.confirmCheck')))
          : null,
        h('div', { className: 'rw-row', style: { justifyContent: 'flex-end' } },
          h(Btn, {
            kind: 'primary',
            disabled: busy || (report === null && confirmed !== true),
            onClick: onRun,
            title: report === null && confirmed !== true ? T('preflight.confirmFirst') : undefined,
          }, busy ? T('preflight.running') : (report === null ? T('preflight.run') : T('preflight.rerun')))))
    }

    /**
     * Debug knobs for manual runs.
     *
     * Manual mode exists to try out a new workflow and to explore uncertain
     * research, so it has to be able to switch gates off — but every knob is
     * persisted on the task and stamped into the gate log, so a debugged run can
     * never be mistaken for a clean one.
     */
    function DebugPanel({ taskId, debug, busy, onSaved, toast }) {
      const current = debug ?? {}
      const [form, setForm] = useState({
        skipAudit: current.skipAudit === true,
        skipReview: current.skipReview === true,
        keepFailedArtifacts: current.keepFailedArtifacts === true,
        dryRun: current.dryRun === true,
        stageTimeoutMs: current.stageTimeoutMs ?? '',
        maxRounds: current.maxRounds ?? '',
        maxAttempts: current.maxAttempts ?? '',
        maxTokens: current.maxTokens ?? '',
        startIndex: current.startIndex ?? '',
        executorModel: current.executorModel ?? '',
        reviewerModel: current.reviewerModel ?? '',
        forceVerdict: current.forceVerdict ?? '',
        note: current.note ?? '',
      })
      const [open, setOpen] = useState(false)
      const active = Object.keys(current).length
      const set = patch => setForm({ ...form, ...patch })
      const save = async patch => {
        try {
          await apiPost('task.debug', { taskId, debug: patch })
          await onSaved()
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        }
      }
      const toggles = [
        ['skipAudit', 'debug.skipAudit', 'debug.skipAuditHint'],
        ['skipReview', 'debug.skipReview', 'debug.skipReviewHint'],
        ['keepFailedArtifacts', 'debug.keepFailedArtifacts', 'debug.keepFailedArtifactsHint'],
        ['dryRun', 'debug.dryRun', 'debug.dryRunHint'],
      ]
      const numbers = [
        ['stageTimeoutMs', 'debug.stageTimeoutMs', 1000],
        ['maxRounds', 'debug.maxRounds', 1],
        ['maxAttempts', 'debug.maxAttempts', 1],
        ['maxTokens', 'debug.maxTokens', 256],
        ['startIndex', 'debug.startIndex', 1],
      ]
      return h('div', { className: 'rw-card', style: { marginTop: 10, padding: '10px 12px' } },
        h('div', { className: 'rw-row', style: { gap: 8 } },
          h('span', { className: 'rw-label' }, T('debug.title')),
          active === 0
            ? null
            : h(Tag, { tone: 'warn' }, T('debug.activeCount', { count: active })),
          h('div', { className: 'rw-spacer' }),
          h(Btn, { size: 'sm', kind: 'ghost', onClick: () => setOpen(!open) }, open ? T('debug.collapse') : T('debug.expand'))),
        h('div', { className: 'rw-hint', style: { marginTop: 4 } }, T('debug.intro')),
        !open ? null : h('div', { className: 'rw-col', style: { gap: 10, marginTop: 8 } },
          h('div', { className: 'rw-section' }, T('debug.gates')),
          h('div', { className: 'rw-col', style: { gap: 6 } },
            toggles.map(([key, label, hint]) => h('label', { key, className: 'rw-check', style: { cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: form[key] === true,
                disabled: busy,
                onChange: event => {
                  const next = { ...form, [key]: event.target.checked }
                  set({ [key]: event.target.checked })
                  save({ [key]: event.target.checked ? true : null })
                },
              }),
              h('div', null,
                h('div', { className: 'rw-name' }, T(label)),
                h('div', { className: 'rw-hint' }, T(hint)))))),
          h('div', { className: 'rw-section' }, T('debug.limits')),
          h('div', { className: 'rw-split' },
            numbers.map(([key, label]) => h(Field, { key, label: T(label) },
              h('input', {
                className: 'rw-input',
                value: form[key],
                disabled: busy,
                placeholder: T('debug.blankMeansDefault'),
                onChange: event => set({ [key]: event.target.value }),
                onBlur: () => save({ [key]: form[key] }),
              })))),
          h('div', { className: 'rw-section' }, T('debug.models')),
          h('div', { className: 'rw-split' },
            h(Field, { label: T('debug.executorModel') },
              h('input', {
                className: 'rw-input',
                value: form.executorModel,
                disabled: busy,
                placeholder: T('debug.modelPlaceholder'),
                onChange: event => set({ executorModel: event.target.value }),
                onBlur: () => save({ executorModel: form.executorModel }),
              })),
            h(Field, { label: T('debug.reviewerModel') },
              h('input', {
                className: 'rw-input',
                value: form.reviewerModel,
                disabled: busy,
                placeholder: T('debug.modelPlaceholder'),
                onChange: event => set({ reviewerModel: event.target.value }),
                onBlur: () => save({ reviewerModel: form.reviewerModel }),
              }))),
          h('div', { className: 'rw-section' }, T('debug.forceVerdict')),
          h('div', { className: 'rw-row', style: { gap: 6, flexWrap: 'wrap' } },
            ['', 'ready', 'almost', 'needs-work', 'despair', 'escalate', 'manual'].map(value =>
              h(Btn, {
                key: value === '' ? 'off' : value,
                size: 'sm',
                kind: (form.forceVerdict || '') === value ? 'primary' : undefined,
                disabled: busy,
                onClick: () => { set({ forceVerdict: value }); save({ forceVerdict: value }) },
              }, value === '' ? T('debug.verdictOff') : value))),
          h('div', { className: 'rw-hint' }, T('debug.forceVerdictHint')),
          h('div', { className: 'rw-section' }, T('debug.note')),
          h('textarea', {
            className: 'rw-textarea',
            value: form.note,
            disabled: busy,
            placeholder: T('debug.notePlaceholder'),
            onChange: event => set({ note: event.target.value }),
            onBlur: () => save({ note: form.note }),
          }),
          h('div', { className: 'rw-row', style: { justifyContent: 'flex-end', gap: 6 } },
            h(Btn, {
              size: 'sm',
              kind: 'danger',
              disabled: busy,
              onClick: async () => {
                set({
                  skipAudit: false, skipReview: false, keepFailedArtifacts: false, dryRun: false,
                  stageTimeoutMs: '', maxRounds: '', maxAttempts: '', maxTokens: '', startIndex: '',
                  executorModel: '', reviewerModel: '', forceVerdict: '', note: '',
                })
                await save({
                  skipAudit: null, skipReview: null, keepFailedArtifacts: null, dryRun: null,
                  stageTimeoutMs: null, maxRounds: null, maxAttempts: null, maxTokens: null,
                  startIndex: null, executorModel: null, reviewerModel: null, forceVerdict: null, note: null,
                })
              },
            }, T('debug.clearAll')))))
    }

    /**
     * Read-only view of the workflow the user picked.
     *
     * Choosing an existing workflow means accepting its design as-is, so the wizard
     * shows what that design IS — the skill chain, the flow and the three contracts
     * the startup checklist will check — instead of three inputs whose edits would
     * quietly not apply.
     */
    function WorkflowPreview({ workflow, skills }) {
      const byKey = useMemo(() => new Map((skills ?? []).map(skill => [skill.key, skill])), [skills])
      const [open, setOpen] = useState(false)
      const steps = workflow.steps ?? []
      const missing = steps.filter(step => step.missing === true)
      const contracts = workflow.contracts ?? {}
      return h('div', { className: 'rw-col', style: { gap: 6, marginTop: 12 } },
        h('div', { className: 'rw-section' }, T('wizard.previewTitle')),
        h('div', { className: 'rw-hint' }, T('wizard.previewHint')),

        // 1. Skill composition
        h('div', { className: 'rw-label', style: { marginTop: 4 } }, T('preview.skills', { count: steps.length })),
        h('div', { className: 'rw-col', style: { gap: 3 } },
          steps.map(step => {
            const skill = byKey.get(step.skillKey)
            return h('div', { key: step.index, className: 'rw-row', style: { gap: 6, padding: '2px 0', flexWrap: 'wrap' } },
              h('span', { className: 'rw-hint', style: { minWidth: 18, textAlign: 'right' } }, `${step.index}.`),
              h('span', { className: 'rw-name', style: { fontWeight: 500 } }, step.title),
              h(Tag, null, step.category),
              skill?.description
                ? h('span', { className: 'rw-hint' }, skill.description)
                : null,
              step.missing === true ? h(Tag, { tone: 'error' }, T('preview.missingSkill')) : null)
          })),

        // 2. Flow: the linear order the runner will follow.
        h('div', { className: 'rw-label', style: { marginTop: 6 } }, T('preview.flow')),
        h('div', { className: 'rw-hint', style: { lineHeight: '1.7', whiteSpace: 'pre-wrap' } },
          steps.map(step => `${step.index}. ${step.title}`).join(' → ')),
        h('div', { className: 'rw-hint' },
          T('preview.policy', {
            rounds: workflow.stagePolicy?.maxRounds ?? 2,
            attempts: workflow.stagePolicy?.maxAttempts ?? 3,
            signers: (workflow.stagePolicy?.signers ?? []).join(' / ') || '—',
          })),

        // 3. Contracts, collapsible because they are long.
        h('div', { className: 'rw-row', style: { marginTop: 6, gap: 6 } },
          h('div', { className: 'rw-label' }, T('preview.contracts')),
          h('div', { className: 'rw-spacer' }),
          h(Btn, { size: 'sm', kind: 'ghost', onClick: () => setOpen(!open) },
            open ? T('preview.collapse') : T('preview.expand'))),
        open
          ? h(ContractBlock, { contracts })
          : h('div', { className: 'rw-hint' }, T('preview.contractsCollapsed')),

        missing.length > 0
          ? h('div', { className: 'rw-banner', 'data-tone': 'error', style: { marginTop: 6 } },
            T('preview.missingWarning', { count: missing.length }))
          : null,
        // Tell the user where the contract CAN be changed, so "not editable here"
        // does not read as "not editable at all".
        h('div', { className: 'rw-hint', style: { marginTop: 4 } }, T('preview.editWhere')))
    }

    function ReportView({
      report,
      busy,
      onConfirm,
      onAutoRun,
      onManualRun,
      debugPanel,
      confirmed,
      confirmText,
      confirmDisabled,
      extra,
      onAcknowledge,
      acknowledged,
      groupSwitcher,
    }) {
      const [ack, setAck] = useState(acknowledged === true)
      if (report === null || report === undefined) return null
      const fails = report.checks.filter(check => check.status === 'fail')
      const warns = report.checks.filter(check => check.status === 'warn')
      const contractsWeak = report.checks.some(check => check.id.startsWith('contracts-') && check.status !== 'pass')
      const judgeFails = (report.judge?.risks ?? []).filter(risk => risk.level === 'fail')
      const needsAck = judgeFails.length > 0 && fails.length === 0
      const canConfirm = confirmDisabled !== true && fails.length === 0 && (needsAck === false || ack === true)
      // The acknowledgement must reach the Host BEFORE the start call: sending
      // both at once lets start win the race and report “you never confirmed”.
      const confirm = useCallback(async () => {
        if (needsAck === true && onAcknowledge !== undefined) {
          const done = await onAcknowledge()
          if (done === false) return
        }
        await onConfirm()
      }, [needsAck, onAcknowledge, onConfirm])
      const sorted = [...report.checks].sort((a, b) => {
        const rank = { fail: 0, warn: 1, pass: 2 }
        return (rank[a.status] ?? 3) - (rank[b.status] ?? 3)
      })
      return h('div', { className: 'rw-col', style: { gap: 10 } },
        h('div', { className: 'rw-banner', 'data-tone': report.ok ? 'ok' : (fails.length > 0 ? 'error' : 'warn') },
          fails.length > 0
            ? T('report.failed', { list: fails.map(check => check.label).join('、') })
            : (report.ok
              ? T('report.passed', { checks: report.checks.length, warns: warns.length })
              : T('report.judgeBlocked', { count: judgeFails.length }))),
        contractsWeak
          ? h('div', { className: 'rw-banner', 'data-tone': 'warn' }, T('report.contractWarning'))
          : null,
        h('div', { className: 'rw-section' }, T('report.contractsTitle')),
        h(ContractBlock, { contracts: report.contracts }),
        h('div', { className: 'rw-section' }, T('report.checksTitle', { count: report.checks.length })),
        h('div', null, sorted.map(check => h('div', { key: check.id, className: 'rw-check' },
          h(Dot, { status: check.status }),
          h('div', null,
            h('div', { className: 'rw-row', style: { gap: 6 } },
              h('span', { className: 'rw-name', style: { fontWeight: 500 } }, check.label),
              h(Tag, { tone: check.status === 'pass' ? 'ok' : (check.status === 'fail' ? 'error' : 'warn') }, T(`check.status.${check.status}`))),
            h('div', { className: 'rw-hint', style: { marginTop: 2, whiteSpace: 'pre-wrap' } }, check.detail),
            // The group checkboxes sit under the check that failed, so fixing it does
            // not mean leaving this page.
            check.id === 'groups-enabled' ? (groupSwitcher ?? null) : null)))),
        h('div', { className: 'rw-section' }, T('report.judgeTitle')),
        report.judge?.used === true
          ? h('div', { className: 'rw-card', style: { padding: '8px 10px' } },
            h('div', { className: 'rw-hint' }, T('report.judgeMeta', { model: report.judge.model ?? '—', count: report.judge.risks.length })),
            report.judge.risks.length === 0
              ? h('div', { className: 'rw-hint', style: { marginTop: 4 } }, T('report.judgeClean'))
              : h('div', { className: 'rw-col', style: { gap: 4, marginTop: 4 } },
                report.judge.risks.map((risk, index) => h('div', { key: index },
                  h('span', { className: 'rw-tag', 'data-tone': risk.level === 'fail' ? 'error' : 'warn' }, T(`risk.level.${risk.level}`)),
                  ' ',
                  h('span', { style: { fontWeight: 500 } }, risk.title),
                  h('span', { className: 'rw-hint' }, `—— ${risk.detail}`)))))
          : h('div', { className: 'rw-banner', 'data-tone': 'info' },
            T('report.judgeSkipped', { reason: report.judge?.error ?? T('report.judgeNoRoute') })),
        report.warnings.length === 0 ? null : h(React.Fragment, null,
          h('div', { className: 'rw-section' }, T('report.warningsTitle')),
          h('div', { className: 'rw-col', style: { gap: 4 } },
            report.warnings.map((warning, index) => h('div', { key: index, className: 'rw-hint' }, `· ${warning}`)))),
        extra ?? null,
        needsAck
          ? h('label', { className: 'rw-banner', style: { display: 'flex', gap: 8, alignItems: 'flex-start', cursor: 'pointer' }, 'data-tone': 'warn' },
            h('input', { type: 'checkbox', checked: ack, onChange: event => setAck(event.target.checked), style: { marginTop: 3 } }),
            h('span', null, T('report.ackCheckbox')))
          : null,
        h('div', { className: 'rw-row', style: { justifyContent: 'flex-end', gap: 8, marginTop: 4, flexWrap: 'wrap' } },
          // One gate, then two execution modes. The confirm button is the only way
          // to unlock either of the others.
          onConfirm === undefined ? null : h(Btn, {
            kind: confirmed === true ? 'ghost' : 'primary',
            disabled: busy === true || confirmed === true || canConfirm !== true,
            onClick: confirm,
            title: fails.length > 0
              ? T('report.blockedTitle')
              : (needsAck && !ack ? T('report.ackFirst') : undefined),
          }, confirmed === true ? T('preflight.confirmed') : (confirmText ?? T('preflight.confirmOnly'))),
          // Auto mode: the plugin drives every stage to the end.
          onAutoRun === undefined ? null : h(Btn, {
            kind: 'primary',
            disabled: busy === true || confirmed !== true,
            onClick: onAutoRun,
            title: confirmed !== true ? T('preflight.confirmFirst') : undefined,
          }, T('preflight.autoRun')),
          // Manual mode: a human accepts each stage, with debug knobs available.
          onManualRun === undefined ? null : h(Btn, {
            disabled: busy === true || confirmed !== true,
            onClick: onManualRun,
            title: confirmed !== true ? T('preflight.confirmFirst') : undefined,
          }, T('preflight.manualRun'))),
        // Only manual mode exposes the knobs: auto mode is the clean path and must
        // not silently inherit a debug setting.
        onManualRun === undefined || confirmed !== true
          ? null
          : (debugPanel ?? null))
    }

    // ------------------------------------------------------------------ tasks view

    /** Adopt a task from a folder that already carries `.research/run.json`. */
    function ImportDialog({ onClose, onImported, toast }) {
      const [folder, setFolder] = useState('')
      const [info, setInfo] = useState(null)
      const [error, setError] = useState(null)
      const [busy, setBusy] = useState(false)

      const inspect = useCallback(async target => {
        setBusy(true)
        setError(null)
        try {
          const result = await apiPost('project.inspect', { folder: target })
          setInfo(result.project)
        } catch (err) {
          setInfo(null)
          setError(String(err.message ?? err))
        } finally {
          setBusy(false)
        }
      }, [])

      const run = useCallback(async replace => {
        if (folder.trim() === '') return
        setBusy(true)
        try {
          const result = await apiPost('project.import', { folder: folder.trim(), replace })
          toast(T('toast.imported'))
          onImported(result.taskId)
        } catch (err) {
          toast(String(err.message ?? err), 'error')
        } finally {
          setBusy(false)
        }
      }, [folder, toast, onImported])

      return h(Modal, {
        title: T('import.title'),
        subtitle: T('import.subtitle'),
        onClose,
        width: 'min(700px, calc(100vw - 48px))',
        footer: h(React.Fragment, null,
          h(Btn, { onClick: onClose }, T('common.cancel')),
          h(Btn, {
            disabled: busy || folder.trim() === '',
            onClick: () => inspect(folder.trim()),
          }, T('import.inspect')),
          h(Btn, {
            kind: 'primary',
            disabled: busy || info === null || info.hasRun !== true || info.alreadyImported === true,
            onClick: () => run(false),
          }, T('import.run'))),
      },
      h('div', { className: 'rw-col', style: { gap: 8 } },
        h(FolderField, { value: folder, onChange: next => { setFolder(next); setInfo(null) } }),
        error === null ? null : h('div', { className: 'rw-banner', 'data-tone': 'error' }, error),
        busy ? h(Spinner) : null,
        info === null ? null : (info.hasRun !== true
          ? h('div', { className: 'rw-banner', 'data-tone': 'warn' }, T('import.none'))
          : h('div', { className: 'rw-col', style: { gap: 6 } },
            h('div', { className: 'rw-card', style: { padding: '8px 10px' } },
              h('div', { className: 'rw-name' }, info.run.name),
              h('div', { className: 'rw-hint' }, `${info.run.workflowName} · ${info.run.status}`),
              h('div', { className: 'rw-hint' }, T('import.progress', { accepted: info.run.accepted, total: info.run.stages })),
              h('div', { className: 'rw-mono rw-hint', style: { wordBreak: 'break-all' } }, fmtTime(info.run.updatedAt))),
            info.alreadyImported === true
              ? h('div', { className: 'rw-banner', 'data-tone': 'warn' },
                T('import.already'),
                h('div', { style: { marginTop: 8 } },
                  h(Btn, { size: 'sm', kind: 'danger', disabled: busy, onClick: () => run(true) }, T('import.replace'))))
              : h('div', { className: 'rw-hint' }, T('import.hint'))))))
    }

    function DeleteDialog({ impact, onCancel, onConfirm, busy }) {
      const [force, setForce] = useState(false)
      const blocked = impact.running > 0 && force !== true
      // Built from separate entries instead of ICU select syntax: the client
      // substituter only fills `{name}` placeholders, so ICU text would reach
      // the user verbatim.
      const extras = []
      if (impact.children > 0) extras.push(T('delete.summaryChildren', { children: impact.children }))
      if (impact.running > 0) extras.push(T('delete.summaryRunning', { running: impact.running }))
      return h(Modal, {
        title: T('delete.title'),
        subtitle: T('delete.subtitle'),
        onClose: onCancel,
        width: 'min(640px, calc(100vw - 48px))',
        footer: h(React.Fragment, null,
          h(Btn, { onClick: onCancel }, T('common.cancel')),
          h(Btn, { kind: 'danger', disabled: busy || blocked, onClick: () => onConfirm(force) }, busy ? T('common.deleting') : T('delete.confirm', { total: impact.total }))),
      },
      h('div', { className: 'rw-col', style: { gap: 10 } },
        h('div', { className: 'rw-banner', 'data-tone': impact.running > 0 ? 'error' : 'warn' },
          T('delete.summary', { total: impact.total }),
          extras.length === 0 ? null : ` ${extras.join(T('delete.summaryJoin'))}。`),
        h('div', { className: 'rw-card', style: { padding: '6px 10px', maxHeight: 220, overflow: 'auto' } },
          impact.names.map(item => h('div', { key: item.id, className: 'rw-row', style: { gap: 6, padding: '2px 0' } },
            h('span', { className: 'rw-hint', 'aria-hidden': true }, item.isChild ? '↳' : '•'),
            h('span', { className: item.isChild ? 'rw-hint' : 'rw-name', style: { fontWeight: item.isChild ? 400 : 500 } }, item.name),
            h(Tag, { tone: STATUS_TONE[item.status] }, taskStatus(item.status))))),
        impact.running > 0
          ? h('label', { className: 'rw-row', style: { gap: 8, cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: force, onChange: event => setForce(event.target.checked) }),
            h('span', null, T('delete.forceCheck')))
          : h('div', { className: 'rw-hint' }, T('delete.hint'))))
    }

    function TasksView({ data, onOpen, onRefresh, toast, mode, setMode, selected, setSelected, tourWizard, tourActive }) {
      const [busy, setBusy] = useState(false)
      const [wizard, setWizard] = useState(false)
      const [preview, setPreview] = useState(null)
      const [pendingDelete, setPendingDelete] = useState(null)
      // The task whose brief is being copied into a new, independent task.
      const [duplicating, setDuplicating] = useState(null)
      // The completed task being opened for a debugging pass.
      const [debugging, setDebugging] = useState(null)
      const [importing, setImporting] = useState(false)

      // The tour opens the wizard itself so it can spotlight the real fields, and
      // closes it again on steps that point at the page behind it. Outside a tour
      // nothing here runs, so the normal "click to open" path is unaffected.
      useEffect(() => {
        if (tourActive !== true) return
        if (tourWizard === null || tourWizard === undefined) { setWizard(false); return }
        setWizard(true)
      }, [tourActive, tourWizard === null || tourWizard === undefined ? null : tourWizard.seq])

      const tasks = data.tasks
      const toggle = useCallback(id => {
        setSelected(prev => {
          const next = new Set(prev)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return next
        })
      }, [setSelected])
      const toggleAll = useCallback(() => {
        setSelected(prev => (prev.size === tasks.length ? new Set() : new Set(tasks.map(task => task.id))))
      }, [tasks, setSelected])

      const removeSelected = useCallback(async () => {
        if (selected.size === 0) return
        setBusy(true)
        try {
          const impact = await apiPost('task.deleteImpact', { taskIds: [...selected] })
          setPendingDelete({ ids: [...selected], impact })
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        } finally {
          setBusy(false)
        }
      }, [selected, toast])

      return h(React.Fragment, null,
        h('div', { className: 'rw-toolbar' },
          // `data-tour` marks the control the tour spotlights.
          h('span', { 'data-tour': 'new-task', style: { display: 'inline-flex' } },
            h(Btn, { kind: 'primary', onClick: () => setWizard(true) }, T('tasks.new'))),
          h(Btn, { onClick: () => setImporting(true) }, T('tasks.import')),
          h('div', { className: 'rw-row', style: { gap: 4 } },
            h(Btn, { size: 'sm', kind: mode === 'list' ? 'primary' : 'default', onClick: () => setMode('list') }, T('tasks.list')),
            h(Btn, { size: 'sm', kind: mode === 'flow' ? 'primary' : 'default', onClick: () => setMode('flow') }, T('tasks.flow'))),
          h('span', { className: 'rw-hint' }, T('tasks.summary', { total: data.stats.tasks, forks: data.stats.forks })),
          h('div', { className: 'rw-spacer' }),
          selected.size === 0 ? null : h(Btn, { kind: 'danger', disabled: busy, onClick: removeSelected }, T('tasks.deleteSelected', { count: selected.size })),
          h(Btn, { kind: 'ghost', onClick: onRefresh }, T('common.refresh'))),
        tasks.length === 0
          ? h(Empty, {
            title: T('tasks.emptyTitle'),
            hint: T('tasks.emptyHint'),
            action: h(Btn, { kind: 'primary', onClick: () => setWizard(true) }, T('tasks.new')),
          })
          : (mode === 'list'
            ? h(TaskTable, {
              tasks,
              activeId: null,
              onOpen: id => onOpen(id),
              selected,
              onToggleSelect: toggle,
              onToggleAll: toggleAll,
              onPreview: setPreview,
              onDuplicate: setDuplicating,
              onDebug: setDebugging,
            })
            : h(TaskFlow, {
              tasks,
              activeId: null,
              onOpen: id => onOpen(id),
              selectable: true,
              selected,
              onToggleSelect: toggle,
            })),
        duplicating === null ? null : h(DuplicateDialog, {
          task: duplicating,
          onClose: () => setDuplicating(null),
          onDone: taskId => { setDuplicating(null); onRefresh(); onOpen(taskId) },
          toast,
        }),
        // Without this the 调试 button set its state and nothing appeared: the dialog was
        // defined but never rendered, which looks exactly like a dead button.
        debugging === null ? null : h(DebugDialog, {
          task: debugging,
          onClose: () => setDebugging(null),
          onDone: taskId => { setDebugging(null); onRefresh(); onOpen(taskId) },
          toast,
        }),
        wizard ? h(CreateTaskWizard, {
          data,
          onClose: () => setWizard(false),
          onCreated: taskId => { setWizard(false); onRefresh(); onOpen(taskId) },
          toast,
          // The tour drives the wizard so it can point at real fields. Remounting
          // The key stays constant during a tour: the tour gives the wizard a new
          // `forcedStep` instead, so nothing the user has typed is thrown away.
          key: `wizard-${tourActive === true ? 'tour' : 'manual'}`,
          initial: tourWizard?.initial,
          forcedStep: tourWizard?.step,
        }) : null,
        preview === null ? null : h(Modal, {
          title: preview.name,
          subtitle: `${preview.workflowName} · ${taskStatus(preview.status)}`,
          onClose: () => setPreview(null),
          footer: h(React.Fragment, null,
            h(Btn, { onClick: () => setPreview(null) }, T('common.close')),
            h(Btn, {
              kind: 'primary',
              onClick: () => { const id = preview.id; setPreview(null); onOpen(id) },
            }, T('table.enter'))),
        }, h('div', { className: 'rw-col' },
          h(Field, { label: T('preview.folder') }, h('div', { className: 'rw-mono' }, preview.folder)),
          h(Field, { label: T('preview.workflow') }, h('div', null, preview.workflowName)),
          h(Field, { label: T('preview.progress') }, h('div', null, T('preview.progressValue', { done: preview.progress.done, total: preview.progress.total, artifacts: preview.progress.artifacts }))),
          h(Field, { label: T('preview.activeStage') }, h('div', null, preview.activeStage === null ? T('preview.noActiveStage') : preview.activeStage.title)),
          preview.parentId === null ? null : h(Field, { label: T('preview.forkFrom') }, h('div', null, T('preview.forkValue', { index: preview.forkStage ?? 0 }))),
          h(Field, { label: T('preview.times') }, h('div', { className: 'rw-hint' }, `${fmtTime(preview.createdAt)} / ${fmtTime(preview.updatedAt)}`)),
          h(Field, { label: T('preview.validation') },
            h('div', null, preview.lastValidation === null
              ? T('preview.neverValidated')
              : T('preview.validatedAt', { result: preview.lastValidation.ok ? T('preview.passed') : T('preview.failed'), at: fmtTime(preview.lastValidation.at) }))))),
        importing ? h(ImportDialog, {
          onClose: () => setImporting(false),
          onImported: taskId => { setImporting(false); onRefresh(); onOpen(taskId) },
          toast,
        }) : null,
        pendingDelete === null ? null : h(DeleteDialog, {
          impact: pendingDelete.impact,
          busy,
          onCancel: () => setPendingDelete(null),
          onConfirm: async force => {
            setBusy(true)
            try {
              const result = await apiPost('task.delete', { taskIds: pendingDelete.ids, force })
              toast(T('toast.deleted', { count: result.deleted }))
              setSelected(new Set())
              setPendingDelete(null)
              onRefresh()
            } catch (error) {
              toast(String(error.message ?? error), 'error')
            } finally {
              setBusy(false)
            }
          },
        }))
    }

    // -------------------------------------------------------------------- wizard

    /**
     * Folder choice: the operating system dialog is the primary path.
     *
     * The built-in browser only appears when the desktop bridge is missing, so
     * the normal experience is the familiar system window rather than a bespoke
     * tree. A paste field stays available for paths the dialog cannot reach
     * (network shares, WSL-style paths).
     */
    function FolderField({ value, onChange, disabled }) {
      const [picking, setPicking] = useState(false)
      const [notice, setNotice] = useState(null)

      const choose = async () => {
        const picked = await pickFolderNative()
        if (picked !== null) {
          onChange(picked)
          setNotice(null)
          return
        }
        setNotice(T('folder.nativeUnavailable'))
        setPicking(true)
      }

      return h('div', { className: 'rw-col', style: { gap: 6 } },
        h('div', { className: 'rw-row', style: { gap: 8, flexWrap: 'wrap' } },
          h(Btn, { kind: 'primary', disabled, onClick: choose }, T('folder.pick'))),
        value.trim() === ''
          ? h('div', { className: 'rw-hint' }, T('wizard.noFolder'))
          : h('div', { className: 'rw-mono rw-hint', style: { wordBreak: 'break-all' } }, value),
        notice === null ? null : h('div', { className: 'rw-banner', 'data-tone': 'warn' }, notice),
        h('div', { className: 'rw-hint' }, T('folder.orType')),
        h('input', {
          className: 'rw-input rw-mono',
          value,
          disabled,
          onChange: event => onChange(event.target.value),
          placeholder: T('dir.placeholder'),
        }),
        picking ? h(DirPicker, { value, onChange, onClose: () => setPicking(false) }) : null)
    }

    function DirPicker({ value, onChange, onClose }) {
      const [path, setPath] = useState(value ?? '')
      const [listing, setListing] = useState(null)
      const [error, setError] = useState(null)
      const [busy, setBusy] = useState(false)

      const load = useCallback(async target => {
        setBusy(true)
        setError(null)
        try {
          const result = await apiGet(`/dir?path=${encodeURIComponent(target ?? '')}`)
          setListing(result)
          if (result.path !== '') setPath(result.path)
        } catch (err) {
          setError(String(err.message ?? err))
        } finally {
          setBusy(false)
        }
      }, [])

      useEffect(() => { load(value ?? '') }, [load, value])

      return h(Modal, {
        title: T('dir.title'),
        subtitle: T('dir.subtitle'),
        onClose,
        footer: h(React.Fragment, null,
          h(Btn, { onClick: onClose }, T('common.cancel')),
          h(Btn, {
            kind: 'primary',
            disabled: path.trim() === '' || busy,
            onClick: () => { onChange(path.trim()); onClose() },
          }, T('dir.use'))),
      },
      h('div', { className: 'rw-col' },
        h('div', { className: 'rw-row' },
          h('input', { className: 'rw-input rw-mono', value: path, onChange: event => setPath(event.target.value), placeholder: T('dir.placeholder') }),
          h(Btn, { onClick: () => load(path) }, T('dir.open')),
          h(Btn, { onClick: () => load('') }, T('dir.drives'))),
        error === null ? null : h('div', { className: 'rw-banner', 'data-tone': 'error' }, error),
        busy ? h(Spinner) : null,
        listing === null ? null : h('div', { className: 'rw-card', style: { padding: '6px 8px' } },
          h('div', { className: 'rw-hint', style: { marginBottom: 6 } }, listing.path === '' ? T('dir.chooseDrive') : listing.path),
          h('div', { className: 'rw-scroll' },
            listing.parent === null ? null : h('div', { className: 'rw-chip', style: { margin: 3 }, onClick: () => load(listing.parent) }, T('dir.parent')),
            listing.dirs.map(dir => h('div', {
              key: dir.path,
              className: 'rw-chip',
              style: { margin: 3, display: 'inline-flex' },
              onClick: () => load(dir.path),
            }, dir.name))))))
    }

    function SkillChainBuilder({ skills, value, onChange, categories }) {
      const [category, setCategory] = useState('all')
      const byKey = useMemo(() => new Map(skills.map(skill => [skill.key, skill])), [skills])
      // Only enabled groups are offered: composing a workflow out of switched-off
      // groups would fail the pre-flight check for no good reason.
      const available = skills.filter(skill => skill.enabled !== false)
      const hidden = skills.length - available.length
      const filtered = available.filter(skill => category === 'all' || skill.category === category)
      const enabledCategories = [...new Set(available.map(skill => skill.category))]
      const move = (index, delta) => {
        const next = value.slice()
        const target = index + delta
        if (target < 0 || target >= next.length) return
        const temp = next[index]
        next[index] = next[target]
        next[target] = temp
        onChange(next)
      }
      return h('div', { className: 'rw-split' },
        h('div', { className: 'rw-card' },
          h('div', { className: 'rw-row', style: { marginBottom: 6 } },
            h('span', { className: 'rw-label' }, T('chain.available')),
            h('div', { className: 'rw-spacer' }),
            h('select', { className: 'rw-select', style: { width: 150 }, value: category, onChange: event => setCategory(event.target.value) },
              h('option', { value: 'all' }, T('chain.allCategories')),
              Object.entries(categories ?? {}).filter(([key]) => enabledCategories.includes(key)).map(([key, label]) => h('option', { key, value: key }, label)))),
          hidden > 0 ? h('div', { className: 'rw-hint', style: { marginBottom: 6 } }, T('chain.onlyEnabled')) : null,
          h('div', { className: 'rw-scroll' },
            filtered.map(skill => h('div', {
              key: skill.key,
              className: 'rw-check',
              style: { cursor: 'pointer' },
              onClick: () => onChange([...value, skill.key]),
            },
            h('div', null,
              h('div', { className: 'rw-row', style: { gap: 6 } },
                h('span', { className: 'rw-name', style: { fontWeight: 500 } }, skill.name),
                skill.recommended === true ? h(Tag, { tone: 'brand' }, T('skill.recommendedShort')) : null,
                h(Tag, null, skill.categoryLabel ?? skill.category)),
              h('div', { className: 'rw-hint', style: { marginTop: 2 } }, skill.description)))))),
        h('div', { className: 'rw-card' },
          h('div', { className: 'rw-row', style: { marginBottom: 6 } },
            h('span', { className: 'rw-label' }, T('chain.order', { count: value.length })),
            h('div', { className: 'rw-spacer' }),
            h(Btn, { size: 'sm', kind: 'ghost', onClick: () => onChange([]) }, T('chain.clear'))),
          value.length === 0
            ? h('div', { className: 'rw-hint' }, T('chain.empty'))
            : value.map((key, index) => {
              const skill = byKey.get(key)
              return h('div', { key: `${key}-${index}`, className: 'rw-check' },
                h('span', { className: 'rw-stage-idx', style: { width: 20 } }, `${index + 1}`),
                h('div', { style: { flex: 1 } },
                  h('div', { className: 'rw-name', style: { fontWeight: 500 } }, skill?.name ?? key),
                  h('div', { className: 'rw-hint' }, `${skill?.categoryLabel ?? skill?.category ?? ''} · ${(skill?.requires ?? ['none']).join(' / ')}`)),
                h(Btn, { size: 'sm', kind: 'ghost', title: T('chain.up'), onClick: () => move(index, -1) }, '↑'),
                h(Btn, { size: 'sm', kind: 'ghost', title: T('chain.down'), onClick: () => move(index, 1) }, '↓'),
                h(Btn, { size: 'sm', kind: 'ghost', title: T('chain.remove'), onClick: () => onChange(value.filter((_, i) => i !== index)) }, '✕'))
            })))
    }

    const BLANK_SKILL = {
      key: '', name: '', description: '', whenToUse: '', category: 'core',
      requires: ['none'], content: '# \n',
    }

    /**
     * The entry questions for the selected workflow.
     *
     * Rendered on the workflow-selection step, next to the choice and the gate that
     * requires the answers: putting it on a later step made this step unreachable.
     *
     * Every question is asked exactly once. The structure template and the uploaded
     * template/review have their own controls (a picker over the template library and
     * an OS file dialog), so the workflow's `template`/`templateFile` entry inputs are
     * deliberately skipped here — rendering both showed the same two questions twice,
     * with the upper copy silently winning nothing and the lower copy being the only
     * one that did anything.
     */
    const DEDICATED_ENTRY_KEYS = new Set(['template', 'templateFile'])

    /** Formats the template reader can actually take; the dialog filters to them. */
    const TEMPLATE_FILE_ACCEPT = '.docx,.pdf,.md,.markdown,.txt,.tex'

    /**
     * Ask the Host's template reader to take the skeleton out of a picked file.
     *
     * The dialog hands the page bytes, never a path, so the bytes are staged through
     * the upload route first. Importing right here (instead of at creation) means the
     * user learns whether the file has headings while they are still choosing, and the
     * result lands in the same place the picker uses: one selected template.
     */
    function TemplateImportField({ templateId, templates, onTemplate, onImportedTemplate }) {
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const selected = (templates ?? []).find(item => String(item.id) === String(templateId ?? ''))

      const take = useCallback(async file => {
        if (file === null || file === undefined) return
        setBusy(true)
        setError('')
        try {
          const staged = await apiUpload(file)
          const imported = await apiPost('template.import', { path: staged.path })
          const record = imported.template ?? {}
          if (typeof record.id === 'string' && record.id !== '') {
            if (typeof onImportedTemplate === 'function') onImportedTemplate(record)
            onTemplate(record.id)
          }
        } catch (failure) {
          setError(String(failure?.message ?? failure))
        } finally {
          setBusy(false)
        }
      }, [onTemplate, onImportedTemplate])

      return h(Field, {
        label: T('wizard.templateFile'),
        hint: T('wizard.templateFileHint'),
        id: 'rw-entry-template-file',
      },
      h('div', { className: 'rw-row', style: { gap: 8, flexWrap: 'wrap' } },
        // A <label> forwards its click to the file input it wraps, so the button needs
        // no ref and no imperative click to open the operating system's dialog.
        h('label', {
          className: 'rw-btn',
          style: { cursor: busy === true ? 'progress' : 'pointer', opacity: busy === true ? 0.6 : 1 },
        },
        busy === true ? T('wizard.templateFileBusy') : T('wizard.templateFilePick'),
        h('input', {
          type: 'file',
          accept: TEMPLATE_FILE_ACCEPT,
          disabled: busy === true,
          style: { position: 'absolute', width: 1, height: 1, opacity: 0, pointerEvents: 'none' },
          onChange: event => {
            const file = event.target.files === undefined || event.target.files === null
              ? null
              : (event.target.files[0] ?? null)
            event.target.value = ''
            take(file)
          },
        })),
        selected === undefined
          ? null
          : h('span', { className: 'rw-hint', style: { wordBreak: 'break-all' } },
            T('wizard.templateFileTaken', { name: String(selected.name ?? '') }))),
      error === ''
        ? null
        : h('div', { className: 'rw-banner', 'data-tone': 'error', style: { marginTop: 6 } }, error))
    }

    function EntryInputForm({ chosen, entry, entryMissing, onChange, maxAttempts, onChangeAttempts, maxAttemptsFallback, templates, templateId, onTemplate, onImportedTemplate }) {
      const definitions = chosen?.entryInputs ?? []
      // A structure template shapes a literature review or a survey report. Offering the
      // picker for a paper pipeline invited a creation-time refusal, so it stays hidden there.
      const skillKeys = chosen?.skillKeys ?? []
      const supportsTemplate = skillKeys.includes('rh-review-write') || skillKeys.includes('rh-survey-write')
      const templateKind = skillKeys.includes('rh-review-write') ? 'review' : 'survey'
      return h('div', { className: 'rw-card' },
        h('div', { className: 'rw-section', style: { marginTop: 0 } }, T('wizard.entryTitle')),
        h('div', { className: 'rw-hint', style: { marginBottom: 8 } }, T('wizard.entryHint')),
        String(chosen?.continuesFrom ?? '') === ''
          ? null
          : h('div', { className: 'rw-banner', 'data-tone': 'info', style: { marginBottom: 8 } }, chosen.continuesFrom),
        h('div', { className: 'rw-col', style: { gap: 8 } },
          definitions
            .filter(definition => !DEDICATED_ENTRY_KEYS.has(definition.key))
            .map(definition => h(Field, {
              key: definition.key,
              label: `${definition.label}${definition.required === true ? ` · ${T('wizard.entryRequired')}` : ` · ${T('wizard.entryOptional')}`}`,
              hint: definition.hint,
              id: `rw-entry-${definition.key}`,
            },
            // A yes/no question is a switch, not a text box the user has to fill with
            // one of two exact Chinese words. The stored value stays the same string
            // the stage skills read out of BRIEF.md.
            definition.key === 'patentScan'
              ? h(Switch, {
                id: `rw-entry-${definition.key}`,
                checked: String(entry[definition.key] ?? '') === '需要',
                label: String(entry[definition.key] ?? '') === '需要' ? T('wizard.patentOn') : T('wizard.patentOff'),
                onChange: next => onChange(definition.key, next === true ? '需要' : '不需要'),
              })
              : h('input', {
                className: 'rw-input',
                value: entry[definition.key] ?? '',
                placeholder: definition.placeholder ?? '',
                onChange: event => onChange(definition.key, event.target.value),
              })))),
        h('div', { style: { marginTop: 8 } },
          h(Field, {
            label: T('wizard.maxAttempts'),
            hint: T('wizard.maxAttemptsHint', { fallback: maxAttemptsFallback }),
            id: 'rw-entry-max-attempts',
          },
          h('input', {
            className: 'rw-input',
            type: 'number',
            min: 1,
            max: 10,
            value: maxAttempts,
            placeholder: String(maxAttemptsFallback),
            onChange: event => onChangeAttempts(event.target.value),
          }))),
        supportsTemplate === true
          ? h('div', { style: { marginTop: 8 } },
            h(Field, { label: T('wizard.template'), hint: T('wizard.templateHint'), id: 'rw-entry-template' },
              h('select', {
                className: 'rw-input',
                value: templateId,
                onChange: event => onTemplate(event.target.value),
              },
              h('option', { value: '' }, T('wizard.templateAuto')),
              (templates ?? []).filter(item => item.kind === undefined || item.kind === 'both' || item.kind === templateKind)
                .map(item => h('option', { key: item.id, value: item.id },
                `${item.name}（${item.sectionCount} 节${item.source === 'user' ? ' · 自建' : ''}）`)))))
          : null,
        supportsTemplate === true
          ? h('div', { style: { marginTop: 8 } },
            h(TemplateImportField, {
              templateId,
              templates,
              onTemplate,
              onImportedTemplate,
            }))
          : null,
        entryMissing.length === 0
          ? null
          : h('div', { className: 'rw-banner', 'data-tone': 'error', style: { marginTop: 8 } },
            T('wizard.entryMissing', { list: entryMissing.join('、') })))
    }

    /**
     * `initial` exists so the offline render test can open the wizard on a chosen
     * step with a chosen workflow; production never passes it. Without a seam the
     * "entry form on the wrong step" bug could not be caught by rendering.
     */
    function CreateTaskWizard({ data, onClose, onCreated, toast, initial, forcedStep }) {
      const start = initial ?? {}
      const categories = data.categoryLabels ?? {}
      const [step, setStep] = useState(start.step ?? 0)
      // The tour moves the wizard between its steps without remounting it: a remount
      // would throw away the folder the user has already picked.
      useEffect(() => {
        if (forcedStep === undefined || forcedStep === null) return
        setStep(forcedStep)
      }, [forcedStep])
      const [name, setName] = useState(start.name ?? '')
      const [folder, setFolder] = useState(start.folder ?? '')
      const [mode, setMode] = useState(start.mode ?? 'builtin')
      const [workflowId, setWorkflowId] = useState(start.workflowId ?? (data.workflows.find(workflow => workflow.builtin)?.id ?? data.workflows[0]?.id ?? ''))
      // Answers to the chosen workflow's entry questions, keyed by input key.
      const [entry, setEntry] = useState(start.entry ?? {})
      // Retry budget for every stage of THIS task. Blank means "use the profile setting".
      const [maxAttempts, setMaxAttempts] = useState('')
      // Structure template: blank means "let the plugin pick by topic". A file the user
      // uploads is imported by the Host straight away, so it shows up as a template in
      // this list and is selected there — one control, one selection.
      const [templateId, setTemplateId] = useState('')
      const [importedTemplates, setImportedTemplates] = useState([])
      const templateOptions = useMemo(() => {
        const base = Array.isArray(data.templates) ? data.templates : []
        const known = new Set(base.map(item => String(item.id)))
        return [...base, ...importedTemplates.filter(item => !known.has(String(item.id)))]
      }, [data.templates, importedTemplates])
      const selectedTemplate = templateOptions.find(item => String(item.id) === String(templateId))
      // Only an uploaded file gets an extra line: a library template needs no explaining.
      const uploadedTemplate = importedTemplates.find(item => String(item.id) === String(templateId))
      // Workflows declared by files in the chosen folder, loaded on demand.
      const [projectWorkflows, setProjectWorkflows] = useState([])
      const [projectLoading, setProjectLoading] = useState(false)
      const [projectFile, setProjectFile] = useState(null)
      const [skillKeys, setSkillKeys] = useState([])
      const [wlName, setWlName] = useState('')
      const [saveAs, setSaveAs] = useState(true)
      const [contracts, setContracts] = useState({ review: '', acceptance: '', exit: '' })
      // What an earlier run in this folder left behind, and what the user wants to do
      // about it. Resuming and restarting are different research acts, so this is a
      // button the user presses, never something the run decides for them.
      const [protocol, setProtocol] = useState(null)
      const [retrieval, setRetrieval] = useState(start.retrieval?.mode ?? '')
      const [busy, setBusy] = useState(false)

      const chosen = data.workflows.find(workflow => workflow.id === workflowId)
      const ready = name.trim() !== '' && folder.trim() !== ''
      // Entry inputs: what the first stage needs and the user must answer. They are
      // collected on the workflow step so the choice and its questions sit together.
      const entryDefs = mode === 'builtin' ? (chosen?.entryInputs ?? []) : []
      const entryMissing = useMemo(() => entryDefs
        .filter(definition => definition.required === true)
        .filter(definition => String(entry[definition.key] ?? '').trim() === '')
        .map(definition => definition.label), [entryDefs, entry])
      // An existing corpus makes the choice mandatory: the run cannot silently continue
      // someone else's data, and cannot silently throw it away either.
      const retrievalChosen = protocol === null || protocol.exists !== true
        || retrieval === 'reuse' || retrieval === 'fresh'
      const canGoNext = step === 0
        ? ready && retrievalChosen
        : (step === 1
          ? (mode === 'builtin'
            ? (chosen !== undefined && entryMissing.length === 0)
            : (mode === 'file' ? projectFile !== null : skillKeys.length > 0))
          : true)

      // Load the folder's `.research/workflows/` files whenever a folder is set.
      useEffect(() => {
        if (folder.trim() === '') { setProjectWorkflows([]); return }
        let cancelled = false
        setProjectLoading(true)
        ;(async () => {
          try {
            const result = await apiPost('project.workflows', { folder: folder.trim() })
            if (!cancelled) setProjectWorkflows(result.workflows ?? [])
          } catch {
            if (!cancelled) setProjectWorkflows([])
          } finally {
            if (!cancelled) setProjectLoading(false)
          }
        })()
        return () => { cancelled = true }
      }, [folder])

      // Ask the folder whether it already has a retrieval protocol. The answer decides
      // whether the wizard shows the two buttons at all.
      useEffect(() => {
        const target = folder.trim()
        if (target === '') { setProtocol(null); setRetrieval(''); return }
        let cancelled = false
        ;(async () => {
          try {
            const result = await apiPost('project.protocol', { folder: target })
            if (cancelled) return
            if (result.exists === true) {
              setProtocol(result)
              // A new folder means a new decision; an existing choice for the *same*
              // folder is kept through re-renders but not carried to another folder.
              setRetrieval(current => (current === 'reuse' || current === 'fresh') && protocol !== null ? current : '')
            } else {
              setProtocol(null)
              setRetrieval('')
            }
          } catch {
            if (!cancelled) { setProtocol(null); setRetrieval('') }
          }
        })()
        return () => { cancelled = true }
        // `protocol` is intentionally not a dependency: it is written by this effect.
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [folder])

      const submit = useCallback(async () => {
        setBusy(true)
        try {
          // Sent for every mode so the server can refuse an ambiguous start over an
          // existing corpus instead of guessing.
          const retrievalChoice = protocol !== null && protocol.exists === true
            ? { mode: retrieval }
            : { mode: 'fresh' }
          const attemptsChoice = maxAttempts === '' ? undefined : Number(maxAttempts)
          const templateChoice = templateId === '' ? undefined : templateId
          // No template PATH is sent any more: an uploaded file is imported the moment
          // it is picked, so `templateId` is the single way a structure is chosen.
          const payload = mode === 'builtin'
            ? {
              name: name.trim(),
              folder: folder.trim(),
              workflowId,
              entry,
              maxAttempts: attemptsChoice,
              templateId: templateChoice,
              retrieval: retrievalChoice,
            }
            : (mode === 'file'
              // A project workflow also accepts the user's contract edits: its DSL
              // supplies the chain, the user may tighten the three contracts.
              ? {
                name: name.trim(),
                folder: folder.trim(),
                workflowFile: projectFile.path,
                templateId: templateChoice,
                entry,
                maxAttempts: attemptsChoice,
                contracts,
                retrieval: retrievalChoice,
              }
              : {
                name: name.trim(),
                folder: folder.trim(),
                skillKeys,
                workflowName: wlName.trim() || T('wizard.defaultComboName', { name: name.trim() }),
                templateId: templateChoice,
                entry,
                maxAttempts: attemptsChoice,
                contracts,
                saveWorkflow: saveAs,
                retrieval: retrievalChoice,
              })
          const result = await apiPost('task.create', payload)
          toast(T('toast.taskCreated'))
          onCreated(result.taskId)
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        } finally {
          setBusy(false)
        }
      }, [name, folder, mode, workflowId, projectFile, entry, skillKeys, wlName, contracts, saveAs, maxAttempts, templateId, toast, onCreated, protocol, retrieval])

      return h(Modal, {
        title: T('wizard.title'),
        subtitle: T('wizard.subtitle'),
        onClose,
        width: 'min(920px, calc(100vw - 48px))',
        footer: h(React.Fragment, null,
          step === 0 ? null : h(Btn, { onClick: () => setStep(step - 1), disabled: busy }, T('wizard.prev')),
          step < 2
            ? h(Btn, { kind: 'primary', disabled: !canGoNext, onClick: () => setStep(step + 1) }, T('wizard.next'))
            : h('span', { 'data-tour': 'wizard-create', style: { display: 'inline-flex' } },
              h(Btn, { kind: 'primary', disabled: busy || !canGoNext, onClick: submit }, busy ? T('common.creating') : T('wizard.create')))),
      },
      h('div', { className: 'rw-row', style: { gap: 6, marginBottom: 12, flexWrap: 'wrap' } },
        ['basic', 'workflow', 'review'].map((label, index) => h(Tag, { key: label, tone: index === step ? 'brand' : undefined }, `${index + 1} ${T(`wizard.step.${label}`)}`))),
      step === 0 ? h('div', null,
        h('div', { 'data-tour': 'wizard-name' },
          h(Field, { label: T('wizard.name') }, h('input', { className: 'rw-input', value: name, onChange: event => setName(event.target.value), placeholder: T('wizard.namePlaceholder') }))),
        h('div', { 'data-tour': 'wizard-folder' },
          h(Field, { label: T('wizard.folder'), hint: T('wizard.folderHint') },
            h(FolderField, { value: folder, onChange: setFolder }))),
        // This folder already holds a finished retrieval. Continuing it and starting
        // over are different research acts with different costs, so the user decides
        // with the earlier run's numbers in front of them.
        protocol !== null && protocol.exists === true
          ? h('div', { style: { marginTop: 12 } },
            h('div', { className: 'rw-label' }, T('wizard.retrievalTitle')),
            h('div', { className: 'rw-hint', style: { marginBottom: 8 } },
              T('wizard.retrievalFound', {
                count: Number(protocol.uniqueCount ?? 0),
                queries: Number(protocol.queryCount ?? 0),
              })),
            protocol.topic === '' ? null : h('div', { className: 'rw-hint', style: { marginBottom: 8 } }, protocol.topic),
            h('div', { className: 'rw-row', style: { gap: 8, flexWrap: 'wrap' } },
              h(Btn, {
                kind: retrieval === 'reuse' ? 'primary' : 'default',
                onClick: () => setRetrieval('reuse'),
              }, T('wizard.retrievalReuse')),
              h(Btn, {
                kind: retrieval === 'fresh' ? 'primary' : 'default',
                onClick: () => setRetrieval('fresh'),
              }, T('wizard.retrievalFresh'))),
            h('div', { className: 'rw-hint', style: { marginTop: 8 } },
              retrieval === 'reuse'
                ? T('wizard.retrievalReuseHint', { count: Number(protocol.uniqueCount ?? 0) })
                : (retrieval === 'fresh'
                  ? T('wizard.retrievalFreshHint')
                  : T('wizard.retrievalRequired')))) : null) : null,
      step === 1 ? h('div', null,
        h('div', { 'data-tour': 'wizard-mode', className: 'rw-row', style: { gap: 6, marginBottom: 8, flexWrap: 'wrap' } },
          h(Btn, { size: 'sm', kind: mode === 'builtin' ? 'primary' : 'default', onClick: () => setMode('builtin') }, T('wizard.useWorkflow')),
          h(Btn, { size: 'sm', kind: mode === 'custom' ? 'primary' : 'default', onClick: () => setMode('custom') }, T('wizard.compose')),
          h(Btn, {
            size: 'sm',
            kind: mode === 'file' ? 'primary' : 'default',
            onClick: () => setMode('file'),
          }, T('tasks.projectWorkflows'))),
        mode === 'file'
          ? h('div', { className: 'rw-col', style: { gap: 6 } },
            h('div', { className: 'rw-hint' }, T('wizard.projectWorkflows')),
            projectLoading ? h(Spinner) : null,
            projectWorkflows.length === 0 && projectLoading !== true
              ? h('div', { className: 'rw-hint' }, T('wizard.projectNone'))
              : projectWorkflows.map(entry => h('div', {
                key: entry.path,
                className: 'rw-card',
                style: {
                  cursor: entry.ok === true ? 'pointer' : 'not-allowed',
                  opacity: entry.ok === true ? 1 : 0.7,
                  borderColor: projectFile?.path === entry.path ? 'var(--dsw-alias-brand-primary)' : undefined,
                  boxShadow: projectFile?.path === entry.path ? '0 0 0 1px var(--dsw-alias-brand-primary) inset' : undefined,
                },
                onClick: () => { if (entry.ok === true) setProjectFile(entry) },
              },
              h('div', { className: 'rw-row', style: { gap: 6 } },
                h('span', { className: 'rw-name' }, entry.name),
                h(Tag, { tone: entry.ok === true ? 'ok' : 'error' }, entry.file),
                entry.ok === true ? null : h(Tag, { tone: 'warn' }, T('workflow.source.file'))),
              h('div', { className: 'rw-hint', style: { marginTop: 4 } }, entry.description || T('common.noDescription')),
              h('div', { className: 'rw-hint' }, T('wizard.stepsSummary', {
                count: entry.skillKeys.length,
                chain: entry.steps.map(step => step.title).join(' → '),
              })),
              entry.ok === true ? null : h('div', { className: 'rw-banner', 'data-tone': 'error', style: { marginTop: 6 } },
                T('wizard.projectBroken', { list: entry.problems.map(problem => problem.detail).join('; ') })))))
          : null,
        mode === 'builtin'
          ? h('div', { 'data-tour': 'wizard-list', className: 'rw-grid', style: { gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))' } },
            data.workflows.map(workflow => h('div', {
              key: workflow.id,
              className: 'rw-card',
              style: {
                cursor: 'pointer',
                borderColor: workflow.id === workflowId ? 'var(--dsw-alias-brand-primary)' : undefined,
                boxShadow: workflow.id === workflowId ? '0 0 0 1px var(--dsw-alias-brand-primary) inset' : undefined,
              },
              onClick: () => setWorkflowId(workflow.id),
            },
            h('div', { className: 'rw-row', style: { gap: 6 } },
              h('span', { className: 'rw-name' }, workflow.name),
              workflow.builtin ? h(Tag, { tone: 'brand' }, T('workflow.builtin')) : h(Tag, null, T('common.custom'))),
            h('div', { className: 'rw-hint', style: { margin: '5px 0 7px', lineHeight: '1.6', minHeight: 36 } }, workflow.description || T('common.noDescription')),
            h('div', { className: 'rw-hint' }, T('wizard.stepsSummary', { count: workflow.steps.length, chain: workflow.steps.map(step => step.title).join(' → ') })))))
          : h('div', null,
            h(SkillChainBuilder, { skills: data.skills, value: skillKeys, onChange: setSkillKeys, categories }),
            h('div', { className: 'rw-row', style: { marginTop: 10 } },
              h('input', { className: 'rw-input', value: wlName, onChange: event => setWlName(event.target.value), placeholder: T('wizard.comboName') }),
              h('label', { className: 'rw-row', style: { gap: 6, whiteSpace: 'nowrap' } },
                h('input', { type: 'checkbox', checked: saveAs, onChange: event => setSaveAs(event.target.checked) }),
                h('span', { className: 'rw-hint' }, T('wizard.saveAs'))))),
        // A chosen workflow is shown, not edited: its contract is the library's
        // text and the checklist will check exactly that. Editing here used to be a
        // dead input — the value was never applied for built-in workflows.
        mode === 'builtin'
          ? (chosen === undefined ? null : h(WorkflowPreview, { workflow: chosen, skills: data.skills }))
          : h('div', { className: 'rw-col', style: { gap: 4 } },
            h('div', { className: 'rw-section' }, T('wizard.contractsTitle')),
            h(Field, { label: T('contracts.reviewHint') },
              h('textarea', { className: 'rw-textarea', value: contracts.review, onChange: event => setContracts({ ...contracts, review: event.target.value }), placeholder: T('wizard.reviewPlaceholder') })),
            h(Field, { label: T('contracts.acceptanceHint') },
              h('textarea', { className: 'rw-textarea', value: contracts.acceptance, onChange: event => setContracts({ ...contracts, acceptance: event.target.value }), placeholder: T('wizard.acceptancePlaceholder') })),
            h(Field, { label: T('contracts.exitHint') },
              h('textarea', { className: 'rw-textarea', value: contracts.exit, onChange: event => setContracts({ ...contracts, exit: event.target.value }), placeholder: T('wizard.exitPlaceholder') })),
            // These three fields really do change what the checklist checks and what
            // the reviewer is told, so say so before someone edits them casually.
            h('div', { className: 'rw-banner', 'data-tone': 'warn', style: { marginTop: 6 } }, T('contracts.editWarning')))) : null,
      // The entry questions render on the SAME step that validates them. Putting
      // them on a later step made this step unreachable: the gate demanded answers
      // the user had no way to give yet.
      step === 1 && mode === 'builtin' ? h('div', { 'data-tour': 'wizard-entry' }, h(EntryInputForm, {
        chosen,
        entry,
        entryMissing,
        onChange: (key, value) => setEntry(previous => ({ ...previous, [key]: value })),
        maxAttempts,
        onChangeAttempts: setMaxAttempts,
        maxAttemptsFallback: data.settings.stageMaxAttempts ?? 3,
        templates: templateOptions,
        templateId,
        onTemplate: setTemplateId,
        onImportedTemplate: record => setImportedTemplates(previous => (
          previous.some(item => String(item.id) === String(record.id)) ? previous : [...previous, record]
        )),
      })) : null,
      step === 2 ? h('div', { 'data-tour': 'wizard-summary', className: 'rw-col' },
        entryDefs.length === 0 ? null : h('div', { className: 'rw-card' },
          h('div', { className: 'rw-section', style: { marginTop: 0 } }, T('wizard.entryTitle')),
          h('div', { className: 'rw-kv' },
            entryDefs.map(definition => h(React.Fragment, { key: definition.key },
              h('span', { className: 'rw-label' }, definition.label),
              String(entry[definition.key] ?? '').trim() === ''
                ? h('span', { className: 'rw-hint' }, T('wizard.entrySkipped'))
                : h('span', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, String(entry[definition.key]))))),
          h('div', { className: 'rw-hint', style: { marginTop: 6 } }, T('wizard.entryWillWrite'))),
        // The structure template is chosen by its own control, so it is recapped here
        // rather than in the entry list — the entry list is what BRIEF.md holds.
        (chosen?.skillKeys ?? []).includes('rh-review-write')
          ? h('div', { className: 'rw-card' },
            h('div', { className: 'rw-label' }, T('wizard.template')),
            h('div', { className: 'rw-name' },
              selectedTemplate === undefined ? T('wizard.templateAuto') : String(selectedTemplate.name ?? '')),
            uploadedTemplate === undefined
              ? null
              : h('div', { className: 'rw-hint', style: { marginTop: 4, wordBreak: 'break-all' } },
                T('wizard.templateFileTaken', { name: String(uploadedTemplate.name ?? '') })))
          : null,
        h('div', { className: 'rw-card' },
          h('div', { className: 'rw-label' }, T('wizard.summaryTask')),
          h('div', { className: 'rw-name', style: { fontSize: 16 } }, name.trim() || T('common.untitled')),
          h('div', { className: 'rw-mono rw-muted', style: { marginTop: 4, wordBreak: 'break-all' } }, folder || T('wizard.noFolder'))),
        h('div', { className: 'rw-card' },
          h('div', { className: 'rw-label' }, T('wizard.summaryWorkflow')),
          mode === 'builtin'
            ? h('div', { className: 'rw-name' }, chosen?.name ?? '—')
            : (mode === 'file'
              ? h('div', null,
                h('div', { className: 'rw-name' }, projectFile?.name ?? '—'),
                h('div', { className: 'rw-mono rw-hint', style: { wordBreak: 'break-all' } }, projectFile?.path ?? ''))
              : h('div', { className: 'rw-name' }, wlName.trim() || T('wizard.defaultComboName', { name: name.trim() }))),
          h('div', { className: 'rw-hint', style: { marginTop: 4 } },
            (mode === 'builtin'
              ? (chosen?.steps ?? []).map(step => step.title)
              : (mode === 'file'
                ? (projectFile?.steps ?? []).map(step => step.title)
                : skillKeys.map(key => data.skills.find(skill => skill.key === key)?.name ?? key))).join(' → ')),
          mode === 'custom' ? h('div', { className: 'rw-hint', style: { marginTop: 4 } }, saveAs ? T('wizard.savedHint') : T('wizard.notSavedHint')) : null,
          mode === 'file' ? h('div', { className: 'rw-hint', style: { marginTop: 4 } }, T('wizard.fileHint')) : null),
        h('div', { className: 'rw-banner', 'data-tone': 'warn' }, T('wizard.warning'))) : null)
    }

    // ------------------------------------------------------------------ duplicate

    /** Paths compare loosely: Windows is case-insensitive and both separators occur. */
    function sameFolderPathText(a, b) {
      const norm = value => String(value ?? '').replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
      return norm(a) !== '' && norm(a) === norm(b)
    }

    /**
     * Where a copy should start by default.
     *
     * Not the original's folder: one folder holds one task's .research record (run.json,
     * BRIEF.md and verdicts are named per stage, not per task) and every save re-mirrors
     * every task, so two tasks in one folder overwrite each other before either runs.
     */
    function suggestCopyFolder(folder) {
      const base = String(folder ?? '').trim().replace(/[\\/]+$/, '')
      if (base === '') return ''
      return `${base} - 副本`
    }

    /**
     * Copy a task's brief into a new, independent task.
     *
     * Duplicating is not forking: nothing is inherited, both tasks are peers, and the
     * copy gets its own folder.
     */
    function DuplicateDialog({ task, onClose, onDone, toast }) {
      const [name, setName] = useState(T('h.duplicate.defaultName', { name: task.name }))
      const [folder, setFolder] = useState(suggestCopyFolder(task.folder))
      const [protocol, setProtocol] = useState(null)
      const [retrieval, setRetrieval] = useState('')
      const [busy, setBusy] = useState(false)
      const shared = sameFolderPathText(folder.trim(), String(task.folder ?? '').trim())
      const entryCount = Object.keys(task.entry ?? {}).length

      // Same rule as the create wizard: an earlier retrieval plan in the target folder
      // makes "continue or start over" the user's decision, not the run's.
      useEffect(() => {
        const target = folder.trim()
        if (target === '') { setProtocol(null); setRetrieval(''); return }
        let cancelled = false
        ;(async () => {
          try {
            const result = await apiPost('project.protocol', { folder: target })
            if (cancelled) return
            setProtocol(result.exists === true ? result : null)
            setRetrieval('')
          } catch {
            if (!cancelled) { setProtocol(null); setRetrieval('') }
          }
        })()
        return () => { cancelled = true }
      }, [folder])

      const needsChoice = protocol !== null && protocol.exists === true
      const ready = name.trim() !== '' && folder.trim() !== '' && (!needsChoice || retrieval !== '')

      const submit = useCallback(async () => {
        setBusy(true)
        try {
          const result = await apiPost('task.duplicate', {
            taskId: task.id,
            name: name.trim(),
            folder: folder.trim(),
            retrieval: needsChoice ? { mode: retrieval } : { mode: 'fresh' },
          })
          toast(T('toast.taskDuplicated'))
          onDone(result.taskId)
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        } finally {
          setBusy(false)
        }
      }, [task.id, name, folder, needsChoice, retrieval, toast, onDone])

      return h(Modal, {
        title: T('duplicate.title'),
        subtitle: T('duplicate.subtitle'),
        onClose,
        width: 'min(720px, calc(100vw - 48px))',
        footer: h(React.Fragment, null,
          h(Btn, { onClick: onClose, disabled: busy }, T('common.cancel')),
          h(Btn, { kind: 'primary', onClick: submit, disabled: busy || !ready },
            busy ? T('common.creating') : T('duplicate.confirm'))),
      },
      h('div', { className: 'rw-col', style: { gap: 10 } },
        h(Field, { label: T('duplicate.name') },
          h('input', { className: 'rw-input', value: name, onChange: event => setName(event.target.value) })),
        h(Field, { label: T('duplicate.folder'), hint: T('duplicate.folderHint') },
          h(FolderField, { value: folder, onChange: setFolder })),
        h('div', { className: 'rw-hint' },
          T('duplicate.entrySummary', { count: entryCount, workflow: task.workflowName })),
        shared
          ? h('div', { className: 'rw-banner', 'data-tone': 'warn' }, T('duplicate.shareWarning'))
          : null,
        needsChoice
          ? h('div', null,
            h('div', { className: 'rw-label' }, T('wizard.retrievalTitle')),
            h('div', { className: 'rw-hint', style: { marginBottom: 8 } },
              T('wizard.retrievalFound', {
                count: Number(protocol.uniqueCount ?? 0),
                queries: Number(protocol.queryCount ?? 0),
              })),
            h('div', { className: 'rw-row', style: { gap: 8, flexWrap: 'wrap' } },
              h(Btn, {
                kind: retrieval === 'reuse' ? 'primary' : 'default',
                onClick: () => setRetrieval('reuse'),
              }, T('wizard.retrievalReuse')),
              h(Btn, {
                kind: retrieval === 'fresh' ? 'primary' : 'default',
                onClick: () => setRetrieval('fresh'),
              }, T('wizard.retrievalFresh'))))
          : null))
    }

    // ------------------------------------------------------------- group switcher

    /**
     * Enable a workflow's required groups from where the failure is reported.
     *
     * The gate is deliberate: the plugin never turns a group on by itself, because a
     * group decides which skills exist and enabling one broadens what every task in
     * this profile can reach. What was wrong was the *route* — being told "go to
     * Settings" mid-task and losing your place. So the same checkboxes live here, the
     * workflow's own groups are marked, and pressing save re-runs validation.
     */
    function GroupSwitcher({ report, data, busy, onSave, toast }) {
      const needs = Array.isArray(report?.groupNeeds) ? report.groupNeeds : []
      const all = Array.isArray(data.groups) ? data.groups : []
      const required = new Set(needs.map(need => need.key))
      const missing = needs.filter(need => need.enabled !== true)
      const [groups, setGroups] = useState(() => data.settings?.enabledGroups ?? ['core'])
      const [saving, setSaving] = useState(false)

      // Keep local selection in step with the profile: another page may have changed it.
      useEffect(() => {
        setGroups(data.settings?.enabledGroups ?? ['core'])
      }, [data.settings?.enabledGroups])

      const dirty = groups.slice().sort().join(',') !== (data.settings?.enabledGroups ?? []).slice().sort().join(',')
      const canSave = dirty && groups.length > 0 && saving !== true && busy !== true

      const save = async () => {
        setSaving(true)
        try {
          await apiPost('settings.update', {
            enabledGroups: groups,
          })
          toast(T('groups.saved'))
          await onSave()
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        } finally {
          setSaving(false)
        }
      }

      if (all.length === 0) return null
      return h('div', { className: 'rw-card', style: { marginTop: 8 } },
        h('div', { className: 'rw-row', style: { gap: 6, marginBottom: 6, flexWrap: 'wrap' } },
          h('span', { className: 'rw-name', style: { fontWeight: 500 } }, T('groups.title')),
          missing.length === 0
            ? h(Tag, { tone: 'ok' }, T('groups.allOn'))
            : h(Tag, { tone: 'error' }, T('groups.missing', { count: missing.length }))),
        h('div', { className: 'rw-hint', style: { marginBottom: 8 } }, T('groups.hint')),
        missing.length === 0 ? null : h('div', { className: 'rw-hint', style: { marginBottom: 8 } },
          T('groups.missingList', { list: missing.map(need => need.label).join('、') })),
        h('div', { className: 'rw-col', style: { gap: 2 } },
          all.map(group => {
            const needed = required.has(group.key)
            const need = needs.find(item => item.key === group.key)
            return h('label', {
              key: group.key,
              className: 'rw-check',
              style: { cursor: 'pointer' },
            },
            h('input', {
              type: 'checkbox',
              checked: groups.includes(group.key),
              onChange: event => {
                setGroups(prev => (event.target.checked
                  ? [...new Set([...prev, group.key])]
                  : prev.filter(key => key !== group.key)))
              },
            }),
            h('div', { style: { flex: 1 } },
              h('div', { className: 'rw-row', style: { gap: 6, flexWrap: 'wrap' } },
                h('span', { className: 'rw-name', style: { fontWeight: needed ? 600 : 400 } }, group.label),
                // The label the user asked for: which groups THIS workflow needs, and
                // how many of its steps each one covers.
                needed
                  ? h(Tag, { tone: need?.enabled === true ? 'brand' : 'error' },
                    need?.enabled === true
                      ? T('groups.neededBy', { count: need.skillCount })
                      : T('groups.neededOff', { count: need.skillCount }))
                  : null,
                h('span', { className: 'rw-hint' }, T('settings.groupsCount', { count: group.count }))),
              needed && Array.isArray(need?.skills) && need.skills.length > 0
                ? h('div', { className: 'rw-hint', style: { marginTop: 2 } }, need.skills.join('、'))
                : null))
          })),
        h('div', { className: 'rw-row', style: { justifyContent: 'flex-end', gap: 8, marginTop: 8, flexWrap: 'wrap' } },
          h(Btn, {
            size: 'sm',
            onClick: () => setGroups(prev => [...new Set([...prev, ...needs.map(need => need.key)])]),
            disabled: missing.length === 0 || saving === true,
          }, T('groups.enableRequired', { count: missing.length })),
          h(Btn, { size: 'sm', kind: 'primary', onClick: save, disabled: !canSave },
            saving ? T('common.saving') : T('groups.save'))) )
    }

    // ------------------------------------------------------------------- run feed

    /**
     * The live run feed.
     *
     * Shown in place of the pre-flight report once the checklist is confirmed: from that
     * moment the report has no value and what the reader wants is the run itself.
     *
     * Two behaviours worth naming:
     *   - it polls cheaply (`task.feed` returns only entries past a cursor), and a failed
     *     poll is silent — the feed must never turn into an error banner over a healthy run;
     *   - it stays pinned to the newest line unless the user has scrolled up, so reading
     *     back through history is not fought by the auto-scroll.
     */
    /**
     * A feed timestamp in the reader's own clock.
     *
     * `at` is an ISO string with a zone (`…Z`), and slicing it prints UTC. The user reads the
     * feed while watching their own clock, so the two must agree.
     */
    function formatFeedTime(at) {
      const value = String(at ?? '')
      if (value === '') return ''
      const parsed = new Date(value)
      if (Number.isNaN(parsed.getTime())) return value.slice(11, 19)
      const pad = number => String(number).padStart(2, '0')
      // Milliseconds included: streaming rows arrive in bursts within the same second.
      return pad(parsed.getHours()) + ':' + pad(parsed.getMinutes()) + ':' + pad(parsed.getSeconds()) + '.' + String(parsed.getMilliseconds()).padStart(3, '0')
    }

    // ------------------------------------------------------------ feed markdown
    //
    // Narration is model output, and model output is markdown: headings, bold labels,
    // links and GFM pipe tables. It used to be drawn as one plain-text string joined
    // from the stream, so a table read as `| 图 | 位置 | 结论 | N ||---|---|---|…` or,
    // worse, lost its row breaks entirely. This is a small renderer for the subset
    // models actually emit — no dependency, no raw HTML, inline markup becomes React
    // elements so every character is escaped by React itself.

    /** Link schemes that may become a real anchor. Everything else is shown as text. */
    const MD_SAFE_SCHEME = /^(?:https?:|mailto:)/i
    /** Where a legacy, newline-less stream row clearly starts a new markdown block. */
    const MD_BLOCK_START = /^(?:#{1,6}\s|[-*+]\s+\S|\d{1,3}[.)]\s|>|```|~~~|\|)/
    /** A line that is nothing but a bold label (“**1. 论证量核算**”). */
    const MD_STANDALONE_BOLD = /^\*\*[^*\n]+\*\*\s*$/

    /** Split one pipe-table row into trimmed cells, honouring `\|` escapes. */
    function mdSplitRow(line) {
      let raw = String(line ?? '').trim()
      if (raw.startsWith('|')) raw = raw.slice(1)
      if (raw.endsWith('|') && !raw.endsWith('\\|')) raw = raw.slice(0, -1)
      const cells = []
      let current = ''
      for (let index = 0; index < raw.length; index += 1) {
        const ch = raw[index]
        if (ch === '\\' && raw[index + 1] === '|') { current += '|'; index += 1; continue }
        if (ch === '|') { cells.push(current.trim()); current = ''; continue }
        current += ch
      }
      cells.push(current.trim())
      return cells
    }

    /** True for the `|---|---|:---:|` line under a table header. */
    function mdIsDelimiterRow(line) {
      const text = String(line ?? '')
      if (!text.includes('|')) return false
      const cells = mdSplitRow(text)
      return cells.length > 0 && cells.every(cell => /^:?-+:?$/.test(cell))
    }

    /** True when a line opens a markdown block that cannot continue a paragraph. */
    function mdStartsBlock(lines, index) {
      const line = String(lines[index] ?? '')
      if (/^\s{0,3}(?:#{1,6}\s|>|```|~~~)/.test(line)) return true
      if (/^\s{0,3}(?:[-*+]\s+\S|\d{1,3}[.)]\s+\S)/.test(line)) return true
      if (/^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/.test(line)) return true
      if (line.includes('|') && index + 1 < lines.length && mdIsDelimiterRow(lines[index + 1])) return true
      return false
    }

    /**
     * One block of markdown as tree nodes: `{ type, ... }`.
     *
     * Deliberately forgiving: a paragraph is interrupted by any recognizable block,
     * with or without the blank line GFM asks for. Streamed narration is often glued
     * across line breaks in older records, so strictness would only turn formatting
     * back into a wall of pipes and asterisks.
     */
    function mdBlocks(source) {
      const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n')
      const blocks = []
      const total = lines.length
      let index = 0
      while (index < total) {
        const line = lines[index]
        if (line.trim() === '') { index += 1; continue }
        // Fenced code block.
        const fence = /^\s{0,3}(`{3,}|~{3,})\s*([^\s`]*)\s*$/.exec(line)
        if (fence !== null) {
          const mark = fence[1]
          const closing = new RegExp(`^\\s{0,3}${mark[0] === '`' ? '`' : '~'}{${mark.length},}\\s*$`)
          const code = []
          index += 1
          while (index < total && !closing.test(lines[index])) { code.push(lines[index]); index += 1 }
          if (index < total) index += 1
          blocks.push({ type: 'code', lang: fence[2], text: code.join('\n') })
          continue
        }
        // ATX heading (# … ######).
        const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line)
        if (heading !== null) {
          blocks.push({ type: 'heading', level: Math.min(4, heading[1].length), text: heading[2] })
          index += 1
          continue
        }
        // Horizontal rule.
        if (/^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/.test(line)) {
          blocks.push({ type: 'hr' })
          index += 1
          continue
        }
        // GFM pipe table: header row, delimiter row, body rows.
        if (line.includes('|') && index + 1 < total && mdIsDelimiterRow(lines[index + 1])) {
          const header = mdSplitRow(line)
          const align = mdSplitRow(lines[index + 1]).map(cell => (cell.startsWith(':') && cell.endsWith(':')
            ? 'center'
            : (cell.endsWith(':') ? 'right' : 'left')))
          index += 2
          const rows = []
          while (index < total && lines[index].trim() !== ''
            && lines[index].includes('|')
            && !/^\s{0,3}(?:#{1,6}\s|```|~~~|>)/.test(lines[index])) {
            rows.push(mdSplitRow(lines[index]))
            index += 1
          }
          blocks.push({ type: 'table', header, align, rows })
          continue
        }
        // Blockquote: group consecutive `>` lines and parse the inside as markdown.
        if (/^\s{0,3}>\s?/.test(line)) {
          const inner = []
          while (index < total && /^\s{0,3}>\s?/.test(lines[index])) {
            inner.push(lines[index].replace(/^\s{0,3}>\s?/, ''))
            index += 1
          }
          blocks.push({ type: 'quote', children: mdBlocks(inner.join('\n')) })
          continue
        }
        // List: items, their continuation lines, and indented child lists.
        if (/^(\s*)([-*+]|\d{1,3}[.)])\s+\S/.test(line)) {
          const parsed = mdList(lines, index)
          blocks.push(parsed.list)
          index = parsed.next
          continue
        }
        // Paragraph: up to the next blank line or the next recognizable block.
        const paragraph = [line]
        index += 1
        while (index < total && lines[index].trim() !== '' && !mdStartsBlock(lines, index)) {
          paragraph.push(lines[index])
          index += 1
        }
        blocks.push({ type: 'paragraph', text: paragraph.join('\n') })
      }
      return blocks
    }

    /**
     * Parse a list (flat or nested by indentation) starting at `start`.
     * Returns `{ list, next }` where `list` is `{ type:'list'|'listgroup', ... }`.
     */
    function mdList(lines, start) {
      const roots = []
      const stack = []
      let lastItem = null
      let index = start
      const markerOf = line => /^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$/.exec(line)
      while (index < lines.length) {
        const line = lines[index]
        const marker = markerOf(line)
        if (marker !== null) {
          const indent = marker[1].replace(/\t/g, '    ').length
          const ordered = /^\d/.test(marker[2])
          while (stack.length > 0 && indent < stack[stack.length - 1].indent) stack.pop()
          let top = stack[stack.length - 1]
          if (top === undefined) {
            top = { indent, ordered, items: [] }
            roots.push(top)
            stack.push(top)
          } else if (indent > top.indent) {
            const child = { indent, ordered, items: [] }
            if (lastItem === null) break
            lastItem.children.push(child)
            stack.push(child)
            top = child
          }
          const item = { text: marker[3], children: [] }
          top.items.push(item)
          lastItem = item
          index += 1
          continue
        }
        if (line.trim() === '') {
          let ahead = index + 1
          while (ahead < lines.length && lines[ahead].trim() === '') ahead += 1
          if (ahead < lines.length && markerOf(lines[ahead]) !== null) { index = ahead; continue }
          break
        }
        if (mdStartsBlock(lines, index)) break
        if (lastItem === null) break
        // A continuation line stays with the item it follows (soft break).
        lastItem.text += '\n' + line.trim()
        index += 1
      }
      const lists = roots.map(root => ({ type: 'list', ordered: root.ordered, items: root.items }))
      if (lists.length === 0) return { list: { type: 'list', ordered: false, items: [] }, next: index }
      return { list: lists.length === 1 ? lists[0] : { type: 'listgroup', lists }, next: index }
    }

    /** Inline markdown → array of strings and React elements. */
    function mdInline(text, prefix, allowLinks = true) {
      const source = String(text ?? '')
      const out = []
      let literal = ''
      let keyIndex = 0
      const nextKey = () => `${prefix}-i${keyIndex++}`
      const flush = () => { if (literal !== '') { out.push(literal); literal = '' } }
      const push = node => { flush(); out.push(node) }
      const children = (value, tag) => mdInline(value, `${prefix}-${tag}${keyIndex++}`, allowLinks)
      const anchor = (label, rawHref) => {
        const href = String(rawHref ?? '').trim().replace(/^</, '').replace(/>$/, '')
        if (MD_SAFE_SCHEME.test(href)) {
          // Link text never nests another link: an autolink's text IS its URL, so parsing
          // it again as a URL would recurse forever.
          return h('a', { key: nextKey(), className: 'rw-md-link', href, target: '_blank', rel: 'noopener noreferrer' }, mdInline(label === '' ? href : label, `${prefix}-l${keyIndex++}`, false))
        }
        // Local paths are file references, not navigable URLs in this pane. Show the
        // label, keep the full path on hover, and never invent a href scheme.
        return h('span', { key: nextKey(), className: 'rw-md-filelink', title: href }, mdInline(label === '' ? href : label, `${prefix}-f${keyIndex++}`, false))
      }
      const patterns = [
        // Every pattern is sticky: it either matches AT the scan position or not at all.
        // A non-sticky regex would always return its first match in the whole message,
        // so a second bold run after the first was skipped and stayed as literal `**`.
        { re: /(`+)([^`][\s\S]*?)\1/y, build: match => { const value = match[2].replace(/^ | $/g, ''); return h('code', { key: nextKey(), className: 'rw-md-code' }, value) } },
        { link: true, re: /!\[([^\]]*)\]\((<[^>\n]+>|[^)\s]+)(?:\s+"[^"]*")?\)/y, build: match => anchor(match[1] === '' ? '图片' : `图片：${match[1]}`, match[2]) },
        { link: true, re: /\[([^\]]+)\]\((<[^>\n]+>|[^)\s]+)(?:\s+"[^"]*")?\)/y, build: match => anchor(match[1], match[2]) },
        { re: /\*\*([^*\n][^\n]*?)\*\*/y, build: match => h('strong', { key: nextKey(), className: 'rw-md-strong' }, children(match[1], 's')) },
        { re: /~~([^~\n]+)~~/y, build: match => h('del', { key: nextKey(), className: 'rw-md-del' }, children(match[1], 'd')) },
        { re: /\*([^*\n]+)\*/y, build: match => h('em', { key: nextKey(), className: 'rw-md-em' }, children(match[1], 'e')) },
        { link: true, re: /<((?:https?:\/\/|mailto:)[^>\s]+)>/y, build: match => anchor(match[1], match[1]) },
        // A bare URL stops before sentence punctuation so `见 https://a.b/c。` keeps `。`.
        { link: true, re: /https?:\/\/[^\s<>()]*[^\s<>().,;:!?，。；：！？）】》]/y, build: match => anchor(match[0], match[0]) },
        { re: /\\([\\`*_{}\[\]()#+\-.!|~>])/y, raw: true, build: match => match[1] },
      ]
      let index = 0
      while (index < source.length) {
        const ch = source[index]
        if (ch === '\n') {
          push(h('br', { key: nextKey(), className: 'rw-md-br' }))
          index += 1
          continue
        }
        let matched = false
        for (const pattern of patterns) {
          if (pattern.link === true && allowLinks !== true) continue
          pattern.re.lastIndex = index
          const match = pattern.re.exec(source)
          if (match === null || match.index !== index) continue
          const built = pattern.build(match)
          if (pattern.raw === true) literal += String(built ?? '')
          else if (built !== null && built !== undefined) push(built)
          index += match[0].length
          matched = true
          break
        }
        if (matched) continue
        literal += ch
        index += 1
      }
      flush()
      return out
    }

    function mdRenderList(list, key) {
      const tag = list.ordered === true ? 'ol' : 'ul'
      return h(tag, { key, className: 'rw-md-list' }, (list.items ?? []).map((item, index) => {
        const text = String(item.text ?? '')
          .replace(/^\[ \]\s+/, '☐ ')
          .replace(/^\[[xX]\]\s+/, '☑ ')
        return h('li', { key: `${key}-${index}`, className: 'rw-md-li' },
          h('span', { className: 'rw-md-li-text' }, mdInline(text, `${key}-${index}-t`)),
          (item.children ?? []).map((child, childIndex) => mdRenderList(child, `${key}-${index}-c${childIndex}`)))
      }))
    }

    function mdRenderTable(block, key) {
      const columns = Math.max(block.header.length, 0, ...block.rows.map(row => row.length))
      const alignAt = index => block.align?.[index] ?? 'left'
      const styleAt = index => (alignAt(index) === 'left' ? undefined : { textAlign: alignAt(index) })
      return h('div', { key, className: 'rw-md-tablewrap' },
        h('table', { className: 'rw-md-table' },
          h('thead', null, h('tr', null, Array.from({ length: columns }, (_, column) => h('th', {
            key: `h${column}`,
            style: styleAt(column),
            className: 'rw-md-th',
          }, mdInline(block.header[column] ?? '', `${key}-h${column}`))))),
          h('tbody', null, block.rows.map((row, rowIndex) => h('tr', { key: `r${rowIndex}`, className: 'rw-md-tr' },
            Array.from({ length: columns }, (_, column) => h('td', {
              key: `c${column}`,
              style: styleAt(column),
              className: 'rw-md-td',
            }, mdInline(row[column] ?? '', `${key}-r${rowIndex}c${column}`))))))))
    }

    function mdRenderBlocks(blocks, prefix = 'md') {
      return (blocks ?? []).map((block, index) => {
        const key = `${prefix}-${index}`
        switch (block.type) {
          case 'heading': {
            const level = Math.min(4, Math.max(1, Number(block.level) || 1))
            return h(`h${level}`, { key, className: `rw-md-h rw-md-h${level}` }, mdInline(block.text, key))
          }
          case 'paragraph': return h('p', { key, className: 'rw-md-p' }, mdInline(block.text, key))
          case 'code': return h('pre', { key, className: 'rw-md-pre' }, h('code', { className: 'rw-md-codeblock' }, String(block.text ?? '')))
          case 'hr': return h('hr', { key, className: 'rw-md-hr' })
          case 'quote': return h('blockquote', { key, className: 'rw-md-quote' }, mdRenderBlocks(block.children, key))
          case 'list': return mdRenderList(block, key)
          case 'listgroup': return h(React.Fragment, { key }, block.lists.map((list, listIndex) => mdRenderList(list, `${key}-${listIndex}`)))
          case 'table': return mdRenderTable(block, key)
          default: return null
        }
      })
    }

    /** Narrated markdown, cached by text: a poll re-renders the same units every 1.5 s. */
    const MD_CACHE = new Map()
    function renderFeedMarkdown(text) {
      const source = String(text ?? '')
      if (source.trim() === '') return []
      const cached = MD_CACHE.get(source)
      if (cached !== undefined) return cached
      let tree
      try {
        tree = mdRenderBlocks(mdBlocks(source), 'md')
      } catch {
        tree = [h('p', { key: 'md-fallback', className: 'rw-md-p' }, source)]
      }
      if (MD_CACHE.size >= 500) MD_CACHE.clear()
      MD_CACHE.set(source, tree)
      return tree
    }

    /** Activity kinds that are volume, not decisions. */
    const FEED_MECHANICAL_KINDS = new Set(['tool', 'command', 'read', 'write', 'search'])
    /** Protocol and stream bookkeeping: nobody reads it while watching a run. */
    const FEED_NOISE_KINDS = new Set(['other', 'context'])
    /** Reasoning: long, and read afterwards rather than while waiting. */
    const FEED_THOUGHT_KINDS = new Set(['thought'])
    /** How much of one narration block shows before it needs opening. */
    const FEED_TEXT_LIMIT = 900
    /** Literal keys: a template string would hide them from the dictionary checker. */
    const FEED_KIND_KEYS = {
      tool: 'feed.kind.tool',
      read: 'feed.kind.read',
      write: 'feed.kind.write',
      command: 'feed.kind.command',
      search: 'feed.kind.search',
    }

    /**
     * Fold the raw feed into what a person watching a run can actually read.
     *
     * Measured on one real stage: 19,167 rows — 16,417 reasoning, 1,856 tool/command/file
     * rows, 589 protocol frames, 259 narration rows. Reasoning and tool rows ALTERNATE, so
     * merging only exact runs barely helps; what a reader needs is the shape of a
     * transcript: narration stays, and everything mechanical between two narration lines or
     * two decisions becomes one strip that opens on click.
     *
     * So a unit is either one narration block, one decision, or one "activity" strip that
     * accumulates reasoning + tools + protocol frames until the next paragraph or decision.
     * Nothing is deleted: `.research/run-feed.jsonl` remains the complete record.
     */
    function groupFeed(entries) {
      const units = []
      for (const entry of entries ?? []) {
        const kind = String(entry?.kind ?? 'other')
        const mechanical = FEED_THOUGHT_KINDS.has(kind)
          || FEED_MECHANICAL_KINDS.has(kind)
          || FEED_NOISE_KINDS.has(kind)
        const type = mechanical ? 'activity' : (kind === 'analysis' ? 'text' : 'event')
        if (type === 'event') {
          units.push({ type: 'event', key: `e-${entry.seq}`, entry })
          continue
        }
        const last = units[units.length - 1]
        if (last !== undefined && last.type === type) {
          last.entries.push(entry)
          last.lastSeq = entry.seq
          continue
        }
        units.push({ type, key: `${type}-${entry.seq}`, entries: [entry], firstSeq: entry.seq, lastSeq: entry.seq })
      }
      return units
    }

    /**
     * One narration unit as its original markdown.
     *
     * Sentences were split at terminators and are joined back with nothing — that is
     * exact. Newer rows also keep the newline that ended a line (see lib/run-feed.js);
     * older rows lost it, so when the previous line is a block that must end on its
     * own (heading, table row, standalone bold label) or the next piece clearly starts
     * a block (list item, heading, table row), a line break is restored. Without that,
     * an old table stayed one pipe-filled line forever.
     */
    function feedText(unit) {
      let out = ''
      for (const entry of unit?.entries ?? []) {
        const piece = String(entry?.title ?? '')
        if (piece === '') continue
        if (out !== '' && !out.endsWith('\n')) {
          const lastLine = out.slice(out.lastIndexOf('\n') + 1)
          const startsBlock = MD_BLOCK_START.test(piece.trimStart()) || MD_STANDALONE_BOLD.test(piece.trim())
          const endedBlock = /^(?:#{1,6}\s|```|~~~|\|)/.test(lastLine.trimStart()) || MD_STANDALONE_BOLD.test(lastLine.trim())
          if (startsBlock || endedBlock) out += '\n'
        }
        out += piece
      }
      return out
    }

    /** "思考 128 段 · 工具 45 次（读 20 · 写 5）· 协议 3 条" for one activity strip. */
    function feedActivityLabel(unit) {
      const counts = new Map()
      for (const entry of unit?.entries ?? []) {
        const kind = String(entry?.kind ?? 'other')
        counts.set(kind, (counts.get(kind) ?? 0) + 1)
      }
      const thought = counts.get('thought') ?? 0
      const noise = (counts.get('other') ?? 0) + (counts.get('context') ?? 0)
      const kinds = ['tool', 'read', 'write', 'command', 'search']
        .filter(kind => (counts.get(kind) ?? 0) > 0)
        .map(kind => T(FEED_KIND_KEYS[kind], { count: counts.get(kind) }))
      const tools = ['tool', 'read', 'write', 'command', 'search']
        .reduce((sum, kind) => sum + (counts.get(kind) ?? 0), 0)
      const parts = []
      if (thought > 0) parts.push(T('feed.thoughtCount', { count: thought }))
      if (tools > 0) parts.push(T('feed.toolsCount', { count: tools, kinds: kinds.join(' · ') }))
      if (noise > 0) parts.push(T('feed.noiseCount', { count: noise }))
      return parts.join(' · ')
    }

    /** How many raw rows an opened strip lists before it points at the file instead. */
    const FEED_DETAIL_LIMIT = 300

    /**
     * Draw folded units.
     *
     * Extracted from `RunFeed` for one reason: the offline render test can hand it a fixed
     * unit list and count what a reader would actually see, without a run or a poll.
     */
    function FeedUnits({ units, openKeys, onToggle, diagnostics }) {
      const opened = openKeys ?? new Set()
      const rows = []
      let hiddenNoise = 0
      for (const unit of units ?? []) {
        const open = opened.has(unit.key) === true
        if (unit.type === 'event') {
          const entry = unit.entry
          const detail = String(entry?.detail ?? '')
          rows.push(h('div', {
            key: unit.key,
            className: 'rw-feed-row',
            'data-kind': entry?.kind,
            'data-level': entry?.level,
            'data-open': open ? '1' : '0',
            onClick: detail === '' ? undefined : () => onToggle(unit.key),
            style: { cursor: detail === '' ? 'default' : 'pointer' },
          },
          h('span', { className: 'rw-feed-time' }, formatFeedTime(entry?.at)),
          detail === '' ? null : h('span', { className: 'rw-feed-caret', 'aria-hidden': true }, open ? '▾' : '▸'),
          h('span', { className: 'rw-feed-title' }, String(entry?.title ?? '')),
          open && detail !== '' ? h('div', { className: 'rw-feed-detail' }, detail) : null))
          continue
        }
        if (unit.type === 'text') {
          // Narration is the thing to read, so it stays visible — as a paragraph, with the
          // tail behind "展开" only when it is too long to scan. It is markdown: render
          // headings, lists, tables and inline code as such instead of showing source.
          const text = feedText(unit)
          if (text.trim() === '') continue
          const long = text.length > FEED_TEXT_LIMIT
          rows.push(h('div', { key: unit.key, className: 'rw-feed-prose', 'data-kind': 'analysis' },
            // The whole document is rendered in both states; the collapsed state is a
            // height clamp with a fade, not a character slice. Slicing the source in the
            // middle of a table row or a code fence is exactly what produced half-rendered
            // markdown in the preview.
            h('div', { className: 'rw-feed-prose-text' },
              h('div', { className: 'rw-md', 'data-clamped': long && open !== true ? '1' : '0' }, renderFeedMarkdown(text))),
            long
              ? h('button', {
                className: 'rw-feed-more',
                type: 'button',
                onClick: () => onToggle(unit.key),
              }, open === true ? T('feed.collapse') : T('feed.expand'))
              : null))
          continue
        }
        // One activity strip. Protocol frames only join it when diagnostics are on; while
        // they are off they are counted in the footer instead of being shown or dropped.
        const kept = diagnostics === true
          ? unit.entries
          : unit.entries.filter(entry => !FEED_NOISE_KINDS.has(String(entry?.kind ?? '')))
        if (kept.length === 0) {
          hiddenNoise += unit.entries.length
          continue
        }
        const listed = kept.slice(-FEED_DETAIL_LIMIT)
        const detail = listed.map(entry => `${formatFeedTime(entry.at)}  ${String(entry.title ?? '')}`).join('\n')
          + (kept.length > listed.length ? `\n${T('feed.detailTruncated', { count: kept.length - listed.length })}` : '')
        rows.push(h('div', {
          key: unit.key,
          className: 'rw-feed-row',
          'data-kind': 'activity',
          'data-level': 'muted',
          'data-open': open ? '1' : '0',
          onClick: () => onToggle(unit.key),
          style: { cursor: 'pointer' },
        },
        h('span', { className: 'rw-feed-time' }, formatFeedTime((kept[0] ?? unit.entries[0])?.at)),
        h('span', { className: 'rw-feed-caret', 'aria-hidden': true }, open ? '▾' : '▸'),
        h('span', { className: 'rw-feed-title' }, feedActivityLabel({ entries: kept })),
        open ? h('div', { className: 'rw-feed-detail' }, detail) : null))
      }
      if (hiddenNoise > 0) {
        rows.push(h('div', { key: 'feed-noise-hidden', className: 'rw-feed-row', 'data-kind': 'noise', 'data-level': 'muted' },
          h('span', { className: 'rw-feed-title' }, T('feed.noiseHidden', { count: hiddenNoise }))))
      }
      return h('div', null, rows)
    }

    function RunFeed({ taskId, running, onDone, onShowChecklist }) {
      const [entries, setEntries] = useState([])
      const [pinned, setPinned] = useState(true)
      // Which folded units the reader has opened, keyed by the unit's first entry.
      const [openUnits, setOpenUnits] = useState(() => new Set())
      // Protocol frames are off until asked for: they describe the transport, not the work.
      const [diagnostics, setDiagnostics] = useState(false)
      const [feed, setFeed] = useState({ running: running === true, status: null })
      const cursor = useRef(0)
      const boxRef = useRef(null)
      const doneRef = useRef(false)

      // The poll must have a STABLE identity. It used to close over `onDone`, which the
      // parent recreates on every render, so the mount effect re-ran constantly: entries were
      // emptied, the cursor was reset to 0, and everything was fetched again. That is the
      // "two rows, then four, then two" flicker and the flashing after a run ended.
      const stateRef = useRef({ taskId, onDone })
      stateRef.current = { taskId, onDone }

      const poll = useCallback(async () => {
        const id = stateRef.current.taskId
        try {
          const result = await apiPost('task.feed', { taskId: id, cursor: cursor.current })
          if (result?.ok !== true) return
          const incoming = Array.isArray(result.entries) ? result.entries : []
          if (incoming.length > 0) {
            // Merge by seq: a poll that overlaps a re-mount must not duplicate rows.
            cursor.current = Math.max(cursor.current, Number(result.cursor) || 0)
            setEntries(prev => {
              const seen = new Set(prev.map(entry => entry.seq))
              const fresh = incoming.filter(entry => !seen.has(entry.seq))
              if (fresh.length === 0) return prev
              // A fold compresses this list before it is drawn, so keeping more history is
              // cheap and a long stage no longer loses its beginning to the render window.
              return [...prev, ...fresh].slice(-6000)
            })
          }
          setFeed(prev => {
            const next = { running: result.running === true, status: result.status ?? null }
            return prev.running === next.running && prev.status === next.status ? prev : next
          })
          if (result.running !== true && doneRef.current === false) {
            doneRef.current = true
            stateRef.current.onDone?.()
          }
        } catch { /* a dropped poll is not an event */ }
      }, [])

      // Re-mount only when the task changes: that is the only time the feed restarts.
      useEffect(() => {
        cursor.current = 0
        doneRef.current = false
        setEntries([])
        setPinned(true)
        poll()
        const timer = setInterval(poll, 1500)
        return () => clearInterval(timer)
      }, [taskId, poll])

      useEffect(() => {
        const box = boxRef.current
        if (box === null || pinned !== true) return
        box.scrollTop = box.scrollHeight
      }, [entries, pinned])

      const onScroll = event => {
        const box = event.target
        const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 24
        if (nearBottom !== pinned) setPinned(nearBottom)
      }

      const toggleUnit = key => {
        setOpenUnits(prev => {
          const next = new Set(prev)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
      }

      const units = useMemo(() => groupFeed(entries), [entries])

      return h('div', null,
        h('div', { className: 'rw-row', style: { gap: 8, flexWrap: 'wrap', marginBottom: 6 } },
          h('span', { className: 'rw-label' }, T('feed.title')),
          h(Tag, { tone: feed.running === true ? 'brand' : 'ok' },
            feed.running === true ? T('feed.running') : T('feed.idle')),
          h('span', { className: 'rw-hint' }, T('feed.countFolded', { raw: entries.length, lines: units.length })),
          h('div', { className: 'rw-spacer' }),
          // The raw protocol stream is one click away, never in the way.
          h(Btn, {
            size: 'sm',
            kind: diagnostics === true ? 'primary' : 'default',
            onClick: () => setDiagnostics(current => current !== true),
          }, diagnostics === true ? T('feed.hideDiagnostics') : T('feed.showDiagnostics')),
          pinned === true
            ? null
            : h(Btn, {
              size: 'sm',
              onClick: () => {
                setPinned(true)
                const box = boxRef.current
                if (box !== null) box.scrollTop = box.scrollHeight
              },
            }, T('feed.jumpLatest')),
          typeof onShowChecklist === 'function'
            ? h(Btn, { size: 'sm', onClick: onShowChecklist }, T('feed.showChecklist'))
            : null),
        h('div', { className: 'rw-hint', style: { marginBottom: 6 } }, T('feed.hintStream')),
        h('div', { className: 'rw-feed', ref: boxRef, onScroll },
          entries.length === 0
            ? h('div', { className: 'rw-hint' }, T('feed.empty'))
            : h(FeedUnits, {
              units,
              openKeys: openUnits,
              onToggle: toggleUnit,
              diagnostics,
            })))
    }

    // ------------------------------------------------------------------ dialogs

    /**
     * One dialog at a time, drawn by the panel itself.
     *
     * window.prompt does not exist in the Electron shell this panel runs in: it returns null
     * without rendering anything, so every button that asked for a reason hit
     * "if (reason === null) return" and looked dead. window.confirm is unreliable for the same
     * reason. These helpers replace both, and the dialog enforces a minimum length instead of
     * trusting each caller.
     */
    let dialogDeliver = null
    let dialogSeq = 0

    function askDialog(request) {
      return new Promise(resolve => {
        // No host mounted (tests, or a torn-down panel): refuse rather than hang forever.
        if (typeof dialogDeliver !== 'function') { resolve(null); return }
        dialogSeq += 1
        dialogDeliver({ ...request, seq: dialogSeq, resolve })
      })
    }

    /** Ask for a free-text reason. Resolves with the trimmed text, or null when cancelled. */
    function askReason({ title, hint, placeholder, minLength = 10, initial = '' }) {
      return askDialog({ kind: 'text', title, hint, placeholder, minLength, initial })
    }

    /** Ask a yes/no question. Resolves true only on confirm. */
    function askConfirm({ title, hint, confirmLabel, danger = false }) {
      return askDialog({ kind: 'confirm', title, hint, confirmLabel, danger })
    }

    /** Renders whichever dialog is pending. Mounted once, at the panel root. */
    function DialogHost() {
      const [request, setRequest] = useState(null)
      const [value, setValue] = useState('')

      useEffect(() => {
        dialogDeliver = next => {
          setValue(String(next.initial ?? ''))
          setRequest(next)
        }
        return () => { dialogDeliver = null }
      }, [])

      const close = result => {
        const pending = request
        setRequest(null)
        setValue('')
        if (pending !== null && pending !== undefined) pending.resolve(result)
      }

      const minLength = request === null ? 0 : Number(request.minLength ?? 0)
      const tooShort = request !== null && request.kind === 'text' && value.trim().length < minLength

      const submit = () => {
        if (request === null) return
        if (request.kind === 'confirm') { close(true); return }
        if (tooShort) return
        close(value.trim())
      }

      useEffect(() => {
        if (request === null) return undefined
        const onKey = event => {
          if (event.key === 'Escape') { event.preventDefault(); close(null) }
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); submit() }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      })

      if (request === null) return null

      const children = [h('div', { key: 'title', style: { fontWeight: 600, marginBottom: 6 } }, String(request.title ?? ''))]
      if (request.hint !== undefined && request.hint !== '') {
        children.push(h('div', { key: 'hint', className: 'rw-hint', style: { marginBottom: 8 } }, String(request.hint)))
      }
      if (request.kind === 'text') {
        children.push(h('textarea', {
          key: 'input',
          className: 'rw-textarea',
          style: { minHeight: 84 },
          autoFocus: true,
          placeholder: String(request.placeholder ?? ''),
          value,
          onChange: event => setValue(event.target.value),
        }))
      }
      if (tooShort) {
        children.push(h('div', { key: 'min', className: 'rw-hint', style: { marginTop: 4 } },
          T('dialog.minLength', { min: minLength, count: value.trim().length })))
      }
      children.push(h('div', { key: 'actions', className: 'rw-row', style: { justifyContent: 'flex-end', gap: 8, marginTop: 10 } },
        h(Btn, { size: 'sm', onClick: () => close(null) }, T('dialog.cancel')),
        h(Btn, {
          size: 'sm',
          kind: request.danger === true ? undefined : 'primary',
          disabled: tooShort,
          onClick: submit,
        }, String(request.confirmLabel ?? T('dialog.confirm')))))

      return h('div', { className: 'rw-dialog-backdrop', onClick: () => close(null) },
        h('div', {
          className: 'rw-dialog',
          role: 'dialog',
          'aria-modal': 'true',
          onClick: event => event.stopPropagation(),
        }, children))
    }

    // ------------------------------------------------------------------ debugging

    /**
     * Start a debugging pass over a completed task.
     *
     * Kept as a dialog rather than an immediate action because the copy costs disk and the
     * user should see which folder is about to hold it.
     */
    function DebugDialog({ task, onClose, onDone, toast }) {
      const [name, setName] = useState(T('h.debug.defaultName', { name: task.name }))
      const [folder, setFolder] = useState(suggestDebugFolder(task.folder))
      const [busy, setBusy] = useState(false)
      const ready = name.trim() !== '' && folder.trim() !== ''

      const submit = useCallback(async () => {
        setBusy(true)
        try {
          const result = await apiPost('task.debugTask', { taskId: task.id, name: name.trim(), folder: folder.trim() })
          toast(T('toast.debugCreated'))
          onDone(result.taskId)
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        } finally {
          setBusy(false)
        }
      }, [task.id, name, folder, toast, onDone])

      return h(Modal, {
        title: T('debug.title'),
        subtitle: T('debug.subtitle'),
        onClose,
        width: 'min(680px, calc(100vw - 48px))',
        footer: h(React.Fragment, null,
          h(Btn, { onClick: onClose, disabled: busy }, T('common.cancel')),
          h(Btn, { kind: 'primary', disabled: busy || !ready, onClick: submit },
            busy ? T('common.creating') : T('debug.start'))),
      },
      h('div', { className: 'rw-col', style: { gap: 10 } },
        h(Field, { label: T('debug.name') },
          h('input', { className: 'rw-input', value: name, onChange: event => setName(event.target.value) })),
        h(Field, { label: T('debug.folder'), hint: T('debug.folderHint') },
          h(FolderField, { value: folder, onChange: setFolder })),
        h('div', { className: 'rw-hint' }, T('debug.copiesHint', { name: task.name }))))
    }

    /** Sibling folder for a copy of the finished work. */
    function suggestDebugFolder(folder) {
      const base = String(folder ?? '').trim().replace(/[\\/]+$/, '')
      if (base === '') return ''
      return base + ' - 调试'
    }

    // ------------------------------------------------------------------ debugging

    /**
     * The colour each kind paints with, kept in one place.
     *
     * The document tints marked text per kind, and the legend has to name the same colour —
     * two separate lists would drift apart the first time a kind is added.
     */
    const MARK_LEGEND_COLOR = {
      'info-error': 'var(--dsw-alias-state-error-primary)',
      'needs-work': 'var(--dsw-alias-state-warn-primary)',
      'delete': 'var(--dsw-alias-state-error-primary)',
      'format': 'var(--dsw-alias-state-idle-primary)',
      'table': 'var(--dsw-alias-brand-primary)',
      'image': 'var(--dsw-alias-state-success-primary)',
      'missing': 'var(--dsw-alias-state-warn-primary)',
      'other': 'var(--dsw-alias-label-secondary)',
    }

    /** Mark kinds, in the order the toolbar shows them. */
    const MARK_KINDS = [
      { key: 'info-error', labelKey: 'mark.infoError', tone: 'error' },
      { key: 'needs-work', labelKey: 'mark.needsWork', tone: 'warn' },
      { key: 'delete', labelKey: 'mark.delete', tone: 'error' },
      { key: 'format', labelKey: 'mark.format', tone: 'idle' },
      { key: 'table', labelKey: 'mark.table', tone: 'error' },
      { key: 'image', labelKey: 'mark.image', tone: 'error' },
      { key: 'missing', labelKey: 'mark.missing', tone: 'warn' },
      { key: 'other', labelKey: 'mark.other', tone: 'idle' },
    ]

    function markLabel(key) {
      const found = MARK_KINDS.find(item => item.key === key)
      return T(found === undefined ? 'mark.other' : found.labelKey)
    }

    /**
     * Split a block's text around its marks and wrap the marked spans.
     *
     * A mark is anchored by the exact quote it was created from, so re-rendering finds it
     * again. Overlapping quotes would double-wrap, so each match is claimed once and the
     * scan continues past it.
     */
    /**
     * Wrap every marked span inside one block.
     *
     * `views` are the anchors that fall in THIS block, each carrying its mark. A mark owns one
     * anchor per place it covers, so a block decides what to paint from its own anchors rather
     * than from the mark's first position — looking a mark up by that first position is what
     * left seven of eight selected paragraphs uncoloured.
     */
    function renderMarkedText(text, views, selectedMarkId, onSelectMark) {
      const value = String(text ?? '')
      if (views.length === 0) return value
      const ranges = []
      for (const view of views) {
        const quote = String(view.quote ?? '')
        if (quote === '') continue
        // Every occurrence, not just the first: the same phrase often repeats in one block.
        let from = value.indexOf(quote)
        let guard = 0
        while (from !== -1 && guard < 50) {
          ranges.push({ start: from, end: from + quote.length, view })
          from = value.indexOf(quote, from + quote.length)
          guard += 1
        }
      }
      if (ranges.length === 0) return value
      ranges.sort((a, b) => a.start - b.start || b.end - a.end)
      const out = []
      let cursor = 0
      for (const range of ranges) {
        if (range.start < cursor) continue
        if (range.start > cursor) out.push(value.slice(cursor, range.start))
        out.push(h('span', {
          key: `${range.view.markId}-${range.start}`,
          className: 'rw-mark',
          'data-kind': range.view.kind,
          'data-selected': range.view.markId === selectedMarkId ? '1' : '0',
          title: `${markLabel(range.view.kind)}${String(range.view.note ?? '') === '' ? '' : `：${range.view.note}`}`,
          onClick: event => { event.stopPropagation(); onSelectMark(range.view.markId) },
        }, value.slice(range.start, range.end)))
        cursor = range.end
      }
      if (cursor < value.length) out.push(value.slice(cursor))
      return out
    }

    /**
     * The document pane: the deliverable rendered, with its marks on it.
     *
     * Marking is "select text, pick a kind": the selection is captured on mouse-up inside
     * one block, and a selection spanning blocks is refused rather than guessed at, because
     * a mark that cannot point at one block cannot be re-found later.
     */
    function DebugDocPane({ state, marks, selectedMarkId, onSelectMark, onAddMark, onExtendMark, busy, toast }) {
      const [pending, setPending] = useState(null)
      const [kind, setKind] = useState('info-error')
      const [note, setNote] = useState('')

      const blocks = Array.isArray(state?.blocks) ? state.blocks : []
      /**
       * The anchors that land in one block, flattened across marks.
       *
       * A mark spans several places, so the question a block asks is "which of my places are
       * marked, and by which mark" — not "which marks start here".
       */
      const anchorsInBlock = blockId => {
        const out = []
        for (const mark of marks) {
          const anchors = Array.isArray(mark.anchors) && mark.anchors.length > 0
            ? mark.anchors
            : [{ blockId: mark.blockId, quote: mark.quote }]
          for (const anchor of anchors) {
            if (String(anchor?.blockId ?? '') !== String(blockId)) continue
            out.push({
              markId: mark.id,
              kind: mark.kind,
              note: mark.note,
              quote: String(anchor?.quote ?? ''),
            })
          }
        }
        return out
      }

      /**
       * Split the current selection into one anchor per block it touches.
       *
       * A paragraph is a single text node in most cases, but a marked-up paragraph is split
       * into spans, so each text node is intersected separately and the pieces are joined.
       * A block contributes nothing when the selection merely grazes its boundary.
       */
      const collectAnchors = () => {
        if (typeof window.getSelection !== 'function') return []
        const selection = window.getSelection()
        if (selection === null || selection === undefined || selection.rangeCount === 0) return []
        const range = selection.getRangeAt(0)
        if (String(range.toString() ?? '').trim() === '') return []
        const anchors = []
        // SHOW_TEXT by number: `NodeFilter` is a bare global and a harness without it would
        // throw here, aborting the whole collection and looking like "the button is dead".
        const SHOW_TEXT = typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_TEXT : 4
        const elements = window.document.querySelectorAll('[data-block-id]')
        for (const element of elements) {
          let touches = false
          try { touches = range.intersectsNode(element) } catch { touches = false }
          if (touches !== true) continue
          const blockId = element.getAttribute('data-block-id')
          if (blockId === null || blockId === '') continue
          const parts = []
          // Every text node of the block, whether or not a tree walker is available.
          const collectTextNodes = (node, out) => {
            if (node === null || node === undefined) return out
            if (node.nodeType === 3) { out.push(node); return out }
            for (const child of Array.from(node.childNodes ?? [])) collectTextNodes(child, out)
            return out
          }
          let textNodes = []
          try {
            const walker = window.document.createTreeWalker(element, SHOW_TEXT, null)
            let node = walker.nextNode()
            while (node !== null) { textNodes.push(node); node = walker.nextNode() }
          } catch {
            textNodes = collectTextNodes(element, [])
          }
          for (const node of textNodes) {
            let inside = false
            try { inside = range.intersectsNode(node) } catch { inside = false }
            if (inside !== true) continue
            const value = String(node.nodeValue ?? '')
            let start = 0
            let end = value.length
            if (node === range.startContainer) start = Math.max(0, range.startOffset)
            if (node === range.endContainer) end = Math.min(value.length, range.endOffset)
            const piece = value.slice(start, end)
            if (piece.trim() !== '') parts.push(piece)
          }
          const quote = parts.join('').trim()
          if (quote !== '') anchors.push({ blockId, quote })
        }
        // A selection whose endpoints sit inside one block still yields one anchor; a
        // selection across several blocks yields one anchor per block, which is the whole
        // point: the same mistake in many places is one mark with many anchors.
        return anchors
      }

      const capture = () => {
        const anchors = collectAnchors()
        if (anchors.length === 0) {
          toast(T('mark.noSelection'), 'error')
          return
        }
        // Where the selection sits on screen, so the marking popup can appear beside it
        // instead of in a toolbar at the top of the page. Clamped so it never lands off
        // the viewport when the selection is near an edge.
        let at = null
        try {
          const selection = window.getSelection()
          const rect = selection.rangeCount > 0 ? selection.getRangeAt(0).getBoundingClientRect() : null
          if (rect !== null && rect.width + rect.height > 0) {
            const half = 150
            at = {
              x: Math.min(Math.max(rect.left + rect.width / 2, half + 8), window.innerWidth - half - 8),
              y: Math.max(rect.top - 8, 220),
            }
          }
        } catch { at = null }
        setPending({ anchors, at })
        setKind('info-error')
        setNote('')
        // The selection is kept: clearing it here would move the popup's anchor and lose the
        // very text the user is about to describe.
      }

      const submit = async () => {
        if (pending === null) return
        const ok = await onAddMark({ anchors: pending.anchors, kind, note: note.trim() })
        if (ok === true) { setPending(null); setNote('') }
      }

      // Adding to the mark already selected is what makes "the same error in five
      // paragraphs" one lesson instead of five: mark the first, then keep feeding it.
      const extend = async () => {
        if (pending === null || typeof onExtendMark !== 'function') return
        const ok = await onExtendMark(pending.anchors)
        if (ok === true) { setPending(null); setNote('') }
      }

      const renderCell = (cell, isHeader) => h('td', { key: cell.id },
        h('span', {
          className: 'rw-doc-block',
          'data-block-id': cell.id,
          'data-marked': anchorsInBlock(cell.id).length > 0 ? '1' : '0',
          onMouseUp: capture,
        }, renderMarkedText(cell.text, anchorsInBlock(cell.id), selectedMarkId, onSelectMark)))

      const renderBlock = block => {
        if (block.type === 'table') {
          const rows = Array.isArray(block.rows) ? block.rows : []
          return h('table', { key: block.id, className: 'rw-doc-table' },
            h('tbody', null, rows.map((row, rowIndex) => h('tr', { key: `${block.id}-r${rowIndex}` },
              row.map((cell, cellIndex) => renderCell(cell, rowIndex === 0))))))
        }
        if (block.type === 'empty') return h('div', { key: block.id, style: { height: 6 } })
        const className = block.type === 'heading'
          ? `rw-doc-h${Math.min(3, Number(block.level) || 1)}`
          : (block.type === 'list' ? 'rw-doc-li' : 'rw-doc-p')
        if (block.type === 'image') {
          const hasData = typeof block.data === 'string' && block.data !== ''
          const src = hasData ? `data:${block.mime ?? 'image/png'};base64,${block.data}` : null
          const note = block.note === 'too-large'
            ? T('mark.imageTooLarge', { size: Math.round((Number(block.bytes) || 0) / 1024) })
            : (block.note === 'budget-spent'
              ? T('mark.imageBudget')
              : (block.note === 'unreadable' ? T('mark.imageUnreadable') : null))
          // What to say when the image itself cannot be drawn. Never silence: a missing
          // picture that renders as nothing is indistinguishable from a document without one.
          const placeholder = src === null
            ? `[图片] ${note ?? (block.text === '' ? T('mark.imageNoCaption') : block.text)}`
            : null
          return h('div', {
            key: block.id,
            className: 'rw-doc-img rw-doc-block',
            'data-block-id': block.id,
            'data-marked': anchorsInBlock(block.id).length > 0 ? '1' : '0',
            onMouseUp: capture,
          },
          src === null ? null : h('img', {
            src,
            alt: block.text === '' ? T('mark.imageNoCaption') : block.text,
            style: { maxWidth: '100%', height: 'auto', display: 'block', borderRadius: 6 },
            draggable: false,
          }),
          placeholder === null ? null : h('div', { className: 'rw-hint', style: { marginTop: 4 } }, placeholder),
          block.text === '' || src === null
            ? null
            : h('div', { className: 'rw-hint', style: { marginTop: 4 } }, block.text))
        }
        return h('div', {
          key: block.id,
          className: `${className} rw-doc-block`,
          'data-block-id': block.id,
          'data-marked': anchorsInBlock(block.id).length > 0 ? '1' : '0',
          onMouseUp: capture,
        }, renderMarkedText(block.text, anchorsInBlock(block.id), selectedMarkId, onSelectMark))
      }

      // A spreadsheet has no paragraphs: its content lives in sheets, one table each.
      const renderSheet = sheet => h('div', { key: `s${sheet.index}`, style: { marginBottom: 12 } },
        h('div', { className: 'rw-label' }, sheet.name),
        h('table', { className: 'rw-doc-table' },
          h('tbody', null, (sheet.rows ?? []).map((row, rowIndex) => h('tr', { key: `s${sheet.index}-r${rowIndex}` },
            row.map((cell, cellIndex) => h('td', { key: cell.id },
              h('span', {
                className: 'rw-doc-block',
                'data-block-id': cell.id,
                'data-marked': anchorsInBlock(cell.id).length > 0 ? '1' : '0',
                onMouseUp: capture,
              }, renderMarkedText(cell.text, anchorsInBlock(cell.id), selectedMarkId, onSelectMark)))))))))

      const files = Array.isArray(state?.files) ? state.files : []
      const sheets = Array.isArray(state?.sheets) ? state.sheets : []
      return h('div', { className: 'rw-card' },
        h('div', { className: 'rw-row', style: { gap: 8, flexWrap: 'wrap', marginBottom: 8 } },
          h('span', { className: 'rw-name', style: { fontWeight: 600 } }, T('debug.docTitle')),
          h('div', { className: 'rw-spacer' }),
          files.length <= 1 ? null : h('select', {
            className: 'rw-select',
            style: { width: 'auto' },
            value: state.file ?? '',
            onChange: event => state.onPickFile(event.target.value),
          }, files.map(file => h('option', { key: file.path, value: file.path }, `${file.name}（${Math.round(file.size / 1024)} KB）`)))),
        h('div', { className: 'rw-hint', style: { marginBottom: 6 } }, T('mark.keyboardHint')),
        // A colour legend: the document now tints each kind differently, and a tint nobody can
        // name is decoration. Only the kinds actually present are listed, so a clean document
        // does not carry eight swatches of noise.
        (() => {
          const present = MARK_KINDS.filter(item => marks.some(mark => mark.kind === item.key))
          if (present.length === 0) return null
          return h('div', { className: 'rw-row', style: { gap: 8, flexWrap: 'wrap', marginBottom: 8 } },
            present.map(item => h('span', {
              key: item.key,
              className: 'rw-row',
              style: { gap: 4, alignItems: 'center' },
            },
            h('span', {
              'aria-hidden': true,
              style: {
                display: 'inline-block',
                width: 14,
                height: 10,
                borderRadius: 3,
                borderBottom: '2px solid var(--dsw-alias-border-l2)',
                background: 'currentColor',
                opacity: 0.55,
                color: MARK_LEGEND_COLOR[item.key] ?? 'var(--dsw-alias-label-secondary)',
              },
            }),
            h('span', { className: 'rw-hint' }, T(item.labelKey)))))
        })(),
        // The popup sits beside the selection, like the reference pane's mark bar: a toolbar at
        // the top of the page makes the user look away from the text they just chose.
        pending === null
          ? null
          : h('div', {
            className: 'rw-markbar',
            style: pending.at === null
              ? { left: '50%', top: 160 }
              : { left: pending.at.x, top: pending.at.y },
            onMouseUp: event => event.stopPropagation(),
          },
          h('div', { className: 'rw-markbar-title' }, T('mark.chooseKind')),
          h('div', { className: 'rw-markbar-quote' },
            pending.anchors.length > 1
              ? T('mark.selectedMany', { count: pending.anchors.length })
              : `「${pending.anchors[0].quote.slice(0, 60)}」`),
          h('div', { className: 'rw-markbar-cats' },
            MARK_KINDS.map(item => h('button', {
              key: item.key,
              type: 'button',
              className: 'rw-markbar-cat',
              'data-active': kind === item.key ? '1' : '0',
              onClick: () => setKind(item.key),
            },
            h('span', {
              className: 'rw-markbar-swatch',
              'aria-hidden': true,
              style: {
                background: `color-mix(in srgb, ${MARK_LEGEND_COLOR[item.key]} 55%, transparent)`,
                border: `1px solid ${MARK_LEGEND_COLOR[item.key]}`,
              },
            }),
            h('span', null, T(item.labelKey))))),
          h('input', {
            className: 'rw-input',
            placeholder: T('mark.notePlaceholder'),
            value: note,
            onChange: event => setNote(event.target.value),
          }),
          h('div', { className: 'rw-markbar-row' },
            selectedMarkId === null || selectedMarkId === undefined
              ? null
              : h(Btn, { size: 'sm', disabled: busy, onClick: extend }, T('mark.extend')),
            h(Btn, { size: 'sm', onClick: () => { setPending(null); setNote('') } }, T('common.cancel')),
            h(Btn, { size: 'sm', kind: 'primary', disabled: busy, onClick: submit }, T('mark.save')))),
        state?.warning === null || state?.warning === undefined
          ? null
          : h('div', { className: 'rw-banner', 'data-tone': 'warn', style: { marginBottom: 8 } }, state.warning),
        h('div', { className: 'rw-doc' }, blocks.length === 0 && sheets.length === 0
          ? h('div', { className: 'rw-hint' }, T('debug.nothingToRender'))
          : (sheets.length > 0 ? sheets.map(renderSheet) : blocks.map(renderBlock))),
        state?.truncated === true
          ? h('div', { className: 'rw-hint', style: { marginTop: 6 } }, T('debug.truncated'))
          : null)
    }

    /**
     * The review column: the marks, then the button that turns them into an improvement.
     *
     * The button is two-phase on purpose. Pressing it first shows the lessons that would be
     * handed over; only the second press creates the self-improvement task, so no model is
     * called before the user has read their own complaints as rules.
     */
    /** Bring a block into view and flash it, so a mark is findable in a long document. */
    function revealBlock(blockId) {
      if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return
      let node = null
      try {
        node = document.querySelector('[data-block-id="' + String(blockId).replace(/"/g, '') + '"]')
      } catch {
        node = null
      }
      if (node === null || typeof node.scrollIntoView !== 'function') return
      node.scrollIntoView({ block: 'center', behavior: 'smooth' })
      // A brief outline is the only signal that survives a long scroll: the highlight on
      // the text itself is easy to miss when the paragraph is dense.
      node.setAttribute('data-revealed', '1')
      setTimeout(() => { try { node.removeAttribute('data-revealed') } catch { /* detached */ } }, 1600)
    }

    function DebugReviewPane({ taskId, marks, lessons, selectedMarkId, onSelectMark, onChange, onLaunch, busy, toast }) {
      const [phase, setPhase] = useState('idle')
      const [preview, setPreview] = useState(null)
      // Editing the suggestion of the selected mark, in place.
      const selected = marks.find(mark => mark.id === selectedMarkId) ?? null
      const [draftNote, setDraftNote] = useState('')
      useEffect(() => {
        setDraftNote(selected === null ? '' : String(selected.note ?? ''))
      }, [selectedMarkId, selected?.note])

      const request = async () => {
        try {
          const result = await apiPost('debug.improve', { taskId })
          setPreview(result)
          setPhase('preview')
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        }
      }

      const confirm = async () => {
        const ok = await onLaunch()
        if (ok === true) setPhase('done')
      }

      return h('div', { className: 'rw-card' },
        h('div', { className: 'rw-row', style: { gap: 8, flexWrap: 'wrap', marginBottom: 8 } },
          h('span', { className: 'rw-name', style: { fontWeight: 600 } }, T('debug.reviewTitle')),
          h(Tag, { tone: marks.length === 0 ? 'idle' : 'brand' }, T('debug.markCount', { count: marks.length })),
          h('div', { className: 'rw-spacer' }),
          // The requirement names this action: it starts the workflow and tool self-improvement
          // agent, which drives the WM meta-optimize workflow.
          h(Btn, { size: 'sm', disabled: busy || marks.length === 0, onClick: request }, T('debug.prepareImprove'))),
        h('div', { className: 'rw-hint', style: { marginBottom: 8 } }, T('debug.agentHint')),
        marks.length === 0
          ? h('div', { className: 'rw-hint' }, T('debug.noMarks'))
          : h('div', { className: 'rw-col', style: { gap: 6, maxHeight: '46vh', overflow: 'auto' } },
            marks.map(mark => h('div', {
              key: mark.id,
              className: 'rw-mark-row',
              'data-active': mark.id === selectedMarkId ? '1' : '0',
              'data-status': mark.status,
              onClick: () => {
                const wasSelected = mark.id === selectedMarkId
                onSelectMark(mark.id)
                const positions = Array.isArray(mark.anchors) && mark.anchors.length > 0
                  ? mark.anchors.map(item => item.blockId)
                  : [mark.blockId]
                // Pressing the same mark again shows its next position, which is how a user
                // checks all nine occurrences without hunting for each one.
                const previous = wasSelected && typeof window !== 'undefined' ? window.__rwAnchorCursor : undefined
                const index = positions.indexOf(previous)
                const next = wasSelected && index !== -1 ? (index + 1) % positions.length : 0
                if (typeof window !== 'undefined') window.__rwAnchorCursor = positions[next]
                revealBlock(positions[next])
              },
            },
            h('div', { className: 'rw-row', style: { gap: 6, flexWrap: 'wrap' } },
              h(Tag, { tone: mark.kind === 'format' || mark.kind === 'other' ? undefined : (mark.kind === 'needs-work' || mark.kind === 'missing' ? 'warn' : 'error') },
                markLabel(mark.kind)),
              // How many places this one mark covers: a number above 1 is the signal that
              // the same mistake repeats, which is what the improvement should fix.
              (mark.anchorCount ?? 1) > 1
                ? h(Tag, { tone: 'brand' }, T('mark.positions', { count: mark.anchorCount }))
                : null,
              h('span', { className: 'rw-hint' }, mark.blockId),
              mark.status === 'resolved' ? h(Tag, { tone: 'ok' }, T('mark.resolved')) : null,
              h('div', { className: 'rw-spacer' }),
              h(Btn, {
                size: 'sm',
                kind: 'ghost',
                onClick: event => { event.stopPropagation(); onChange(mark.id, { status: mark.status === 'resolved' ? 'open' : 'resolved' }) },
              }, mark.status === 'resolved' ? T('mark.reopen') : T('mark.resolve')),
              h(Btn, {
                size: 'sm',
                kind: 'ghost',
                onClick: event => { event.stopPropagation(); onChange(mark.id, { remove: true }) },
              }, T('mark.remove'))),
            mark.quote === '' ? null : h('div', { className: 'rw-mono rw-hint', style: { marginTop: 4 } }, `「${mark.quote}」`),
            mark.note === '' ? null : h('div', { className: 'rw-hint', style: { marginTop: 2 } }, `${T('mark.suggestion')}：${mark.note}`)))),
        selected === null
          ? h('div', { className: 'rw-hint', style: { marginTop: 8 } }, T('debug.revealHint'))
          : h('div', { style: { marginTop: 8 } },
            h('div', { className: 'rw-label' }, T('debug.editSuggestion')),
            h('textarea', {
              className: 'rw-textarea',
              style: { minHeight: 62 },
              value: draftNote,
              placeholder: T('mark.notePlaceholder'),
              onChange: event => setDraftNote(event.target.value),
            }),
            h('div', { className: 'rw-row', style: { justifyContent: 'flex-end', marginTop: 6 } },
              h(Btn, {
                size: 'sm',
                kind: 'primary',
                disabled: busy || draftNote.trim() === String(selected.note ?? '').trim(),
                onClick: () => onChange(selected.id, { note: draftNote.trim() }),
              }, T('debug.saveSuggestion')))),
        lessons === null || lessons === undefined
          ? null
          : h('div', { style: { marginTop: 10 } },
            h('div', { className: 'rw-label' }, T('debug.lessonsTitle', { count: lessons.lessons.length })),
            h('div', { className: 'rw-col', style: { gap: 4 } },
              (lessons.lessons ?? []).map(lesson => h('div', { key: lesson.area, className: 'rw-hint' },
                `· ${lesson.area}（${lesson.count}）：${lesson.rule}`)))),
        lessons?.improvement
          ? h('div', { className: 'rw-banner', 'data-tone': 'ok', style: { marginTop: 8 } },
            T('debug.improveStarted', { id: lessons.improvement.taskId, count: lessons.improvement.lessonCount }))
          : null,
        phase === 'preview' && preview !== null
          ? h('div', { style: { marginTop: 10 } },
            h('div', { className: 'rw-label' }, T('debug.previewTitle')),
            h('div', { className: 'rw-hint', style: { marginBottom: 6 } }, T('debug.previewHint')),
            h('textarea', {
              className: 'rw-textarea',
              style: { minHeight: 160, fontFamily: 'ui-monospace, monospace', fontSize: 12.5 },
              readOnly: true,
              value: String(preview.entry ?? ''),
            }),
            h('div', { className: 'rw-row', style: { justifyContent: 'flex-end', gap: 8, marginTop: 8 } },
              h(Btn, { size: 'sm', onClick: () => setPhase('idle') }, T('common.cancel')),
              h(Btn, { size: 'sm', kind: 'primary', disabled: busy, onClick: confirm }, T('debug.confirmImprove'))))
          : null)
    }

    // -------------------------------------------------------------------- detail
    // -------------------------------------------------------------------- detail

    function StageCard({ stage, active, onSelect, onFork, onAccept }) {
      return h('div', {
        className: 'rw-stage',
        'data-active': active ? '1' : '0',
        'data-status': stage.status,
        onClick: () => onSelect(stage.index),
      },
      h('div', { className: 'rw-row', style: { gap: 6 } },
        h('span', { className: 'rw-stage-idx' }, T('stage.index', { index: stage.index })),
        h('div', { className: 'rw-spacer' }),
        stage.inherited === true ? h(Tag, { tone: 'brand' }, T('stage.inherited')) : null,
        h(Tag, { tone: stageTone(stage.status) }, stage.status === 'done' ? T('stage.awaiting') : stageStatus(stage.status))),
      h('div', { className: 'rw-name rw-cell-clip', style: { margin: '6px 0 3px' } }, stage.title),
      h('div', { className: 'rw-hint', style: { minHeight: 17 } }, T('stage.artifacts', { count: stage.artifacts.length })),
      h('div', { className: 'rw-row', style: { marginTop: 6, gap: 4 } },
        stage.status === 'done' ? h(Btn, {
          size: 'sm',
          kind: 'primary',
          onClick: event => { event.stopPropagation(); onAccept(stage.index) },
        }, T('stage.accept')) : null,
        stage.status === 'done' || stage.status === 'accepted' ? h(Btn, {
          size: 'sm',
          kind: 'ghost',
          onClick: event => { event.stopPropagation(); onFork(stage.index) },
        }, T('stage.fork')) : null))
    }

    /** Acceptance form: it must carry a reviewer and a verdict id. */
    function AcceptDialog({ stage, busy, onCancel, onConfirm, toast }) {
      const [reviewer, setReviewer] = useState('')
      const [verdictId, setVerdictId] = useState('')
      const [skip, setSkip] = useState(false)
      const [reason, setReason] = useState('')
      const ready = reviewer.trim() !== ''
        && verdictId.trim() !== ''
        && (skip !== true || reason.trim().length >= 10)
      return h(Modal, {
        title: skip === true ? T('taskDetail.skipTitle') : T('taskDetail.acceptTitle'),
        subtitle: `#${stage.index} ${stage.title}`,
        onClose: onCancel,
        width: 'min(640px, calc(100vw - 48px))',
        footer: h(React.Fragment, null,
          h(Btn, { onClick: onCancel }, T('common.cancel')),
          h(Btn, {
            kind: 'primary',
            disabled: busy || !ready,
            onClick: () => onConfirm({ reviewer: reviewer.trim(), verdictId: verdictId.trim(), skip, reason: reason.trim() }),
          }, busy ? T('common.saving') : (skip === true ? T('taskDetail.skipConfirm') : T('taskDetail.acceptConfirm')))),
      },
      h('div', { className: 'rw-col', style: { gap: 8 } },
        skip === true ? null : h('div', { className: 'rw-banner', 'data-tone': 'info' }, T('taskDetail.acceptHint')),
        h(Field, { label: T('taskDetail.reviewerLabel') },
          h('input', { className: 'rw-input', value: reviewer, placeholder: T('taskDetail.reviewerPlaceholder'), onChange: event => setReviewer(event.target.value) })),
        h(Field, { label: T('taskDetail.verdictLabel') },
          h('input', { className: 'rw-input rw-mono', value: verdictId, placeholder: T('taskDetail.verdictPlaceholder'), onChange: event => setVerdictId(event.target.value) })),
        h('label', { className: 'rw-row', style: { gap: 8, cursor: 'pointer' } },
          h('input', { type: 'checkbox', checked: skip, onChange: event => setSkip(event.target.checked) }),
          h('span', { className: 'rw-hint' }, T('taskDetail.skipConfirm'))),
        skip === true
          ? h(Field, { label: T('taskDetail.skipReason') },
            h('textarea', { className: 'rw-textarea', value: reason, onChange: event => setReason(event.target.value) }))
          : null))
    }

    function ContractEditor({ detail, onSave, busy }) {
      const [open, setOpen] = useState(false)
      const [draft, setDraft] = useState(null)
      const locked = detail.status === 'running' || detail.status === 'completed'
      useEffect(() => { setDraft(null) }, [detail.preflight?.at])
      if (locked) return null
      const current = draft ?? detail.preflight?.contracts ?? { review: '', acceptance: '', exit: '' }
      return h('div', { className: 'rw-card', style: { marginTop: 10 } },
        h('div', { className: 'rw-row', style: { marginBottom: open ? 8 : 0 } },
          h('div', { style: { flex: 1 } },
            h('div', { className: 'rw-label' }, T('contractEditor.title')),
            h('div', { className: 'rw-hint' }, T('contractEditor.hint'))),
          h(Btn, { size: 'sm', onClick: () => setOpen(!open) }, open ? T('contractEditor.collapse') : T('contractEditor.edit'))),
        open
          ? h('div', { className: 'rw-col', style: { gap: 8 } },
            // Keep this: the task's own contract is the only place to change it, so
            // the warning belongs here rather than in front of the whole panel.
            h('div', { className: 'rw-banner', 'data-tone': 'warn' }, T('contractEditor.warning')),
            h(Field, { label: T('contracts.reviewHint') },
              h('textarea', { className: 'rw-textarea', value: current.review, onChange: event => setDraft({ ...current, review: event.target.value }), placeholder: T('wizard.reviewPlaceholder') })),
            h(Field, { label: T('contracts.acceptanceHint') },
              h('textarea', { className: 'rw-textarea', value: current.acceptance, onChange: event => setDraft({ ...current, acceptance: event.target.value }), placeholder: T('wizard.acceptancePlaceholder') })),
            h(Field, { label: T('contracts.exitHint') },
              h('textarea', { className: 'rw-textarea', value: current.exit, onChange: event => setDraft({ ...current, exit: event.target.value }), placeholder: T('wizard.exitPlaceholder') })),
            h('div', { className: 'rw-row', style: { justifyContent: 'flex-end' } },
              h(Btn, { size: 'sm', onClick: () => { setDraft(null); setOpen(false) } }, T('common.cancel')),
              h(Btn, { size: 'sm', kind: 'primary', disabled: busy === true || draft === null, onClick: () => onSave(current) }, T('contractEditor.save'))))
          : null)
    }

    function FamilyGraph({ tasks, activeId, onOpen }) {
      if (tasks.length <= 1) return h('div', { className: 'rw-hint' }, T('family.none'))
      return h(TaskFlow, { tasks, activeId, onOpen })
    }

    /**
     * Which stage the page should be showing.
     *
     * `running` wins (that is where work is happening), then `done` (the stage is waiting for
     * acceptance, which is the user's turn), then the first stage that is neither accepted nor
     * skipped. Returns null when everything is settled: at that point the page must not keep
     * moving under the reader.
     */
    function pickRunStage(stages) {
      const list = Array.isArray(stages) ? stages : []
      const running = list.find(item => item.status === 'running')
      if (running !== undefined) return running.index
      const awaiting = list.find(item => item.status === 'done')
      if (awaiting !== undefined) return awaiting.index
      const open = list.find(item => item.status !== 'accepted' && item.status !== 'skipped')
      return open === undefined ? null : open.index
    }

    function TaskDetail({ taskId, data, onBack, onRefresh, toast }) {
      const [detail, setDetail] = useState(null)
      const [error, setError] = useState(null)
      const [busy, setBusy] = useState(false)
      // A drive can take minutes, so the button needs its own flag: `busy` also
      // guards unrelated refreshes and would re-enable too early.
      const [driving, setDriving] = useState(false)
      const [report, setReport] = useState(null)
      const [selected, setSelected] = useState(1)
      const [summary, setSummary] = useState('')
      const [artifacts, setArtifacts] = useState([{ path: '', note: '' }])
      const [forkAt, setForkAt] = useState(null)
      const [acknowledged, setAcknowledged] = useState(false)
      // The preflight gate in front of both execution modes.
      const [confirmed, setConfirmed] = useState(false)

      const load = useCallback(async () => {
        try {
          const result = await apiGet(`/task?id=${encodeURIComponent(taskId)}`)
          setDetail(result.task)
          setError(null)
          setReport(result.task.preflight ?? null)
          setAcknowledged(result.task.preflight?.acknowledged === true)
          setConfirmed(result.task.preflight?.confirmed === true)
        } catch (err) {
          setError(String(err.message ?? err))
        }
      }, [taskId])

      useEffect(() => { load() }, [load])
      useEffect(() => {
        const timer = setInterval(() => { load() }, 6000)
        return () => clearInterval(timer)
      }, [load])
      // Poll faster while the runner is working: an unattended run is exactly when
      // the user wants to see progress without touching anything.
      useEffect(() => {
        if (detail?.run?.state !== 'running') return undefined
        const timer = setInterval(() => { load() }, 2500)
        return () => clearInterval(timer)
      }, [load, detail?.run?.state])

      const family = useMemo(() => {
        if (detail === null) return []
        return data.tasks.filter(task => task.rootId === detail.rootId)
      }, [data.tasks, detail])



      const stage = detail?.stages.find(item => item.index === selected) ?? detail?.stages[0] ?? null
      const [acceptAt, setAcceptAt] = useState(null)
      const [duplicating, setDuplicating] = useState(false)
      // Debug pane state, only used when the task carries a debug stage.
      const [debugState, setDebugState] = useState(null)
      const [debugLessons, setDebugLessons] = useState(null)
      const [selectedMarkId, setSelectedMarkId] = useState(null)
      // The debugging stage is identified by the server's marker. A task detail payload
      // does not carry the whole workflow snapshot, so reading it from there silently
      // yielded null and the ordinary layout was rendered for every stage. The fallback
      // recognises the stage by its own flags, so an older payload still works.
      // Is a run in flight right now? Drives two things: the right column switches to the
      // live feed, and the stage rail follows the run.
      // Show the run column once a run has been started for this task. Not
      // `run.state === 'running'`: that flips back to false the instant the run ends, and it
      // depends on `detail` being fresh — which it was not, so the column never switched.
      const runStarted = detail !== null && detail !== undefined
        && Number.isFinite(Date.parse(String(detail.run?.startedAt ?? '')))
      const runLive = detail?.run?.state === 'running' || detail?.status === 'running'
      // The checklist stays reachable: it is the evidence for the run, not a discarded page.
      const [showChecklist, setShowChecklist] = useState(false)

      // Poll the task while its run is live, so the rail, the buttons and the run record
      // follow the agent instead of freezing at the moment the user pressed Run.
      useEffect(() => {
        if (runLive !== true) return undefined
        const timer = setInterval(() => { load() }, 2500)
        return () => clearInterval(timer)
      }, [runLive, load])

      // The stage the run is on: running first, then awaiting acceptance, then the first
      // unfinished one. Only followed while something is actually moving; once everything
      // is settled the page leaves the reader where they are.
      const autoStageIndex = detail === null || detail === undefined ? null : pickRunStage(detail.stages)
      useEffect(() => {
        if (autoStageIndex === null) return
        setSelected(current => (current === autoStageIndex ? current : autoStageIndex))
      }, [autoStageIndex])
      const debugIndex = detail?.debugStage?.index
        ?? (detail?.stages ?? []).find(item => item.interactive === true && item.skillKey === 'rh-debug-review')?.index
        ?? null

      // Opening the debug stage loads the document and the compiled lessons. It is the
      // only stage with a document pane, so nothing else pays for this.
      const loadDebug = useCallback(async (file = null) => {
        if (detail === null || debugIndex === null) return
        try {
          const state = await apiPost('debug.render', { taskId, file })
          setDebugState({ ...state, onPickFile: next => { loadDebug(next) } })
        } catch (error) {
          setDebugState({ blocks: [], marks: [], warning: String(error.message ?? error), files: [] })
        }
        try {
          setDebugLessons(await apiPost('debug.lessons', { taskId }))
        } catch { setDebugLessons(null) }
      }, [detail, debugIndex, taskId])

      useEffect(() => {
        if (debugIndex === null) { setDebugState(null); setDebugLessons(null); return }
        loadDebug(null)
      }, [debugIndex, loadDebug])

      const act = useCallback(async (type, payload, message) => {
        setBusy(true)
        try {
          const result = await apiPost(type, payload)
          if (message !== undefined) toast(message)
          await load()
          onRefresh()
          return result
        } catch (err) {
          toast(String(err.message ?? err), 'error')
          return null
        } finally {
          setBusy(false)
        }
      }, [load, onRefresh, toast])

      const runValidation = useCallback(async () => {
        setBusy(true)
        try {
          const result = await apiPost('task.validate', { taskId })
          setReport(result.report)
          setAcknowledged(false)
          await load()
          toast(result.report.ok ? T('toast.validationPassed') : T('toast.validationFailed'))
        } catch (err) {
          toast(String(err.message ?? err), 'error')
        } finally {
          setBusy(false)
        }
      }, [taskId, load, toast])

      const completeStage = useCallback(async () => {
        if (stage === null) return
        const list = artifacts.filter(item => item.path.trim() !== '')
        const result = await act('task.stage.complete', {
          taskId,
          index: stage.index,
          summary: summary.trim(),
          artifacts: list,
        }, T('toast.stageCompleted'))
        if (result !== null) {
          setSummary('')
          setArtifacts([{ path: '', note: '' }])
          setSelected(Math.min(detail.stages.length, stage.index + 1))
        }
      }, [act, taskId, stage, summary, artifacts, detail])

      if (error !== null) {
        return h('div', null,
          h('div', { className: 'rw-banner', 'data-tone': 'error' }, error),
          h(Btn, { onClick: onBack }, T('common.back')))
      }
      if (detail === null) return h(Spinner)

      const fails = report?.checks?.filter(check => check.status === 'fail') ?? []
      const canStart = (detail.status === 'draft' || detail.status === 'failed') && report !== null && fails.length === 0

      return h(React.Fragment, null,
        h('div', { className: 'rw-toolbar' },
          h(Btn, { kind: 'ghost', onClick: onBack }, `← ${T('common.back')}`),
          h('div', null,
            h('div', { className: 'rw-title' }, detail.name),
            h('div', { className: 'rw-subtitle' }, `${detail.workflowName} · ${detail.folder}`),
            h('div', { className: 'rw-hint' }, T('taskDetail.projectState', { path: `${detail.folder}\\.research` }))),
          h('div', { className: 'rw-spacer' }),
          h(Tag, { tone: STATUS_TONE[detail.status] }, taskStatus(detail.status)),
          detail.inheritedFrom === null ? null : h(Tag, { tone: 'brand' }, T('taskDetail.inheritedTag', { index: detail.inheritedFrom.stageIndex })),
          // The unattended switch: this is the control the whole feature exists for.
          detail.status === 'completed'
            ? null
            : (detail.run?.state === 'running'
              ? h(Btn, {
                kind: 'danger',
                onClick: async () => {
                  try {
                    await apiPost('task.run.stop', { taskId })
                    toast(T('toast.runStopped'))
                    await load()
                    onRefresh()
                  } catch (error) {
                    toast(String(error.message ?? error), 'error')
                  }
                },
              }, T('tasks.stopRun'))
              : h(Btn, {
                kind: 'primary',
                onClick: async () => {
                  try {
                    await apiPost('task.run', { taskId })
                    toast(T('toast.runStarted'))
                    await load()
                    onRefresh()
                  } catch (error) {
                    toast(String(error.message ?? error), 'error')
                  }
                },
              }, T('tasks.runAll'))),
          // Copying starts an independent task with the same brief; it is a peer, not a fork.
          h(Btn, { onClick: () => setDuplicating(true) }, T('table.duplicate')),
          h(Btn, { onClick: () => { load(); onRefresh() } }, T('common.refresh'))),
        duplicating ? h(DuplicateDialog, {
          task: detail,
          onClose: () => setDuplicating(false),
          onDone: () => { setDuplicating(false); onRefresh() },
          toast,
        }) : null,
        // While the runner works, keep the page polling so the user sees progress
        // without clicking anything.
        (() => {
          if (detail.run?.state !== 'running') return null
          return h('div', { className: 'rw-banner', 'data-tone': 'brand', style: { marginBottom: 8 } },
            h('div', null, detail.run.lastEvent ?? T('taskDetail.runBanner', {
              index: '…',
              title: '',
            })),
            h('div', { className: 'rw-hint', style: { marginTop: 4 } }, T('tasks.runHint')))
        })(),
        (() => {
          if (detail.status !== 'completed' || detail.run?.stopReason !== 'completed') return null
          return h('div', { className: 'rw-banner', 'data-tone': 'ok', style: { marginBottom: 8 } },
            T('taskDetail.runCompleted', { count: detail.stages.length }))
        })(),
        (() => {
          // A stopped run that did not finish is worth explaining: it means a human
          // is needed, and the reason says which.
          if (detail.run?.state !== 'stopped') return null
          if (detail.run.stopReason === 'completed' || detail.run.stopReason === null) return null
          return h('div', { className: 'rw-banner', 'data-tone': 'warn', style: { marginBottom: 8 } },
            T('taskDetail.runStopped', { reason: String(detail.run.stopReason) }))
        })(),
        // Tasks freeze their chain at creation time; when the workflow was fixed
        // later, an unstarted task is stuck on the old one. Say so and offer the fix.
        (() => {
          const current = (data.workflows ?? []).find(workflow => workflow.key === detail.workflowKey)
          if (current === undefined || current.steps.length === detail.stages.length) return null
          return h('div', { className: 'rw-banner', 'data-tone': 'warn', style: { marginBottom: 8 } },
            h('div', null, T('taskDetail.staleChain', { task: detail.stages.length, workflow: current.steps.length })),
            h('div', { className: 'rw-hint', style: { marginTop: 4 } }, T('taskDetail.rebaseHint')),
            h('div', { className: 'rw-row', style: { marginTop: 6 } },
              h(Btn, {
                size: 'sm',
                kind: 'primary',
                disabled: busy,
                onClick: async () => {
                  setBusy(true)
                  try {
                    await apiPost('task.rebase', { taskId })
                    await load()
                    onRefresh()
                    toast(T('toast.rebased'))
                  } catch (error) {
                    toast(String(error.message ?? error), 'error')
                  } finally {
                    setBusy(false)
                  }
                },
              }, T('taskDetail.rebase'))))
        })(),
        h('div', { className: 'rw-section' }, T('taskDetail.entryTitle')),
        (detail.entryInputs ?? []).length === 0
          ? h('div', { className: 'rw-hint', style: { marginBottom: 8 } }, T('taskDetail.entryNone'))
          : h('div', { className: 'rw-card', style: { marginBottom: 8 } },
            h('div', { className: 'rw-kv' },
              (detail.entryInputs ?? []).map(definition => h(React.Fragment, { key: definition.key },
                h('span', { className: 'rw-label' }, `${definition.label}${definition.required === true ? ` · ${T('wizard.entryRequired')}` : ''}`),
                String(detail.entry?.[definition.key] ?? '').trim() === ''
                  ? h('span', { className: 'rw-hint' }, '—')
                  : h('span', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, String(detail.entry[definition.key]))))),
            h('div', { className: 'rw-hint', style: { marginTop: 6 } },
              `${T('taskDetail.entryBrief', { path: `${detail.folder}\\.research\\BRIEF.md` })} · ${T('taskDetail.entryEdit')}`)),
        h('div', { className: 'rw-section' }, T('taskDetail.stagesTitle')),
        detail.awaitingStage === null || detail.awaitingStage === undefined
          ? null
          : h('div', { className: 'rw-banner', 'data-tone': 'warn', style: { marginBottom: 8 } },
            T('taskDetail.awaitingNote', { title: detail.awaitingStage.title })),
        h('div', { className: 'rw-stage-rail' },
          detail.stages.map(item => h(StageCard, {
            key: item.id,
            stage: item,
            active: stage !== null && item.index === stage.index,
            onSelect: setSelected,
            onFork: index => setForkAt(index),
            onAccept: index => setAcceptAt(index),
          }))),
        // The debug stage replaces both columns: the review list on the left, the
        // rendered deliverable on the right. Everything else keeps the ordinary layout.
        debugIndex !== null && stage !== null && stage.index === debugIndex
          ? h('div', { className: 'rw-split' },
            h(DebugReviewPane, {
              taskId,
              marks: debugState?.marks ?? [],
              lessons: debugLessons,
              selectedMarkId,
              onSelectMark: setSelectedMarkId,
              busy,
              toast,
              onChange: async (markId, patch) => {
                try {
                  if (patch.remove === true) {
                    await apiPost('debug.mark.delete', { taskId, markId })
                  } else {
                    await apiPost('debug.mark.update', { taskId, markId, patch })
                  }
                  await loadDebug(debugState?.file ?? null)
                } catch (error) {
                  toast(String(error.message ?? error), 'error')
                }
              },
              onLaunch: async () => {
                try {
                  await apiPost('debug.improve', { taskId, confirm: true })
                  await loadDebug(debugState?.file ?? null)
                  toast(T('toast.improveStarted'))
                  return true
                } catch (error) {
                  toast(String(error.message ?? error), 'error')
                  return false
                }
              },
            }),
            h(DebugDocPane, {
              state: debugState,
              marks: debugState?.marks ?? [],
              selectedMarkId,
              onSelectMark: setSelectedMarkId,
              busy,
              toast,
              onAddMark: async mark => {
                try {
                  await apiPost('debug.mark.add', { taskId, mark, file: debugState?.file ?? null })
                  await loadDebug(debugState?.file ?? null)
                  return true
                } catch (error) {
                  toast(String(error.message ?? error), 'error')
                  return false
                }
              },
              onExtendMark: async anchors => {
                if (selectedMarkId === null || selectedMarkId === undefined) return false
                try {
                  await apiPost('debug.mark.extend', {
                    taskId,
                    markId: selectedMarkId,
                    anchors,
                    file: debugState?.file ?? null,
                  })
                  await loadDebug(debugState?.file ?? null)
                  return true
                } catch (error) {
                  toast(String(error.message ?? error), 'error')
                  return false
                }
              },
            }))
          : h('div', { className: 'rw-split' },
        // 左栏：当前环节的产物、审计与操作。
        h('div', { className: 'rw-col', style: { gap: 12, minWidth: 0 } },
            h('div', { className: 'rw-card' },
              stage === null ? h(Empty, { title: T('taskDetail.noStages') }) : h('div', { className: 'rw-col' },
                h('div', { className: 'rw-row', style: { flexWrap: 'wrap' } },
                  h('span', { className: 'rw-name' }, T('taskDetail.stageTitle', { index: stage.index, title: stage.title })),
                  h(Tag, null, stage.skillKey),
                  h(Tag, { tone: stageTone(stage.status) }, stage.status === 'done' ? T('stage.awaiting') : stageStatus(stage.status))),
                stage.gate === '' ? null : h('div', { className: 'rw-hint' }, T('taskDetail.gate', { gate: stage.gate })),
                stage.verdict === null || stage.verdict === undefined
                  ? null
                  : h('div', { className: 'rw-hint' }, stage.verdict.skip === true
                    ? T('taskDetail.skippedBy', { reviewer: stage.verdict.reviewer, reason: stage.verdict.reason })
                    : T('taskDetail.verdictBy', { reviewer: stage.verdict.reviewer, id: stage.verdict.id })),
                detail.status === 'running' && stage.status === 'running'
                  ? h(React.Fragment, null,
                    h(Field, { label: T('taskDetail.summaryLabel') },
                      h('textarea', { className: 'rw-textarea', value: summary, onChange: event => setSummary(event.target.value), placeholder: T('taskDetail.summaryPlaceholder') })),
                    h(Field, { label: T('taskDetail.artifactsLabel') },
                      h('div', { className: 'rw-col', style: { gap: 6 } },
                        artifacts.map((item, index) => h('div', { key: index, className: 'rw-row' },
                          h('input', {
                            className: 'rw-input rw-mono',
                            value: item.path,
                            placeholder: T('taskDetail.artifactPlaceholder'),
                            onChange: event => {
                              const next = artifacts.slice()
                              next[index] = { ...next[index], path: event.target.value }
                              setArtifacts(next)
                            },
                          }),
                          h(Btn, { size: 'sm', kind: 'ghost', title: T('chain.remove'), onClick: () => setArtifacts(artifacts.filter((_, i) => i !== index)) }, '✕'))),
                        h(Btn, { size: 'sm', onClick: () => setArtifacts([...artifacts, { path: '', note: '' }]) }, T('taskDetail.addArtifact')))),
                    h('div', { className: 'rw-row' },
                      h(Btn, { kind: 'primary', disabled: busy, onClick: completeStage }, T('taskDetail.completeStage')),
                      h(Btn, { kind: 'danger', disabled: busy, onClick: () => act('task.stage.complete', { taskId, index: stage.index, summary: summary.trim(), failed: true }, T('toast.stageFailed')) }, T('taskDetail.failStage'))))
                  : h('div', { className: 'rw-col' },
                    h(Field, { label: T('taskDetail.summaryTitle') }, h('div', { style: { whiteSpace: 'pre-wrap', lineHeight: '1.65' } }, stage.summary === '' ? T('common.none') : stage.summary)),
                    h(Field, { label: T('taskDetail.artifactsTitle') },
                      stage.artifacts.length === 0
                        ? h('div', { className: 'rw-hint' }, T('taskDetail.noArtifacts'))
                        : h('div', { className: 'rw-col', style: { gap: 4 } },
                          stage.artifacts.map(artifact => h('div', { key: artifact.id, className: 'rw-mono', style: { wordBreak: 'break-all' } }, artifact.path)))),
                    stage.status === 'done'
                      ? h('div', { className: 'rw-row', style: { gap: 6, flexWrap: 'wrap' } },
                        h(Btn, { kind: 'primary', size: 'sm', disabled: busy, onClick: () => setAcceptAt(stage.index) }, T('stage.accept')),
                        h(Btn, { size: 'sm', onClick: () => setForkAt(stage.index) }, T('taskDetail.forkHere')))
                      : null,
                    stage.status === 'accepted'
                      ? h('div', null, h(Btn, { size: 'sm', onClick: () => setForkAt(stage.index) }, T('taskDetail.forkHere')))
                      : null,
                    h('div', { className: 'rw-section', style: { margin: '12px 0 6px' } }, T('taskDetail.reviewTitle')),
                    stage.review === null || stage.review === undefined
                      ? h('div', { className: 'rw-hint' }, T('taskDetail.reviewNone'))
                      : h('div', { className: 'rw-col', style: { gap: 4 } },
                        h('div', { className: 'rw-row', style: { gap: 6, flexWrap: 'wrap' } },
                          h(Tag, { tone: stage.review.verdict === 'ready' || stage.review.verdict === 'almost' ? 'ok' : 'warn' },
                            stage.review.verdict),
                          h('span', { className: 'rw-name', style: { fontWeight: 500 } },
                            `${stage.review.score}/10`),
                          h(Tag, { tone: stage.review.independent === true ? 'brand' : 'warn' },
                            stage.review.independent === true ? T('taskDetail.reviewIndependent') : T('taskDetail.reviewSameFamily'))),
                        h('div', { className: 'rw-hint' }, T('taskDetail.reviewMeta', {
                          model: stage.review.reviewerModel,
                          family: stage.review.reviewerFamily,
                          channel: stage.review.channel,
                          at: fmtTime(stage.review.at),
                        })),
                        stage.review.tracePath === null ? null : h('div', { className: 'rw-mono rw-hint', style: { wordBreak: 'break-all' } },
                          T('taskDetail.reviewTrace', { path: stage.review.tracePath })),
                        stage.review.weaknesses.length === 0
                          ? null
                          : h('div', { className: 'rw-col', style: { gap: 3, marginTop: 2 } },
                            stage.review.weaknesses.map((item, index) => h('div', { key: index, className: 'rw-hint' },
                              h('span', { className: 'rw-tag', 'data-tone': item.severity === 'blocking' ? 'error' : (item.severity === 'minor' ? undefined : 'warn') }, item.severity),
                              ' ',
                              h('span', { style: { fontWeight: 500 } }, item.title),
                              h('span', { className: 'rw-hint' }, `—— ${item.detail}`))))),
                    h('div', { className: 'rw-row', style: { marginTop: 6 } },
                      h(Btn, {
                        size: 'sm',
                        disabled: busy || (stage.status !== 'done' && stage.status !== 'accepted'),
                        onClick: async () => {
                          setBusy(true)
                          try {
                            await apiPost('task.stage.review', { taskId, index: stage.index })
                            await load()
                            toast(T('toast.reviewed'))
                          } catch (error) {
                            toast(String(error.message ?? error), 'error')
                          } finally {
                            setBusy(false)
                          }
                        },
                      }, T('taskDetail.reviewRun'))),
                    // The executor button: without it a `running` stage has no owner
                    // and the task silently sits there, which is what made the panel
                    // look hung.
                    stage.status !== 'running'
                      ? null
                      : h('div', { className: 'rw-col', style: { marginTop: 8, gap: 4 } },
                        h('div', { className: 'rw-row', style: { gap: 6 } },
                          h(Btn, {
                            kind: 'primary',
                            size: 'sm',
                            disabled: busy || driving,
                            onClick: async () => {
                              setDriving(true)
                              setBusy(true)
                              toast(T('toast.driving'))
                              try {
                                const result = await apiPost('task.drive', { taskId, timeoutMs: 1500000 })
                                await load()
                                onRefresh()
                                toast(result.progressed === true ? T('toast.drove') : T('toast.drove'), 'ok')
                              } catch (error) {
                                toast(String(error.message ?? error), 'error')
                              } finally {
                                setDriving(false)
                                setBusy(false)
                              }
                            },
                          }, driving ? T('taskDetail.driving') : T('taskDetail.drive'))),
                        h('div', { className: 'rw-hint' }, T('taskDetail.driveHint'))),
                    // Round counters belong to the plugin; showing them next to the
                    // buttons is what makes "at most N rounds" observable.
                    h('div', { className: 'rw-row', style: { marginTop: 6, gap: 8, flexWrap: 'wrap' } },
                      h('span', { className: 'rw-hint' }, T('taskDetail.rounds', {
                        count: stage.reviewRounds ?? 0,
                        max: detail.stagePolicy?.maxRounds ?? 2,
                        attempts: stage.attempts ?? 0,
                        maxAttempts: detail.stagePolicy?.maxAttempts ?? 3,
                      })),
                      h('div', { className: 'rw-spacer' }),
                      stage.status === 'accepted' || stage.status === 'skipped'
                        ? null
                        : h(Btn, {
                          size: 'sm',
                          disabled: busy,
                          onClick: async () => {
                            const reason = await askReason({
                              title: T('taskDetail.reopenPrompt'),
                              hint: T('taskDetail.reasonHint'),
                              minLength: 10,
                            })
                            if (reason === null) return
                            setBusy(true)
                            try {
                              await apiPost('task.stage.reopen', {
                                taskId,
                                index: stage.index,
                                reason,
                                force: stage.status === 'accepted',
                              })
                              await load()
                              toast(T('toast.reopened'))
                            } catch (error) {
                              toast(String(error.message ?? error), 'error')
                            } finally {
                              setBusy(false)
                            }
                          },
                        }, T('taskDetail.reopen')),
                      // Retry in place. This is also the way out of the stalled state (a task
                      // marked running with no worker), which is why it does not require an
                      // escalation to exist.
                      h(Btn, {
                        key: 'retry-no-reopen',
                        size: 'sm',
                        kind: 'primary',
                        disabled: busy,
                        onClick: async () => {
                          const reason = await askReason({
                              title: T('taskDetail.retryPrompt'),
                              hint: T('taskDetail.reasonHint'),
                              minLength: 10,
                            })
                          if (reason === null) return
                          setBusy(true)
                          try {
                            const result = await apiPost('task.escalation.retry', {
                              taskId,
                              index: stage.index,
                              reason,
                              reopen: false,
                            })
                            await load()
                            onRefresh()
                            toast(result?.resumed === true ? T('toast.retried') : T('toast.nothingToResume'))
                          } catch (error) {
                            toast(String(error.message ?? error), 'error')
                          } finally {
                            setBusy(false)
                          }
                        },
                      }, T('taskDetail.retryNoReopen') + ' · ' + T('taskDetail.retryNoReopenHint')),
                      h(Btn, {
                        key: 'retry-reopen',
                        size: 'sm',
                        disabled: busy,
                        onClick: async () => {
                          const reason = await askReason({
                              title: T('taskDetail.retryPrompt'),
                              hint: T('taskDetail.reasonHint'),
                              minLength: 10,
                            })
                          if (reason === null) return
                          setBusy(true)
                          try {
                            const result = await apiPost('task.escalation.retry', {
                              taskId,
                              index: stage.index,
                              reason,
                              reopen: true,
                            })
                            await load()
                            onRefresh()
                            toast(result?.resumed === true ? T('toast.retried') : T('toast.nothingToResume'))
                          } catch (error) {
                            toast(String(error.message ?? error), 'error')
                          } finally {
                            setBusy(false)
                          }
                        },
                      }, T('taskDetail.retryReopen') + ' · ' + T('taskDetail.retryReopenHint')),
                      stage.escalation === null || stage.escalation === undefined
                        ? h(Btn, {
                          key: 'escalate',
                          size: 'sm',
                          disabled: busy,
                          onClick: async () => {
                            const reason = await askReason({
                              title: T('taskDetail.escalatePrompt'),
                              hint: T('taskDetail.reasonHint'),
                              minLength: 10,
                            })
                            if (reason === null) return
                            setBusy(true)
                            try {
                              await apiPost('task.stage.escalate', { taskId, index: stage.index, reason })
                              await load()
                              toast(T('toast.escalated'))
                            } catch (error) {
                              toast(String(error.message ?? error), 'error')
                            } finally {
                              setBusy(false)
                            }
                          },
                        }, T('taskDetail.escalate'))
                        : h(Btn, {
                          key: 'handle-manual',
                          size: 'sm',
                          disabled: busy,
                          onClick: async () => {
                            const reason = await askReason({
                              title: T('taskDetail.resolvePrompt'),
                              hint: T('taskDetail.reasonHint'),
                              minLength: 10,
                            })
                            if (reason === null) return
                            setBusy(true)
                            try {
                              await apiPost('task.escalation.manual', { taskId, index: stage.index, reason })
                              await load()
                              onRefresh()
                              toast(T('toast.handedManual'))
                            } catch (error) {
                              toast(String(error.message ?? error), 'error')
                            } finally {
                              setBusy(false)
                            }
                          },
                        }, T('taskDetail.handleManual'))),
                    stage.escalation === null || stage.escalation === undefined
                      ? null
                      : h('div', { className: 'rw-banner', 'data-tone': 'error', style: { marginTop: 6 } },
                        T('taskDetail.escalatedBanner', { reason: stage.escalation.reason })),
                    // Audit green, no review, run not running: the reviewer never produced a verdict.
                    // Saying so is the difference between "the run stopped, retry it" and "the
                    // interface is waiting for me to accept something".
                    stage.status === 'done'
                      && stage.audit !== null && stage.audit !== undefined && stage.audit.ok === true
                      && (stage.review === null || stage.review === undefined)
                      && detail.status === 'running'
                      && (detail.run === null || detail.run === undefined || detail.run.state !== 'running')
                      ? h('div', { className: 'rw-banner', 'data-tone': 'warn', style: { marginTop: 6 } },
                        T('taskDetail.awaitingReview', { reason: String(detail.run?.stopReason ?? '') }))
                      : null,
                    h('div', { className: 'rw-section', style: { margin: '12px 0 6px' } }, T('taskDetail.auditTitle')),
                    stage.audit === null || stage.audit === undefined
                      ? h('div', { className: 'rw-hint' }, T('taskDetail.auditNone'))
                      : h('div', { className: 'rw-col', style: { gap: 4 } },
                        h('div', { className: 'rw-row', style: { gap: 6, flexWrap: 'wrap' } },
                          h(Tag, { tone: stage.audit.ok ? 'ok' : 'error' }, stage.audit.ok ? T('taskDetail.auditOk') : T('taskDetail.auditFail')),
                          h('span', { className: 'rw-hint' }, T('taskDetail.auditAt', { at: fmtTime(stage.audit.at) }))),
                        (stage.audit.checks ?? []).map(item => h('div', { key: item.id, className: 'rw-check' },
                          h(Dot, { status: item.status }),
                          h('div', null,
                            h('div', { className: 'rw-row', style: { gap: 6 } },
                              h('span', { style: { fontWeight: 500 } }, item.label),
                              h(Tag, { tone: item.status === 'pass' ? 'ok' : (item.status === 'fail' ? 'error' : 'warn') }, T(`check.status.${item.status}`))),
                            h('div', { className: 'rw-hint', style: { marginTop: 2, wordBreak: 'break-word' } }, item.detail))))),
                    h('div', { className: 'rw-row', style: { marginTop: 6 } },
                      h(Btn, {
                        size: 'sm',
                        disabled: busy || (stage.status !== 'done' && stage.status !== 'accepted'),
                        onClick: async () => {
                          setBusy(true)
                          try {
                            const result = await apiPost('task.stage.audit', { taskId, index: stage.index })
                            await load()
                            toast(result.report.ok ? T('toast.auditPassed') : T('toast.auditFailed'))
                          } catch (error) {
                            toast(String(error.message ?? error), 'error')
                          } finally {
                            setBusy(false)
                          }
                        },
                      }, T('taskDetail.auditRun')))))),
          // 左栏第二张卡：启动前校验与校验报告。跑起来之后它让位给右栏的执行实况，
          // 想看清单时点实况头部的「查看校验清单」。
          runStarted === true && showChecklist !== true
            ? null
            : h('div', { className: 'rw-card' },
              h('div', null,
                  h('div', { className: 'rw-row', style: { marginBottom: 6 } },
                    h('span', { className: 'rw-label' }, T('preflight.title')),
                    h('div', { className: 'rw-spacer' }),
                    runStarted === true
                      ? h(Btn, { size: 'sm', onClick: () => setShowChecklist(false) }, T('feed.backToRun'))
                      : h('span', { className: 'rw-hint' }, detail.status === 'draft' ? T('preflight.twoSteps') : '')),
                  h(PreflightIntro, { detail, data, confirmed, onToggle: setConfirmed, onRun: runValidation, busy, report }),
                  report === null
                    ? null
                    : h(ReportView, {
                  report,
                  busy,
                  acknowledged,
                  // Enabling a required group belongs next to the check that failed, not
                  // behind a trip to Settings; saving re-runs validation in place.
                  groupSwitcher: h(GroupSwitcher, {
                    report,
                    data,
                    busy,
                    toast,
                    onSave: async () => {
                      await load()
                      await runValidation()
                      onRefresh()
                    },
                  }),
                  confirmText: detail.status === 'failed' ? T('taskDetail.resume') : T('report.confirmDefault'),
                  confirmDisabled: !canStart,
                  onAcknowledge: async () => {
                    try {
                      await apiPost('task.acknowledge', { taskId })
                      setAcknowledged(true)
                      toast(T('toast.acknowledged'))
                      return true
                    } catch (error) {
                      toast(String(error.message ?? error), 'error')
                      return false
                    }
                  },
                  onConfirm: async () => {
                    try {
                      await apiPost('task.confirm', { taskId })
                      await load()
                      toast(T('toast.preflightConfirmed'))
                      return true
                    } catch (error) {
                      toast(String(error.message ?? error), 'error')
                      return false
                    }
                  },
                  confirmed: confirmed === true,
                  onAutoRun: confirmed !== true
                    ? undefined
                    : async () => {
                      try {
                        await apiPost('task.run', { taskId })
                        await load()
                        onRefresh()
                        toast(T('toast.runStarted'))
                      } catch (error) {
                        toast(String(error.message ?? error), 'error')
                      }
                    },
                  onManualRun: confirmed !== true
                    ? undefined
                    : () => act('task.start', { taskId }, T('toast.started')),
                  debugPanel: h(DebugPanel, {
                    taskId,
                    debug: detail.debug ?? null,
                    busy,
                    onSaved: async () => { await load() },
                    toast,
                  }),
                  extra: (detail.status === 'completed' || detail.status === 'running')
                    ? h('div', { className: 'rw-banner', 'data-tone': 'info' },
                      detail.status === 'completed' ? T('taskDetail.completedNote') : T('taskDetail.runningNote', { title: detail.activeStage?.title ?? '' }))
                    : null,
              }))),
          ),
        // 右栏：执行实况在上、结构模板在下——先看这一跑在做什么，再看它按什么结构成文。
        h('div', { className: 'rw-col', style: { gap: 12, minWidth: 0 } },
          // 执行实况：这一跑在做什么。它在上，结构模板在下——先看过程，再看骨架。
          runStarted === true && showChecklist !== true
            ? h('div', { className: 'rw-card' },
              h(RunFeed, {
                taskId,
                running: runLive === true,
                onDone: () => { load(); onRefresh() },
                onShowChecklist: () => setShowChecklist(true),
              }))
            : null,
            h('div', { className: 'rw-card' },
              h('div', { className: 'rw-row', style: { gap: 8, flexWrap: 'wrap', marginBottom: 6 } },
                h('span', { className: 'rw-label' }, T('taskDetail.templateTitle')),
                h('div', { className: 'rw-spacer' }),
                h(Btn, {
                  size: 'sm',
                  disabled: busy,
                  onClick: async () => {
                    // Ask for the path in the panel's own dialog: window.prompt does not exist here.
                    const path = await askReason({
                      title: T('taskDetail.benchmarkPrompt'),
                      hint: T('taskDetail.benchmarkHint'),
                      minLength: 3,
                    })
                    if (path === null) return
                    setBusy(true)
                    try {
                      const result = await apiPost('task.benchmark', { taskId, referencePath: path })
                      toast(T('toast.benchmarked', {
                        length: String(result.report?.ratios?.length ?? '—'),
                        refs: String(result.report?.ratios?.references ?? '—'),
                      }))
                      await load()
                    } catch (error) {
                      toast(String(error.message ?? error), 'error')
                    } finally {
                      setBusy(false)
                    }
                  },
                }, T('taskDetail.benchmark'))),
              detail.template === null || detail.template === undefined
                ? h('div', { className: 'rw-hint' }, T('taskDetail.templateNone'))
                : h('div', null,
                  h('div', { className: 'rw-name', style: { fontWeight: 600 } }, String(detail.template.name ?? '')),
                  h('div', { className: 'rw-hint', style: { marginBottom: 4 } },
                    T('taskDetail.templateReason', { reason: String(detail.templateReason ?? '') })),
                  [
                    ['topics', 'taskDetail.templateTopics'],
                    ['sourceReports', 'taskDetail.templateSourceReports'],
                    ['applicableProblems', 'taskDetail.templateApplicableProblems'],
                    ['keywords', 'taskDetail.templateKeywords'],
                    ['tags', 'taskDetail.templateTags'],
                  ].map(([field, key]) => {
                    const values = detail.template[field]
                    if (!Array.isArray(values) || values.length === 0) return null
                    return h('div', { key: `tpl-meta-${field}`, className: 'rw-hint' },
                      T(key, { list: values.join('、') }))
                  }),
                  h('div', { className: 'rw-col', style: { gap: 2 } },
                    (detail.template.sections ?? []).map((section, index) => h('div', {
                      key: `tpl-${index}`,
                      className: 'rw-hint',
                    }, `${index + 1}. ${String(section.title ?? '')}`)))),
              detail.loop === null || detail.loop === undefined
                ? null
                : h('div', { className: 'rw-col', style: { gap: 2, marginTop: 10 } },
                  h('span', { className: 'rw-label' }, T('taskDetail.loopTitle')),
                  h('span', { className: 'rw-hint' },
                    T('taskDetail.loopStatus', {
                      done: detail.loop.round,
                      max: detail.loop.maxRounds,
                      used: detail.loop.usedReferences,
                    })),
                  h('span', { className: 'rw-hint' }, T('taskDetail.loopHint'))),
          ))),
        h(ContractEditor, {
          detail,
          busy,
          onSave: async contracts => {
            setBusy(true)
            try {
              await apiPost('task.snapshot.update', { taskId, contracts })
              toast(T('toast.contractsSaved'))
              await load()
              onRefresh()
              await runValidation()
            } catch (error) {
              toast(String(error.message ?? error), 'error')
            } finally {
              setBusy(false)
            }
          },
        }),
        h('div', { className: 'rw-section' }, T('taskDetail.familyTitle', { count: family.length })),
        h('div', { className: 'rw-card', style: { padding: 8 } },
          h(FamilyGraph, {
            tasks: family,
            activeId: detail.id,
            onOpen: id => {
              if (id !== detail.id) window.dispatchEvent(new CustomEvent('rw-open-task', { detail: id }))
            },
          })),
        h('div', { className: 'rw-section' }, T('taskDetail.eventsTitle')),
        h('div', { className: 'rw-card', style: { maxHeight: 180, overflow: 'auto' } },
          (detail.events ?? []).length === 0
            ? h('div', { className: 'rw-hint' }, T('taskDetail.noEvents'))
            : (detail.events ?? []).slice(-30).reverse().map((event, index) => h('div', { key: index, className: 'rw-row', style: { gap: 8, padding: '3px 0' } },
              h('span', { className: 'rw-hint rw-mono' }, fmtTime(event.at)),
              h('span', null, event.text)))),
        forkAt === null ? null : h(ForkDialog, {
          taskId,
          detail,
          stageIndex: forkAt,
          onClose: () => setForkAt(null),
          onCreated: childId => { setForkAt(null); onRefresh(); window.dispatchEvent(new CustomEvent('rw-open-task', { detail: childId })) },
          toast,
        }),
        acceptAt === null ? null : (() => {
          const target = detail.stages.find(item => item.index === acceptAt)
          if (target === undefined) return null
          return h(AcceptDialog, {
            stage: target,
            busy,
            toast,
            onCancel: () => setAcceptAt(null),
            onConfirm: async form => {
              setBusy(true)
              try {
                const result = await apiPost('task.stage.accept', {
                  taskId,
                  index: target.index,
                  reviewer: form.reviewer,
                  verdictId: form.verdictId,
                  skip: form.skip,
                  reason: form.reason,
                })
                setAcceptAt(null)
                await load()
                onRefresh()
                toast(result.task.status === 'completed'
                  ? T('toast.accepted')
                  : (form.skip === true ? T('toast.skipped') : T('toast.accepted')))
                if (result.task.activeStage !== null) setSelected(result.task.activeStage.index)
              } catch (error) {
                toast(String(error.message ?? error), 'error')
              } finally {
                setBusy(false)
              }
            },
          })
        })())
    }

    function ForkDialog({ taskId, detail, stageIndex, onClose, onCreated, toast }) {
      const [phase, setPhase] = useState('confirm')
      const [report, setReport] = useState(null)
      const [childId, setChildId] = useState(null)
      const [created, setCreated] = useState(false)
      const [busy, setBusy] = useState(false)

      const run = useCallback(async () => {
        setBusy(true)
        try {
          const result = await apiPost('task.fork', { taskId, stageIndex })
          setReport(result.report)
          setCreated(result.created === true)
          setChildId(result.taskId ?? null)
          setPhase('report')
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        } finally {
          setBusy(false)
        }
      }, [taskId, stageIndex, toast])

      const startChild = useCallback(async () => {
        if (childId === null) return
        setBusy(true)
        try {
          await apiPost('task.start', { taskId: childId })
          toast(T('toast.forkStarted'))
          onCreated(childId)
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        } finally {
          setBusy(false)
        }
      }, [childId, toast, onCreated])

      const discard = useCallback(async () => {
        if (childId === null) { onClose(); return }
        setBusy(true)
        try {
          await apiPost('task.delete', { taskIds: [childId], force: true })
          toast(T('toast.forkDiscarded'))
          onClose()
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        } finally {
          setBusy(false)
        }
      }, [childId, toast, onClose])

      // Nothing was created, so the only sensible action is to go back and fix
      // the parent (an unfinished or evidence-less stage cannot be inherited).
      if (phase === 'report' && created !== true) {
        const fails = report.checks.filter(check => check.status === 'fail')
        return h(Modal, {
          title: T('fork.refusedTitle'),
          subtitle: T('fork.refusedSubtitle', { index: stageIndex }),
          onClose,
          width: 'min(720px, calc(100vw - 48px))',
          footer: h(Btn, { onClick: onClose }, T('fork.backToTask')),
        },
        h('div', { className: 'rw-col', style: { gap: 10 } },
          h('div', { className: 'rw-banner', 'data-tone': 'error' }, T('fork.refusedBody', { list: fails.map(check => check.label).join('、') })),
          h(ReportView, { report, busy }),
          h('div', { className: 'rw-hint' }, T('fork.refusedHint'))))
      }

      return h(Modal, {
        title: T('fork.title', { index: stageIndex }),
        subtitle: T('fork.subtitle'),
        onClose,
        width: 'min(760px, calc(100vw - 48px))',
        footer: phase === 'confirm'
          ? h(React.Fragment, null,
            h(Btn, { onClick: onClose }, T('common.cancel')),
            h(Btn, { kind: 'primary', disabled: busy, onClick: run }, busy ? T('fork.running') : T('fork.run')))
          : h(React.Fragment, null,
            h(Btn, { kind: 'danger', disabled: busy, onClick: discard }, T('fork.discard')),
            h(Btn, { onClick: () => onCreated(childId) }, T('fork.later')),
            h(Btn, {
              kind: 'primary',
              disabled: busy || report === null || report.ok !== true,
              onClick: startChild,
              title: report !== null && report.ok !== true ? T('report.ackFirst') : undefined,
            }, busy ? T('fork.starting') : T('fork.start'))),
      },
      phase === 'confirm'
        ? h('div', { className: 'rw-col' },
          h('div', { className: 'rw-hint' }, T('fork.inheritList')),
          h('div', { className: 'rw-card', style: { padding: '8px 10px' } },
            detail.stages.slice(0, stageIndex).map(stage => h('div', { key: stage.id, className: 'rw-row', style: { gap: 6, padding: '3px 0' } },
              h(Tag, { tone: stage.status === 'done' ? 'ok' : 'warn' }, stageStatus(stage.status)),
              h('span', { className: 'rw-name', style: { fontWeight: 500 } }, stage.title),
              h('span', { className: 'rw-hint' }, T('stage.artifacts', { count: stage.artifacts.length }))))),
          h('div', { className: 'rw-banner', 'data-tone': 'info' }, T('fork.note')))
        : h(ReportView, {
          report,
          busy,
          confirmText: T('fork.start'),
          onConfirm: startChild,
          confirmDisabled: report === null || report.ok !== true,
          onAcknowledge: created !== true ? undefined : async () => {
            if (childId === null) return false
            try {
              await apiPost('task.acknowledge', { taskId: childId })
              toast(T('toast.acknowledged'))
              return true
            } catch (error) {
              toast(String(error.message ?? error), 'error')
              return false
            }
          },
          extra: h('div', { className: 'rw-hint' }, T('fork.created', { id: String(childId ?? '').slice(-6) })),
        }))
    }

    // -------------------------------------------------------------------- skills

    function SkillEditor({ initial, categories, busy, onCancel, onSave }) {
      const isNew = initial.id === undefined
      const [form, setForm] = useState({
        id: initial.id,
        key: initial.key ?? '',
        name: initial.name ?? '',
        description: initial.description ?? '',
        whenToUse: initial.whenToUse ?? '',
        category: initial.category ?? 'core',
        requires: initial.requires ?? ['none'],
        content: initial.content ?? '',
      })
      const toggleRequire = value => {
        const set = new Set(form.requires.filter(item => item !== 'none'))
        if (set.has(value)) set.delete(value)
        else set.add(value)
        setForm({ ...form, requires: set.size === 0 ? ['none'] : [...set] })
      }
      return h(Modal, {
        title: isNew ? T('skillEditor.newTitle') : T('skillEditor.editTitle'),
        subtitle: isNew ? T('skillEditor.newSubtitle') : T('skillEditor.editSubtitle'),
        onClose: onCancel,
        width: 'min(900px, calc(100vw - 48px))',
        footer: h(React.Fragment, null,
          h(Btn, { onClick: onCancel }, T('common.cancel')),
          h(Btn, { kind: 'primary', disabled: busy || form.name.trim() === '' || form.content.trim() === '', onClick: () => onSave(form) }, busy ? T('common.saving') : T('common.save'))),
      },
      h('div', { className: 'rw-col' },
        h('div', { className: 'rw-split' },
          h(Field, { label: T('skillEditor.name') }, h('input', { className: 'rw-input', value: form.name, onChange: event => setForm({ ...form, name: event.target.value }) })),
          h(Field, { label: T('skillEditor.key'), hint: T('skillEditor.keyHint') },
            h('input', { className: 'rw-input rw-mono', value: form.key, disabled: !isNew, onChange: event => setForm({ ...form, key: event.target.value }), placeholder: 'rh-my-skill' }))),
        h(Field, { label: T('skillEditor.description') }, h('input', { className: 'rw-input', value: form.description, onChange: event => setForm({ ...form, description: event.target.value }) })),
        h(Field, { label: T('skillEditor.whenToUse') }, h('input', { className: 'rw-input', value: form.whenToUse, onChange: event => setForm({ ...form, whenToUse: event.target.value }) })),
        h('div', { className: 'rw-row', style: { gap: 12, alignItems: 'flex-start', flexWrap: 'wrap' } },
          h(Field, { label: T('skillEditor.category') },
            h('select', { className: 'rw-select', value: form.category, onChange: event => setForm({ ...form, category: event.target.value }) },
              Object.entries(categories ?? {}).map(([key, label]) => h('option', { key, value: key }, label)))),
          h(Field, { label: T('skillEditor.requires') },
            h('div', { className: 'rw-row', style: { gap: 6, flexWrap: 'wrap' } },
              ['none', 'web', 'llm', 'filesystem', 'tex', 'python', 'lean', 'git'].map(value => h('span', {
                key: value,
                className: 'rw-chip',
                'data-on': form.requires.includes(value) ? '1' : '0',
                role: 'button',
                tabIndex: 0,
                onClick: () => toggleRequire(value),
                onKeyDown: event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggleRequire(value) } },
              }, T(`requires.${value}`)))))),
        h(Field, { label: T('skillEditor.content') },
          h('textarea', { className: 'rw-textarea', style: { minHeight: 220 }, 'data-mono': '1', value: form.content, onChange: event => setForm({ ...form, content: event.target.value }) }))))
    }

    // ------------------------------------------------------------------ filtering

    /**
     * Search + filter primitives shared by the skill and workflow libraries.
     *
     * With 82 skills in nine groups, scrolling is not a usable way to find one,
     * so both libraries get a search box and a few dropdowns. Matching is
     * case-insensitive and multi-term: "论文 评审" requires both words, which is
     * how people actually narrow a list down.
     */
    function matchTerms(haystack, terms) {
      if (terms.length === 0) return true
      const text = String(haystack ?? '').toLowerCase()
      return terms.every(term => text.includes(term))
    }

    function splitTerms(query) {
      return String(query ?? '').trim().toLowerCase().split(/\s+/).filter(term => term !== '')
    }

    /** One labelled dropdown; `options` is `[{ value, label }]`. */
    function FilterSelect({ label, value, options, onChange }) {
      return h('label', { className: 'rw-row', style: { gap: 4 } },
        h('span', { className: 'rw-hint' }, label),
        h('select', {
          className: 'rw-select',
          value,
          onChange: event => onChange(event.target.value),
        }, options.map(option => h('option', { key: option.value, value: option.value }, option.label))))
    }

    /**
     * The bar itself: search box, extra controls, then "showing N of M" and a
     * clear button that only appears when something is actually filtered out.
     */
    function FilterBar({ query, onQuery, placeholder, children, shown, total, onClear, clearLabel }) {
      const active = shown !== total || String(query ?? '').trim() !== ''
      return h('div', { className: 'rw-toolbar', style: { gap: 8, flexWrap: 'wrap' } },
        h('input', {
          className: 'rw-input',
          style: { maxWidth: 300 },
          type: 'search',
          value: query,
          placeholder,
          onChange: event => onQuery(event.target.value),
        }),
        ...(children ?? []),
        h('div', { className: 'rw-spacer' }),
        h('span', { className: 'rw-hint' }, T('filter.count', { shown, total })),
        active ? h(Btn, { size: 'sm', kind: 'ghost', onClick: onClear }, clearLabel ?? T('filter.clear')) : null)
    }

    /** What to show when the filters exclude everything. */
    function NoMatches({ hint }) {
      return h('div', { className: 'rw-empty' },
        h('div', { className: 'rw-name' }, T('filter.none')),
        h('div', { className: 'rw-hint', style: { marginTop: 4 } }, hint ?? T('filter.noneHint')))
    }

    /** One skill row. Extracted so the library table stays readable. */
    function SkillLibraryRow({ skill, onView, onCopy, onEdit, onRemove }) {
      return h('tr', null,
        h('td', null,
          h('div', { className: 'rw-row', style: { gap: 6 } },
            h('span', { className: 'rw-name' }, skill.name),
            skill.recommended === true ? h(Tag, { tone: 'brand' }, T('skill.recommended')) : null,
            skill.auxiliary === true ? h(Tag, null, T('skill.auxiliary')) : null,
            skill.enabled === false ? h(Tag, { tone: 'warn' }, T('skills.groupOff')) : null),
          h('div', { className: 'rw-mono rw-hint' }, skill.key),
          h('div', { className: 'rw-hint', style: { marginTop: 2, maxWidth: 460, lineHeight: '1.6' } },
            skill.description || T('common.noDescription')),
          String(skill.whenToUse ?? '').trim() === ''
            ? null
            : h('div', { className: 'rw-hint', style: { maxWidth: 460 } }, T('skills.whenToUse', { text: skill.whenToUse }))),
        h('td', null, h(Tag, null, skill.categoryLabel ?? skill.category)),
        h('td', null, skill.builtin ? h(Tag, { tone: 'brand' }, T('skill.builtin')) : h(Tag, null, T('common.custom'))),
        h('td', { className: 'rw-hint' }, `v${skill.version}`),
        h('td', { className: 'rw-hint' }, fmtTime(skill.updatedAt)),
        h('td', null, h('div', { className: 'rw-row', style: { gap: 4 } },
          h(Btn, { size: 'sm', onClick: onView }, T('common.view')),
          skill.builtin
            ? h(Btn, { size: 'sm', onClick: onCopy }, T('common.copy'))
            : h(Btn, { size: 'sm', onClick: onEdit }, T('common.edit')),
          skill.builtin
            ? h('span', { className: 'rw-hint', title: T('skills.builtinReadonlyHint') }, T('skills.readonly'))
            : h(Btn, { size: 'sm', kind: 'danger', onClick: onRemove }, T('common.delete')))))
    }

    /** One workflow row. */
    function WorkflowLibraryRow({ workflow, onView, onEdit, onCopy, onRemove }) {
      return h('tr', null,
        h('td', null,
          h('div', { className: 'rw-name' }, workflow.name),
          h('div', { className: 'rw-mono rw-hint' }, workflow.key)),
        h('td', null,
          h('div', { className: 'rw-hint' }, T('workflows.stepCount', { count: workflow.steps.length })),
          h('div', { className: 'rw-hint' }, workflow.steps.map(step => step.title).join(' → '))),
        h('td', null, workflow.builtin ? h(Tag, { tone: 'brand' }, T('workflow.builtin')) : h(Tag, null, T('common.custom'))),
        h('td', { className: 'rw-hint' }, `v${workflow.version}`),
        h('td', null, h('div', { className: 'rw-row', style: { gap: 4 } },
          h(Btn, { size: 'sm', onClick: onView }, T('common.view')),
          h(Btn, { size: 'sm', onClick: onEdit }, workflow.builtin ? T('workflows.saveAsNew') : T('common.edit')),
          h(Btn, { size: 'sm', onClick: onCopy }, T('common.copy')),
          workflow.builtin
            ? h('span', { className: 'rw-hint', title: T('workflows.builtinReadonlyHint') }, T('workflows.readonly'))
            : h(Btn, { size: 'sm', kind: 'danger', onClick: onRemove }, T('common.delete')))))
    }

    function SkillsView({ data, toast, onRefresh }) {
      const [editing, setEditing] = useState(null)
      const [viewing, setViewing] = useState(null)
      const [detail, setDetail] = useState(null)
      const [busy, setBusy] = useState(false)

      const open = useCallback(async skillId => {
        try {
          const result = await apiGet(`/skill?id=${encodeURIComponent(skillId)}`)
          setDetail(result.skill)
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        }
      }, [toast])

      const openEdit = useCallback(async skill => {
        try {
          const result = await apiGet(`/skill?id=${encodeURIComponent(skill.id)}`)
          setEditing({ ...BLANK_SKILL, ...result.skill, id: skill.id })
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        }
      }, [toast])

      const save = useCallback(async form => {
        setBusy(true)
        try {
          if (form.id === undefined) await apiPost('skill.create', form)
          else await apiPost('skill.update', form)
          toast(T('toast.skillSaved'))
          setEditing(null)
          setViewing(null)
          onRefresh()
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        } finally {
          setBusy(false)
        }
      }, [toast, onRefresh])

      const copy = useCallback(async skillId => {
        try {
          const result = await apiPost('skill.copy', { skillId })
          toast(T('toast.skillCopied', { key: result.key }))
          onRefresh()
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        }
      }, [toast, onRefresh])

      const remove = useCallback(async skillId => {
        try {
          await apiPost('skill.delete', { skillId })
          toast(T('toast.skillDeleted'))
          setViewing(null)
          onRefresh()
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        }
      }, [toast, onRefresh])

      // Filters survive a tab switch through module state, so coming back to the
      // library does not silently reset what the user was looking at.
      const [query, setQuery] = useState(SKILL_FILTER.query)
      const [category, setCategory] = useState(SKILL_FILTER.category)
      const [source, setSource] = useState(SKILL_FILTER.source)
      const [onlyRecommended, setOnlyRecommended] = useState(SKILL_FILTER.onlyRecommended)
      const [onlyUnavailable, setOnlyUnavailable] = useState(SKILL_FILTER.onlyUnavailable)

      useEffect(() => {
        SKILL_FILTER = { query, category, source, onlyRecommended, onlyUnavailable }
      }, [query, category, source, onlyRecommended, onlyUnavailable])

      const terms = useMemo(() => splitTerms(query), [query])
      const filtered = useMemo(() => data.skills.filter(skill => {
        // A group filter means that group's ledger rows. The auxiliary rules
        // skill sits in `core` but is not one of its 13, so it gets its own
        // option instead of inflating the count behind the label.
        if (category === 'auxiliary') {
          if (skill.auxiliary !== true) return false
        } else if (category !== 'all') {
          if (skill.category !== category || skill.auxiliary === true) return false
        }
        if (source === 'builtin' && skill.builtin !== true) return false
        if (source === 'custom' && skill.builtin === true) return false
        if (onlyRecommended && skill.recommended !== true) return false
        if (onlyUnavailable && skill.availability?.available !== false) return false
        return matchTerms([
          skill.name,
          skill.key,
          skill.description,
          skill.whenToUse,
          skill.categoryLabel,
          skill.category,
        ].join(' '), terms)
      }), [data.skills, category, source, onlyRecommended, onlyUnavailable, terms])

      const categoryOptions = useMemo(() => {
        const options = [
          { value: 'all', label: T('filter.allCategories') },
          ...(data.groups ?? []).map(group => ({
            value: group.key,
            label: `${group.label} (${group.count})`,
          })),
        ]
        const auxiliary = (data.skills ?? []).filter(skill => skill.auxiliary === true).length
        if (auxiliary > 0) {
          options.push({ value: 'auxiliary', label: `${T('filter.auxiliary')} (${auxiliary})` })
        }
        return options
      }, [data.groups, data.skills])

      const clearFilters = useCallback(() => {
        setQuery('')
        setCategory('all')
        setSource('all')
        setOnlyRecommended(false)
        setOnlyUnavailable(false)
      }, [])

      return h(React.Fragment, null,
        h('div', { className: 'rw-toolbar' },
          h(Btn, { kind: 'primary', onClick: () => setEditing({ ...BLANK_SKILL }) }, T('skills.new')),
          h('span', { className: 'rw-hint' }, T('skills.summary', { total: data.stats.skills, custom: data.stats.customSkills })),
          h('div', { className: 'rw-spacer' }),
          h(Btn, { kind: 'ghost', onClick: onRefresh }, T('common.refresh'))),
        h(FilterBar, {
          query,
          onQuery: setQuery,
          placeholder: T('filter.skillsPlaceholder'),
          shown: filtered.length,
          total: data.skills.length,
          onClear: clearFilters,
        },
        [
          h(FilterSelect, {
            key: 'category',
            label: T('filter.category'),
            value: category,
            options: categoryOptions,
            onChange: setCategory,
          }),
          h(FilterSelect, {
            key: 'source',
            label: T('filter.source'),
            value: source,
            options: [
              { value: 'all', label: T('filter.allSources') },
              { value: 'builtin', label: T('skill.builtin') },
              { value: 'custom', label: T('common.custom') },
            ],
            onChange: setSource,
          }),
          h('label', { key: 'rec', className: 'rw-check', style: { cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: onlyRecommended,
              onChange: event => setOnlyRecommended(event.target.checked),
            }),
            h('span', { className: 'rw-hint' }, T('filter.recommendedOnly'))),
          h('label', { key: 'unavail', className: 'rw-check', style: { cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: onlyUnavailable,
              onChange: event => setOnlyUnavailable(event.target.checked),
            }),
            h('span', { className: 'rw-hint' }, T('filter.unavailableOnly'))),
        ]),
        filtered.length === 0
          ? h(NoMatches, { hint: T('filter.skillsNoneHint') })
          : h('table', { className: 'rw-table' },
            h('thead', null, h('tr', null,
              h('th', { style: { width: '36%' } }, T('table.skill')),
              h('th', { style: { width: 130 } }, T('table.category')),
              h('th', { style: { width: 110 } }, T('table.source')),
              h('th', { style: { width: 70 } }, T('table.version')),
              h('th', { style: { width: 130 } }, T('table.updated')),
              h('th', { style: { width: 170 } }, T('table.actions')))),
            h('tbody', null, filtered.map(skill => h(SkillLibraryRow, {
              key: skill.id,
              skill,
              onView: () => { setViewing(skill); open(skill.id) },
              onCopy: () => copy(skill.id),
              onEdit: () => openEdit(skill),
              onRemove: async () => {
                const ok = await askConfirm({ title: T('skills.deleteConfirm', { name: skill.name }), danger: true })
                if (ok === true) remove(skill.id)
              },
            })))),
        viewing === null ? null : h(Modal, {
          title: viewing.name,
          subtitle: `${viewing.key} · ${viewing.builtin ? T('skills.builtinReadonly') : T('common.custom')}`,
          onClose: () => { setViewing(null); setDetail(null) },
          width: 'min(860px, calc(100vw - 48px))',
          footer: h(React.Fragment, null,
            h(Btn, { onClick: () => copy(viewing.id) }, T('skills.copyForEdit')),
            viewing.builtin ? null : h(Btn, { kind: 'primary', onClick: () => { setEditing({ ...BLANK_SKILL, ...viewing, id: viewing.id, content: detail?.content ?? '' }) } }, T('common.edit')),
            h(Btn, { onClick: () => { setViewing(null); setDetail(null) } }, T('common.close'))),
        }, detail === null ? h(Spinner) : h('div', { className: 'rw-col' },
          h(Field, { label: T('skillEditor.description') }, h('div', null, detail.description || T('common.none'))),
          h(Field, { label: T('skillEditor.whenToUse') }, h('div', null, detail.whenToUse || T('common.none'))),
          h(Field, { label: T('skillEditor.requires') }, h('div', null, (detail.requires ?? ['none']).map(key => T(`requires.${key}`)).join(' / '))),
          h(Field, { label: T('skillEditor.content') }, h('div', { className: 'rw-card', style: { whiteSpace: 'pre-wrap', maxHeight: 320, overflow: 'auto', lineHeight: '1.65', wordBreak: 'break-word' } }, detail.content)),
          h(Field, { label: T('skills.versionHistory', { count: detail.versions.length }) },
            h('div', { className: 'rw-col', style: { gap: 4 } },
              detail.versions.slice().reverse().map(version => h('div', { key: version.version, className: 'rw-row', style: { flexWrap: 'wrap' } },
                h(Tag, null, `v${version.version}`),
                h('span', { className: 'rw-hint' }, `${fmtTime(version.at)} · ${version.note ?? ''} · ${T('skills.chars', { count: version.chars })}`),
                viewing.builtin ? null : h(Btn, {
                  size: 'sm',
                  kind: 'ghost',
                  onClick: async () => {
                    try { await apiPost('skill.restore', { skillId: viewing.id, version: version.version }); toast(T('toast.restored')); open(viewing.id); onRefresh() } catch (error) { toast(String(error.message ?? error), 'error') }
                  },
                }, T('skills.restore')))))))),
        editing === null ? null : h(SkillEditor, {
          initial: editing,
          categories: data.categoryLabels,
          busy,
          onCancel: () => setEditing(null),
          onSave: save,
        }))
    }

    // --------------------------------------------------------------- templates

    const TEMPLATE_PAGE_SIZE = 20

    function templateKindLabel(kind) {
      if (kind === 'survey') return T('templates.kindSurvey')
      if (kind === 'review') return T('templates.kindReview')
      return T('templates.kindBoth')
    }

    function templateSourceLabel(source) {
      if (source === 'builtin') return T('templates.sourceBuiltin')
      if (source === 'loop') return T('templates.sourceLoop')
      return T('templates.sourceUser')
    }

    /** A ratio like { text: 0.6, figures: 0.2, tables: 0.2 } as readable percentages. */
    function templateRatioText(ratio) {
      if (ratio === null || ratio === undefined || typeof ratio !== 'object') return '—'
      const pct = value => `${Math.round((Number(value) || 0) * 1000) / 10}%`
      return T('templates.ratioText', { text: pct(ratio.text), figures: pct(ratio.figures), tables: pct(ratio.tables) })
    }

    /** One template as a table row: a dense list stays scannable when the library grows. */
    function TemplateLibraryRow({ template, onView, onRemove }) {
      const topics = Array.isArray(template.topics) ? template.topics : []
      const genres = Array.isArray(template.genres) ? template.genres : []
      const tags = Array.isArray(template.tags) ? template.tags : []
      const chips = (values, limit, tone) => h('div', { className: 'rw-row', style: { gap: 4, flexWrap: 'wrap' } },
        values.slice(0, limit).map((value, index) => h(Tag, { key: `${value}-${index}`, tone }, value)),
        values.length > limit ? h(Tag, { key: 'more' }, `+${values.length - limit}`) : null)
      return h('tr', null,
        h('td', null,
          h('div', { className: 'rw-row', style: { gap: 6, alignItems: 'center' } },
            h('span', { className: 'rw-name' }, template.name),
            template.hasAnalysis === true
              ? h(Tag, { tone: 'brand', title: T('templates.deepParsedHint') }, T('templates.deepParsed'))
              : null),
          String(template.notes ?? '').trim() === ''
            ? null
            : h('div', { className: 'rw-hint', style: { lineHeight: 1.55, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' } }, template.notes),
          tags.length === 0
            ? null
            : h('div', { className: 'rw-row', style: { gap: 4, flexWrap: 'wrap', marginTop: 3 } },
              tags.slice(0, 6).map((tag, index) => h(Tag, { key: `tag-${index}` }, `#${tag}`)),
              tags.length > 6 ? h(Tag, { key: 'tag-more' }, `+${tags.length - 6}`) : null)),
        h('td', null, h(Tag, null, templateKindLabel(template.kind))),
        h('td', null,
          h('div', null, h(Tag, { tone: template.source === 'loop' ? 'brand' : null }, templateSourceLabel(template.source))),
          template.source === 'loop' && Number(template.sourceRound) > 0
            ? h('div', { className: 'rw-hint' }, T('templates.roundLabel', { round: template.sourceRound }))
            : null),
        h('td', null, genres.length === 0
          ? h('span', { className: 'rw-hint' }, '—')
          : chips(genres, 3, 'brand')),
        h('td', null, topics.length === 0
          ? h('span', { className: 'rw-hint' }, '—')
          : chips(topics, 3)),
        h('td', { className: 'rw-hint' }, T('templates.sectionCount', { count: Number(template.sectionCount ?? 0) })),
        h('td', { className: 'rw-hint' }, String(template.updatedAt ?? '') === '' ? '—' : fmtTime(template.updatedAt)),
        h('td', null, h('div', { className: 'rw-row', style: { gap: 4, flexWrap: 'wrap' } },
          h(Btn, { size: 'sm', onClick: onView }, T('common.view')),
          template.source === 'builtin'
            ? h('span', { className: 'rw-hint', title: T('templates.builtinReadonly') }, T('skills.readonly'))
            : h(Btn, { size: 'sm', kind: 'danger', onClick: onRemove }, T('common.delete')))))
    }

    function TemplatesView({ data, toast, onRefresh }) {
      // Filters survive switching tabs, like the skill and workflow libraries.
      const [query, setQuery] = useState(TEMPLATE_FILTER.query)
      const [kind, setKind] = useState(TEMPLATE_FILTER.kind)
      const [source, setSource] = useState(TEMPLATE_FILTER.source)
      const [genre, setGenre] = useState(TEMPLATE_FILTER.genre)
      const [tag, setTag] = useState(TEMPLATE_FILTER.tag)
      const [sort, setSort] = useState(TEMPLATE_FILTER.sort)
      const [page, setPage] = useState(TEMPLATE_FILTER.page)
      const [reloadKey, setReloadKey] = useState(0)
      const [result, setResult] = useState({
        items: [],
        total: 0,
        totalAll: 0,
        bySource: { builtin: 0, user: 0, loop: 0 },
        genres: [],
        tags: [],
      })
      const [loading, setLoading] = useState(true)
      const [viewing, setViewing] = useState(null)
      const [detail, setDetail] = useState(null)
      const [detailLoading, setDetailLoading] = useState(false)

      useEffect(() => {
        TEMPLATE_FILTER = { query, kind, source, genre, tag, sort, page }
      }, [query, kind, source, genre, tag, sort, page])

      useEffect(() => {
        let cancelled = false
        setLoading(true)
        ;(async () => {
          try {
            const response = await apiPost('template.query', {
              query,
              kind,
              source,
              genre: genre === 'all' ? '' : genre,
              tag: tag === 'all' ? '' : tag,
              sort,
              limit: TEMPLATE_PAGE_SIZE,
              offset: page * TEMPLATE_PAGE_SIZE,
            })
            if (cancelled) return
            if (response?.ok === true) {
              setResult({
                items: Array.isArray(response.items) ? response.items : [],
                total: Number(response.total ?? 0),
                totalAll: Number(response.totalAll ?? 0),
                bySource: response.bySource ?? { builtin: 0, user: 0, loop: 0 },
                genres: Array.isArray(response.genres) ? response.genres : [],
                tags: Array.isArray(response.tags) ? response.tags : [],
              })
              const pages = Math.max(1, Math.ceil(Number(response.total ?? 0) / TEMPLATE_PAGE_SIZE))
              if (page > pages - 1) setPage(pages - 1)
            }
          } catch (error) {
            if (!cancelled) toast(String(error.message ?? error), 'error')
          } finally {
            if (!cancelled) setLoading(false)
          }
        })()
        return () => { cancelled = true }
        // `toast` is deliberately not a dependency: a fresh identity from the parent must
        // not refetch the page on every parent render.
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [query, kind, source, genre, tag, sort, page, reloadKey])

      const openDetail = useCallback(async templateId => {
        setDetail(null)
        setDetailLoading(true)
        try {
          const response = await apiPost('template.get', { templateId })
          setDetail(response?.template ?? null)
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        } finally {
          setDetailLoading(false)
        }
      }, [toast])

      const removeTemplate = useCallback(async template => {
        const ok = await askConfirm({ title: T('templates.deleteConfirm', { name: template.name }), danger: true })
        if (ok !== true) return
        try {
          await apiPost('template.delete', { templateId: template.id })
          toast(T('templates.deleted'))
          setViewing(null)
          setDetail(null)
          onRefresh()
          setReloadKey(value => value + 1)
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        }
      }, [toast, onRefresh])

      const changeQuery = value => { setQuery(value); setPage(0) }
      const changeKind = value => { setKind(value); setPage(0) }
      const changeSource = value => { setSource(value); setPage(0) }
      const changeGenre = value => { setGenre(value); setPage(0) }
      const changeTag = value => { setTag(value); setPage(0) }
      const changeSort = value => { setSort(value); setPage(0) }

      const clearFilters = useCallback(() => {
        setQuery('')
        setKind('all')
        setSource('all')
        setGenre('all')
        setTag('all')
        setSort('updated')
        setPage(0)
      }, [])

      const facetOptions = (values, allLabel, selected) => {
        const options = [{ value: 'all', label: allLabel }]
        for (const item of values ?? []) options.push({ value: item.value, label: `${item.value} (${item.count})` })
        if (selected !== 'all' && !options.some(option => option.value === selected)) options.push({ value: selected, label: selected })
        return options
      }
      const kindOptions = [
        { value: 'all', label: T('templates.kindAll') },
        { value: 'review', label: T('templates.kindReview') },
        { value: 'survey', label: T('templates.kindSurvey') },
        { value: 'both', label: T('templates.kindBoth') },
      ]
      const sourceOptions = [
        { value: 'all', label: T('filter.allSources') },
        { value: 'builtin', label: T('templates.sourceBuiltin') },
        { value: 'loop', label: T('templates.sourceLoop') },
        { value: 'user', label: T('templates.sourceUser') },
      ]
      const sortOptions = [
        { value: 'updated', label: T('templates.sortUpdated') },
        { value: 'name', label: T('templates.sortName') },
        { value: 'sections', label: T('templates.sortSections') },
      ]
      const genreOptions = facetOptions(result.genres, T('templates.genreAll'), genre)
      const tagOptions = facetOptions(result.tags, T('templates.tagAll'), tag)

      const totalPages = Math.max(1, Math.ceil(result.total / TEMPLATE_PAGE_SIZE))
      const pageIndex = Math.min(page, totalPages - 1)
      const from = result.total === 0 ? 0 : pageIndex * TEMPLATE_PAGE_SIZE + 1
      const to = result.total === 0 ? 0 : Math.min(result.total, pageIndex * TEMPLATE_PAGE_SIZE + result.items.length)
      const bySource = result.bySource ?? { builtin: 0, user: 0, loop: 0 }
      const detailRecord = detail
      const viewName = detailRecord?.name ?? viewing?.name ?? ''
      const hasDeep = detailRecord !== null && (
        (detailRecord.analysis !== null && detailRecord.analysis !== undefined)
        || (Array.isArray(detailRecord.sections) && detailRecord.sections.some(section => String(section?.argumentPath ?? '').trim() !== '')))
      const tagRow = values => (Array.isArray(values) && values.length > 0
        ? h('div', { className: 'rw-row', style: { gap: 4, flexWrap: 'wrap' } },
          values.map((value, index) => h(Tag, { key: `${index}` }, value)))
        : null)
      const metaLine = (key, values) => (Array.isArray(values) && values.length > 0
        ? h(Field, { key, label: T(key) }, tagRow(values))
        : null)

      return h(React.Fragment, null,
        h('div', { className: 'rw-toolbar' },
          h('span', { className: 'rw-hint' },
            T('templates.summary', {
              total: result.totalAll,
              builtin: bySource.builtin,
              loop: bySource.loop,
              user: bySource.user,
            })),
          h('div', { className: 'rw-spacer' }),
          h(Btn, { kind: 'ghost', onClick: () => { onRefresh(); setReloadKey(value => value + 1) } }, T('common.refresh'))),
        h(FilterBar, {
          query,
          onQuery: changeQuery,
          placeholder: T('templates.searchPlaceholder'),
          shown: result.total,
          total: result.totalAll,
          onClear: clearFilters,
        },
        [
          h(FilterSelect, { key: 'kind', label: T('templates.kind'), value: kind, options: kindOptions, onChange: changeKind }),
          h(FilterSelect, { key: 'source', label: T('filter.source'), value: source, options: sourceOptions, onChange: changeSource }),
          h(FilterSelect, { key: 'genre', label: T('templates.genre'), value: genre, options: genreOptions, onChange: changeGenre }),
          h(FilterSelect, { key: 'tag', label: T('templates.tag'), value: tag, options: tagOptions, onChange: changeTag }),
          h(FilterSelect, { key: 'sort', label: T('templates.sort'), value: sort, options: sortOptions, onChange: changeSort }),
        ]),
        h('div', { className: 'rw-row', style: { gap: 8, flexWrap: 'wrap', marginBottom: 8 } },
          h('span', { className: 'rw-hint' },
            T('templates.pageInfo', { page: pageIndex + 1, pages: totalPages, from, to, total: result.total })),
          loading ? h('span', { className: 'rw-hint' }, T('templates.loading')) : null),
        result.items.length === 0
          ? (loading
            ? h('div', { className: 'rw-row', style: { padding: 12 } }, h(Spinner))
            : (result.totalAll === 0
              ? h(Empty, { title: T('templates.empty'), hint: T('templates.emptyHint') })
              : h(NoMatches, { hint: T('templates.noneHint') })))
          : h('table', { className: 'rw-table' },
            h('thead', null, h('tr', null,
              h('th', { style: { width: '27%' } }, T('table.template')),
              h('th', { style: { width: 80 } }, T('templates.kind')),
              h('th', { style: { width: 110 } }, T('table.source')),
              h('th', { style: { width: '13%' } }, T('templates.metaGenres')),
              h('th', { style: { width: '13%' } }, T('templates.metaTopics')),
              h('th', { style: { width: 70 } }, T('templates.sectionsShort')),
              h('th', { style: { width: 130 } }, T('table.updated')),
              h('th', { style: { width: 150 } }, T('table.actions')))),
            h('tbody', null, result.items.map(template => h(TemplateLibraryRow, {
              key: template.id,
              template,
              onView: () => { setViewing(template); openDetail(template.id) },
              onRemove: () => removeTemplate(template),
            })))),
        h('div', { className: 'rw-row', style: { justifyContent: 'flex-end', gap: 8, marginTop: 10 } },
          h(Btn, { size: 'sm', disabled: pageIndex <= 0 || loading, onClick: () => setPage(Math.max(0, pageIndex - 1)) }, T('templates.prevPage')),
          h('span', { className: 'rw-hint' }, `${pageIndex + 1} / ${totalPages}`),
          h(Btn, { size: 'sm', disabled: pageIndex >= totalPages - 1 || loading, onClick: () => setPage(Math.min(totalPages - 1, pageIndex + 1)) }, T('templates.nextPage'))),
        viewing === null ? null : h(Modal, {
          title: viewName,
          subtitle: detailRecord === null
            ? ''
            : `${templateKindLabel(detailRecord.kind)} · ${templateSourceLabel(detailRecord.source)}${Number(detailRecord.sourceRound) > 0 ? ` · ${T('templates.roundLabel', { round: detailRecord.sourceRound })}` : ''}`,
          onClose: () => { setViewing(null); setDetail(null) },
          width: 'min(920px, calc(100vw - 48px))',
          footer: h(React.Fragment, null,
            detailRecord !== null && detailRecord.source !== 'builtin'
              ? h(Btn, { kind: 'danger', onClick: () => removeTemplate(detailRecord) }, T('common.delete'))
              : null,
            h(Btn, { onClick: () => { setViewing(null); setDetail(null) } }, T('common.close'))),
        }, detailLoading
          ? h(Spinner)
          : (detailRecord === null
            ? h('div', { className: 'rw-hint' }, T('common.loading'))
            : h('div', { className: 'rw-col', style: { gap: 10 } },
              metaLine('templates.metaGenres', detailRecord.genres),
              metaLine('templates.metaTopics', detailRecord.topics),
              metaLine('templates.metaSourceReports', detailRecord.sourceReports),
              metaLine('templates.metaProblems', detailRecord.applicableProblems),
              metaLine('templates.metaKeywords', detailRecord.keywords),
              metaLine('templates.metaTags', detailRecord.tags),
              String(detailRecord.notes ?? '').trim() === ''
                ? null
                : h(Field, { label: T('templates.metaNotes') }, h('div', { style: { lineHeight: 1.65 } }, detailRecord.notes)),
              hasDeep
                ? h('div', { className: 'rw-card' },
                  h('div', { className: 'rw-section', style: { marginTop: 0 } }, T('templates.analysisTitle')),
                  detailRecord.analysis !== null && detailRecord.analysis !== undefined
                    ? h(React.Fragment, null,
                      h(Field, { label: T('templates.analysisOverallLogic') }, h('div', { style: { lineHeight: 1.65, whiteSpace: 'pre-wrap' } }, String(detailRecord.analysis.overallLogic ?? '—'))),
                      h(Field, { label: T('templates.analysisConclusionPath') }, h('div', { style: { lineHeight: 1.65, whiteSpace: 'pre-wrap' } }, String(detailRecord.analysis.conclusionPath ?? '—'))),
                      h(Field, { label: T('templates.analysisVisualRatio') }, h('div', null, templateRatioText(detailRecord.analysis.visualRatio))))
                    : null)
                : h('div', { className: 'rw-hint', style: { lineHeight: 1.65 } }, T('templates.noDeepParse')),
              detailRecord.expression !== null && detailRecord.expression !== undefined
                ? h('div', { className: 'rw-card' },
                  h('div', { className: 'rw-section', style: { marginTop: 0 } }, T('templates.expressionTitle')),
                  metaLine('templates.expressionFrontMatter', detailRecord.expression.frontMatter),
                  metaLine('templates.expressionChartStyle', detailRecord.expression.chartStyle),
                  h('div', { className: 'rw-kv' },
                    h('span', { className: 'rw-label' }, T('templates.expressionExecSummary')),
                    h('span', null, detailRecord.expression.hasExecutiveSummary === true ? T('common.yes') : T('common.no')),
                    h('span', { className: 'rw-label' }, T('templates.expressionChapterSummary')),
                    h('span', null, detailRecord.expression.hasChapterSummary === true ? T('common.yes') : T('common.no')),
                    h('span', { className: 'rw-label' }, T('templates.expressionTitleStyle')),
                    h('span', { style: { lineHeight: 1.65, whiteSpace: 'pre-wrap' } }, String(detailRecord.expression.titleStyle ?? '—')),
                    h('span', { className: 'rw-label' }, T('templates.expressionPagePattern')),
                    h('span', { style: { lineHeight: 1.65, whiteSpace: 'pre-wrap' } }, String(detailRecord.expression.pagePattern ?? '—')),
                    h('span', { className: 'rw-label' }, T('templates.expressionRecommendationStyle')),
                    h('span', { style: { lineHeight: 1.65, whiteSpace: 'pre-wrap' } }, String(detailRecord.expression.recommendationStyle ?? '—')),
                    h('span', { className: 'rw-label' }, T('templates.expressionSourceStyle')),
                    h('span', { style: { lineHeight: 1.65, whiteSpace: 'pre-wrap' } }, String(detailRecord.expression.sourceStyle ?? '—'))))
                : null,
              h('div', { className: 'rw-section' }, T('templates.sectionsTitle', { count: Array.isArray(detailRecord.sections) ? detailRecord.sections.length : 0 })),
              (Array.isArray(detailRecord.sections) ? detailRecord.sections : []).map((section, index) => {
                const sources = Array.isArray(section?.dataSources) ? section.dataSources : []
                const sectionDeep = String(section?.argumentPath ?? '').trim() !== ''
                  || String(section?.argumentResult ?? '').trim() !== '' || sources.length > 0
                  || (section?.visualRatio !== null && section?.visualRatio !== undefined)
                return h('div', { key: `sec-${index}`, className: 'rw-card' },
                  h('div', { className: 'rw-row', style: { gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
                    h('span', { className: 'rw-name' }, `${index + 1}. ${String(section?.title ?? '')}`),
                    h(Tag, { tone: section?.required === false ? null : 'brand' }, section?.required === false ? T('templates.sectionOptional') : T('templates.sectionRequired')),
                    h('span', { className: 'rw-hint' }, T('templates.sectionMeta', {
                      minWords: Number(section?.minWords) > 0 ? Number(section.minWords) : '—',
                      required: section?.required === false ? T('templates.sectionOptional') : T('templates.sectionRequired'),
                    }))),
                  String(section?.intent ?? '').trim() === ''
                    ? null
                    : h('div', { className: 'rw-hint', style: { marginTop: 4, lineHeight: 1.6, whiteSpace: 'pre-wrap' } }, section.intent),
                  sectionDeep
                    ? h('div', { style: { marginTop: 6 } },
                      String(section?.argumentPath ?? '').trim() === ''
                        ? null
                        : h(Field, { label: T('templates.sectionArgumentPath') }, h('div', { style: { lineHeight: 1.65, whiteSpace: 'pre-wrap' } }, section.argumentPath)),
                      sources.length === 0 ? null : h(Field, { label: T('templates.sectionDataSources') }, tagRow(sources)),
                      String(section?.argumentResult ?? '').trim() === ''
                        ? null
                        : h(Field, { label: T('templates.sectionArgumentResult') }, h('div', { style: { lineHeight: 1.65, whiteSpace: 'pre-wrap' } }, section.argumentResult)),
                      section?.visualRatio !== null && section?.visualRatio !== undefined
                        ? h(Field, { label: T('templates.sectionVisualRatio') }, h('div', null, templateRatioText(section.visualRatio)))
                        : null)
                    : null)
              }),
              (detailRecord.sourceTaskId || detailRecord.sourceWorkflowKey || Number(detailRecord.sourceRound) > 0 || detailRecord.createdBy)
                ? h('div', { className: 'rw-card' },
                  h('div', { className: 'rw-section', style: { marginTop: 0 } }, T('templates.provenance')),
                  h('div', { className: 'rw-kv' },
                    detailRecord.sourceTaskId ? [h('span', { key: 'lt', className: 'rw-label' }, T('templates.provenanceTask')), h('span', { key: 'lv' }, String(detailRecord.sourceTaskId))] : null,
                    detailRecord.sourceWorkflowKey ? [h('span', { key: 'wt', className: 'rw-label' }, T('templates.provenanceWorkflow')), h('span', { key: 'wv' }, String(detailRecord.sourceWorkflowKey))] : null,
                    Number(detailRecord.sourceRound) > 0 ? [h('span', { key: 'rt', className: 'rw-label' }, T('templates.provenanceRound')), h('span', { key: 'rv' }, String(detailRecord.sourceRound))] : null,
                    detailRecord.createdBy ? [h('span', { key: 'ct', className: 'rw-label' }, T('templates.provenanceCreatedBy')), h('span', { key: 'cv' }, String(detailRecord.createdBy))] : null,
                    detailRecord.createdAt ? [h('span', { key: 'cat', className: 'rw-label' }, T('templates.createdAt')), h('span', { key: 'cav' }, fmtTime(detailRecord.createdAt))] : null,
                    detailRecord.updatedAt ? [h('span', { key: 'uat', className: 'rw-label' }, T('templates.updatedAt')), h('span', { key: 'uav' }, fmtTime(detailRecord.updatedAt))] : null))
                : null))))
    }

    // ----------------------------------------------------------------- workflows

    function WorkflowEditor({ initial, skills, categories, busy, onCancel, onSave }) {
      // A blank object means "create": the panel opens the editor with `{}` because
      // `null` is already the sentinel for "no editor open".
      const isNew = initial === null || initial?.id === undefined
      const [form, setForm] = useState({
        id: initial?.id,
        name: initial?.name ?? '',
        description: initial?.description ?? '',
        skillKeys: initial?.skillKeys ?? [],
        contracts: initial?.contracts ?? { review: '', acceptance: '', exit: '' },
      })
      const builtin = initial?.builtin === true
      return h(Modal, {
        title: isNew ? T('workflowEditor.newTitle') : (builtin ? T('workflowEditor.builtinTitle') : T('workflowEditor.editTitle')),
        subtitle: builtin ? T('workflowEditor.builtinSubtitle') : T('workflowEditor.editSubtitle'),
        onClose: onCancel,
        width: 'min(1080px, calc(100vw - 48px))',
        footer: h(React.Fragment, null,
          h(Btn, { onClick: onCancel }, T('common.cancel')),
          h(Btn, {
            kind: 'primary',
            disabled: busy || form.name.trim() === '' || form.skillKeys.length === 0,
            onClick: () => onSave(form),
          }, busy ? T('common.saving') : (builtin ? T('workflowEditor.saveAsNew') : T('common.save')))),
      },
      h('div', { className: 'rw-col' },
        h('div', { className: 'rw-split' },
          h(Field, { label: T('workflowEditor.name') }, h('input', { className: 'rw-input', value: form.name, onChange: event => setForm({ ...form, name: event.target.value }) })),
          h(Field, { label: T('workflowEditor.description') }, h('input', { className: 'rw-input', value: form.description, onChange: event => setForm({ ...form, description: event.target.value }) }))),
        h(SkillChainBuilder, { skills, value: form.skillKeys, onChange: skillKeys => setForm({ ...form, skillKeys }), categories }),
        h('div', { className: 'rw-section' }, T('workflowEditor.contractsTitle')),
        h(Field, { label: T('contracts.review') }, h('textarea', { className: 'rw-textarea', value: form.contracts.review, onChange: event => setForm({ ...form, contracts: { ...form.contracts, review: event.target.value } }) })),
        h(Field, { label: T('contracts.acceptance') }, h('textarea', { className: 'rw-textarea', value: form.contracts.acceptance, onChange: event => setForm({ ...form, contracts: { ...form.contracts, acceptance: event.target.value } }) })),
        h(Field, { label: T('contracts.exit') }, h('textarea', { className: 'rw-textarea', value: form.contracts.exit, onChange: event => setForm({ ...form, contracts: { ...form.contracts, exit: event.target.value } }) }))))
    }

    function WorkflowsView({ data, toast, onRefresh }) {
      const [editing, setEditing] = useState(null)
      const [viewing, setViewing] = useState(null)
      // The list rows carry no version history; that only comes from the detail
      // endpoint, so the dialog loads it instead of assuming it is there.
      const [detail, setDetail] = useState(null)
      const [busy, setBusy] = useState(false)

      const open = useCallback(async workflow => {
        setViewing(workflow)
        setDetail(null)
        try {
          const result = await apiGet(`/workflow?id=${encodeURIComponent(workflow.id)}`)
          setDetail(result.workflow ?? null)
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        }
      }, [toast])

      const save = useCallback(async form => {
        setBusy(true)
        try {
          const result = form.id === undefined
            ? await apiPost('workflow.create', form)
            : await apiPost('workflow.update', form)
          toast(result.created === true ? T('toast.workflowCreated', { name: result.name }) : T('toast.workflowSaved'))
          setEditing(null)
          setViewing(null)
          onRefresh()
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        } finally {
          setBusy(false)
        }
      }, [toast, onRefresh])

      const copy = useCallback(async workflowId => {
        try { await apiPost('workflow.copy', { workflowId }); toast(T('toast.workflowCopied')); onRefresh() } catch (error) { toast(String(error.message ?? error), 'error') }
      }, [toast, onRefresh])

      const remove = useCallback(async workflowId => {
        try {
          await apiPost('workflow.delete', { workflowId })
          toast(T('toast.workflowDeleted'))
          setViewing(null)
          setDetail(null)
          onRefresh()
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        }
      }, [toast, onRefresh])

      const [query, setQuery] = useState(WORKFLOW_FILTER.query)
      const [source, setSource] = useState(WORKFLOW_FILTER.source)
      const [group, setGroup] = useState(WORKFLOW_FILTER.group)
      const [onlyRunnable, setOnlyRunnable] = useState(WORKFLOW_FILTER.onlyRunnable)

      useEffect(() => {
        WORKFLOW_FILTER = { query, source, group, onlyRunnable }
      }, [query, source, group, onlyRunnable])

      const terms = useMemo(() => splitTerms(query), [query])
      // Which skills are switched on right now, so "only runnable" is a fact and
      // not a guess: a workflow is runnable when every step's skill is enabled.
      const enabledSkills = useMemo(() => new Set(
        (data.skills ?? []).filter(skill => skill.enabled !== false).map(skill => skill.key),
      ), [data.skills])
      const runnable = useCallback(workflow => (workflow.skillKeys ?? [])
        .every(key => enabledSkills.has(key)), [enabledSkills])

      const filtered = useMemo(() => data.workflows.filter(workflow => {
        if (source === 'builtin' && workflow.builtin !== true) return false
        if (source === 'custom' && workflow.builtin === true) return false
        if (group !== 'all' && !(workflow.groups ?? []).includes(group)) return false
        if (onlyRunnable && !runnable(workflow)) return false
        return matchTerms([
          workflow.name,
          workflow.key,
          workflow.description,
          (workflow.groups ?? []).map(key => data.categoryLabels?.[key] ?? key).join(' '),
          workflow.steps.map(step => `${step.title} ${step.skillKey}`).join(' '),
        ].join(' '), terms)
      }), [data.workflows, data.categoryLabels, source, group, onlyRunnable, runnable, terms])

      const groupOptions = useMemo(() => [
        { value: 'all', label: T('filter.allCategories') },
        ...(data.groups ?? []).map(item => ({ value: item.key, label: item.label })),
      ], [data.groups])

      const clearFilters = useCallback(() => {
        setQuery('')
        setSource('all')
        setGroup('all')
        setOnlyRunnable(false)
      }, [])

      return h(React.Fragment, null,
        h('div', { className: 'rw-toolbar' },
          h(Btn, { kind: 'primary', onClick: () => setEditing({}) }, T('workflows.new')),
          h('span', { className: 'rw-hint' }, T('workflows.summary', { total: data.stats.workflows, custom: data.stats.customWorkflows })),
          h('div', { className: 'rw-spacer' }),
          h(Btn, { kind: 'ghost', onClick: onRefresh }, T('common.refresh'))),
        h(FilterBar, {
          query,
          onQuery: setQuery,
          placeholder: T('filter.workflowsPlaceholder'),
          shown: filtered.length,
          total: data.workflows.length,
          onClear: clearFilters,
        },
        [
          h(FilterSelect, {
            key: 'group',
            label: T('filter.group'),
            value: group,
            options: groupOptions,
            onChange: setGroup,
          }),
          h(FilterSelect, {
            key: 'source',
            label: T('filter.source'),
            value: source,
            options: [
              { value: 'all', label: T('filter.allSources') },
              { value: 'builtin', label: T('workflow.builtin') },
              { value: 'custom', label: T('common.custom') },
            ],
            onChange: setSource,
          }),
          h('label', { key: 'runnable', className: 'rw-check', style: { cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: onlyRunnable,
              onChange: event => setOnlyRunnable(event.target.checked),
            }),
            h('span', { className: 'rw-hint' }, T('filter.runnableOnly'))),
        ]),
        filtered.length === 0
          ? h(NoMatches, { hint: T('filter.workflowsNoneHint') })
          : h('table', { className: 'rw-table' },
            h('thead', null, h('tr', null,
              h('th', { style: { width: '26%' } }, T('table.workflow')),
              h('th', null, T('table.steps')),
              h('th', { style: { width: 120 } }, T('table.source')),
              h('th', { style: { width: 70 } }, T('table.version')),
              h('th', { style: { width: 220 } }, T('table.actions')))),
            h('tbody', null, filtered.map(workflow => h(WorkflowLibraryRow, {
              key: workflow.id,
              workflow,
              onView: () => open(workflow),
              onEdit: () => setEditing(workflow),
              onCopy: () => copy(workflow.id),
              onRemove: async () => {
                const ok = await askConfirm({ title: T('workflows.deleteConfirm', { name: workflow.name }), danger: true })
                if (ok === true) remove(workflow.id)
              },
            })))),
        editing === null ? null : h(WorkflowEditor, {
          initial: editing,
          skills: data.skills,
          categories: data.categoryLabels,
          busy,
          onCancel: () => setEditing(null),
          onSave: save,
        }),
        viewing === null ? null : h(WorkflowDetailDialog, {
          workflow: viewing,
          detail,
          onCopy: () => copy(viewing.id),
          onEdit: () => { setEditing(viewing); setViewing(null); setDetail(null) },
          onClose: () => { setViewing(null); setDetail(null) },
          onRefresh,
          toast,
        }))
    }

    /**
     * The workflow "view" dialog.
     *
     * It renders from `detail` (which the detail endpoint loads) and only falls
     * back to the list row for the title, because a list row carries no version
     * history — reading `versions` off it crashed the whole panel.
     */
    function WorkflowDetailDialog({ workflow, detail, onCopy, onEdit, onClose, onRefresh, toast }) {
      const shown = detail ?? null
      const versions = shown?.versions ?? []
      return h(Modal, {
        title: workflow.name,
        subtitle: `${workflow.key} · ${workflow.builtin ? T('workflows.builtinReadonly') : T('common.custom')} · v${workflow.version}`,
        onClose,
        width: 'min(860px, calc(100vw - 48px))',
        footer: h(React.Fragment, null,
          h(Btn, { onClick: onCopy }, T('common.copy')),
          h(Btn, { kind: 'primary', onClick: onEdit }, workflow.builtin ? T('workflows.saveAsNew') : T('common.edit')),
          h(Btn, { onClick: onClose }, T('common.close'))),
      }, shown === null ? h(Spinner) : h('div', { className: 'rw-col' },
        h(Field, { label: T('workflowEditor.description') }, h('div', null, shown.description || T('common.none'))),
        h(Field, { label: T('table.steps') }, h('div', { className: 'rw-col', style: { gap: 4 } },
          (shown.steps ?? []).map(step => h('div', { key: step.index, className: 'rw-row' },
            h('span', { className: 'rw-stage-idx', style: { width: 22 } }, `${step.index}`),
            h('span', { className: 'rw-name', style: { fontWeight: 500 } }, step.title),
            step.missing ? h(Tag, { tone: 'error' }, T('workflows.missingSkill')) : h('span', { className: 'rw-hint' }, step.skillKey))))),
        h('div', { className: 'rw-section' }, T('report.contractsTitle')),
        h(ContractBlock, { contracts: shown.contracts }),
        h('div', { className: 'rw-section' }, T('workflows.versionHistory', { count: versions.length })),
        h('div', { className: 'rw-col', style: { gap: 3 } },
          versions.slice().reverse().map(version => h('div', { key: version.version, className: 'rw-row', style: { flexWrap: 'wrap' } },
            h(Tag, null, `v${version.version}`),
            h('span', { className: 'rw-hint' }, `${fmtTime(version.at)} · ${version.note ?? ''}`),
            shown.builtin ? null : h(Btn, {
              size: 'sm',
              kind: 'ghost',
              onClick: async () => {
                try {
                  await apiPost('workflow.restore', { workflowId: shown.id, version: version.version })
                  toast(T('toast.restored'))
                  onClose()
                  onRefresh()
                } catch (error) {
                  toast(String(error.message ?? error), 'error')
                }
              },
            }, T('skills.restore')))))))
    }

    // ------------------------------------------------------------------- settings

    function LanguagePicker({ value, onChange, options, labelledBy }) {
      return h('div', { className: 'rw-row', role: 'radiogroup', 'aria-labelledby': labelledBy, style: { gap: 6, flexWrap: 'wrap' } },
        options.map(option => h('span', {
          key: option.code,
          className: 'rw-chip',
          'data-on': option.code === value ? '1' : '0',
          role: 'radio',
          tabIndex: 0,
          'aria-checked': option.code === value ? 'true' : 'false',
          onClick: () => onChange(option.code),
          onKeyDown: event => {
            if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onChange(option.code) }
          },
        }, option.label)))
    }

    /**
     * Model roles: pick which model does what.
     *
     * The list comes from the host's `llm` service (provider + advertised models).
     * A model that the profile already uses is always offered even when a provider
     * advertises nothing, otherwise the page would claim there is nothing to choose
     * on a perfectly working profile.
     */
    function ModelRolesCard({ settings, toast, onSaved }) {
      const [data, setData] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      // Which route is being probed, and the last probe result (kept beside the row).
      const [probing, setProbing] = useState(null)
      const [probeResult, setProbeResult] = useState(null)
      const roles = settings.modelRoles ?? {}
      const independence = settings.roleIndependence ?? null

      const load = useCallback(async () => {
        setBusy(true)
        try {
          const result = await apiPost('models.list', {})
          setData(result)
          setError(null)
        } catch (err) {
          setError(String(err.message ?? err))
        } finally {
          setBusy(false)
        }
      }, [])
      useEffect(() => { load() }, [load])

      const assign = async (role, route) => {
        setBusy(true)
        try {
          await apiPost('models.assign', { role, route })
          toast(route === null ? T('toast.modelRoleCleared') : T('toast.modelRoleSaved'))
          await onSaved()
        } catch (err) {
          toast(String(err.message ?? err), 'error')
        } finally {
          setBusy(false)
        }
      }

      // Group models by provider, and add the profile default when a provider
      // advertised nothing so the choice is never empty for a working profile.
      const grouped = useMemo(() => {
        const models = [...(data?.models ?? [])]
        const fallback = data?.defaultSelection ?? null
        if (fallback !== null && !models.some(item => item.provider === fallback.provider && item.model === fallback.model)) {
          models.unshift({
            provider: fallback.provider,
            providerName: fallback.provider,
            model: fallback.model,
            name: fallback.model,
            description: '',
            family: fallback.family ?? familyOfModel(fallback.model),
            contextWindow: null,
            fromProfile: true,
          })
        }
        const byProvider = new Map()
        for (const item of models) {
          if (!byProvider.has(item.provider)) byProvider.set(item.provider, [])
          byProvider.get(item.provider).push(item)
        }
        return [...byProvider.entries()]
      }, [data])

      const hint = role => {
        if (role === 'reviewer') {
          if (independence === null) return null
          if (independence.independent === true) {
            return h(Tag, { tone: 'ok' }, T('role.independent'))
          }
          if (independence.reason === 'same-route') {
            return h(Tag, { tone: 'error' }, T('role.sameRoute'))
          }
          return h(Tag, { tone: 'warn' }, T('role.sameFamily', { family: independence.executorFamily ?? '—' }))
        }
        return null
      }

      return h('div', { className: 'rw-card' },
        h('div', { className: 'rw-row', style: { gap: 8 } },
          h('div', { className: 'rw-section', style: { marginTop: 0, borderLeft: 'none', paddingLeft: 0 } },
            T('settings.modelRoles')),
          h('div', { className: 'rw-spacer' }),
          h(Btn, { size: 'sm', kind: 'ghost', disabled: busy, onClick: load }, T('common.refresh'))),
        h('div', { className: 'rw-hint', style: { marginBottom: 10 } }, T('settings.modelRolesHint')),
        data === null || data.error !== null
          ? h('div', { className: 'rw-banner', 'data-tone': data?.error ? 'warn' : 'info' },
            busy ? T('settings.modelsLoading') : (data?.error ?? T('settings.modelsLoading')))
          : (grouped.length === 0
            ? h('div', { className: 'rw-banner', 'data-tone': 'warn' }, T('settings.modelsNone'))
            : null),
        grouped.map(([provider, models]) => h('div', { key: provider, style: { marginBottom: 10 } },
          h('div', { className: 'rw-label' }, provider),
          h('div', { className: 'rw-col', style: { gap: 4, marginTop: 4 } },
            models.map(item => h('div', {
              key: `${item.provider}/${item.model}`,
              className: 'rw-card',
              style: { padding: '8px 10px' },
            },
            h('div', { className: 'rw-row', style: { gap: 6, flexWrap: 'wrap' } },
              h('span', { className: 'rw-name', style: { fontWeight: 500 } }, item.name || item.model),
              item.fromProfile === true ? h(Tag, { tone: 'brand' }, T('settings.modelsFromProfile')) : null,
              h('span', { className: 'rw-hint' }, T('role.family', { family: item.family || '—' })),
              item.contextWindow ? h('span', { className: 'rw-hint' }, `${item.contextWindow}`) : null,
              h('div', { className: 'rw-spacer' }),
              // One button per unassigned role: the whole point is "assign THIS model
              // to THAT role", which a per-model row expresses better than a per-role
              // dropdown that lists the same models three times.
              // A provider can advertise a model the account has not activated; the
              // call then fails hours later. Probe before assigning.
              h(Btn, {
                size: 'sm',
                kind: 'ghost',
                disabled: busy || probing !== null,
                title: T('role.probeHint'),
                onClick: async () => {
                  setProbing(`${item.provider}/${item.model}`)
                  try {
                    const result = await apiPost('models.probe', { route: { provider: item.provider, model: item.model } })
                    setProbeResult({ key: `${item.provider}/${item.model}`, ok: result.ok === true, text: result.ok === true ? (result.reply || 'OK') : String(result.error ?? '') })
                    toast(result.ok === true ? T('role.probeOk') : T('role.probeFail'), result.ok === true ? undefined : 'error')
                  } catch (err) {
                    toast(String(err.message ?? err), 'error')
                  } finally {
                    setProbing(null)
                  }
                },
              }, probing === `${item.provider}/${item.model}` ? '…' : T('role.probe')),
              MODEL_ROLE_LABELS.map(entry => {
                const current = roles[entry.key]
                const isCurrent = current?.provider === item.provider && current?.model === item.model
                return h(Btn, {
                  key: entry.key,
                  size: 'sm',
                  kind: isCurrent ? 'primary' : undefined,
                  disabled: busy,
                  title: T(entry.hintKey),
                  onClick: () => assign(entry.key, isCurrent ? null : { provider: item.provider, model: item.model }),
                }, `${T(entry.labelKey)}${isCurrent ? ' ✓' : ''}`)
              })),
            item.description ? h('div', { className: 'rw-hint', style: { marginTop: 3 } }, item.description) : null,
            probeResult !== null && probeResult.key === `${item.provider}/${item.model}`
              ? h('div', {
                className: 'rw-hint',
                style: {
                  marginTop: 3,
                  color: probeResult.ok ? undefined : 'var(--dsw-alias-state-error-primary)',
                },
              }, `${probeResult.ok ? '✓ ' : '✗ '}${String(probeResult.text).slice(0, 200)}`)
              : null)))
        )),
        // The independence verdict belongs at the bottom: it depends on the pair, not
        // on either row.
        independence === null
          ? null
          : h('div', {
            className: 'rw-banner',
            'data-tone': independence.independent === true ? 'ok' : (independence.reason === 'same-route' ? 'error' : 'warn'),
          },
          h('div', null, independence.independent === true
            ? T('role.independent')
            : (independence.reason === 'same-route'
              ? T('role.sameRoute')
              : T('role.sameFamily', { family: independence.executorFamily ?? '—' }))),
          h('div', { className: 'rw-hint', style: { marginTop: 3 } },
            `${independence.executor?.provider ?? '—'}/${independence.executor?.model ?? '—'} → ${independence.reviewer?.provider ?? '—'}/${independence.reviewer?.model ?? '—'}`)),
        h('div', { className: 'rw-col', style: { gap: 6 } },
          MODEL_ROLE_LABELS.map(entry => {
            const route = roles[entry.key]
            return h('div', { key: entry.key, className: 'rw-row', style: { gap: 6, flexWrap: 'wrap' } },
              h('span', { className: 'rw-label', style: { minWidth: 110 } }, T(entry.labelKey)),
              h('span', { className: 'rw-hint' },
                route === undefined
                  ? (entry.key === 'default' ? T('role.fromProfile') : T('role.useDefault'))
                  : `${route.provider}/${route.model}`),
              route === undefined || entry.key === 'default'
                ? null
                : h(Btn, { size: 'sm', kind: 'ghost', disabled: busy, onClick: () => assign(entry.key, null) }, T('role.clear')),
              entry.key === 'reviewer' ? hint('reviewer') : null)
          })))
    }

    function SettingsView({ data, onSaved, toast, dirtyRef, initialToggleRows }) {
      const settings = data.settings
      const draft = SETTINGS_DRAFT ?? {
        uiLanguage: settings.uiLanguage,
        outputLanguage: settings.outputLanguage,
        groups: settings.enabledGroups ?? ['core'],
        stageMaxAttempts: String(settings.stageMaxAttempts ?? 3),
        loopMaxRounds: String(settings.loopMaxRounds ?? 2),
        loopFullTextAttempts: String(settings.loopFullTextAttempts ?? 10),
      }
      const [uiLanguage, setUiLanguage] = useState(draft.uiLanguage)
      const [outputLanguage, setOutputLanguage] = useState(draft.outputLanguage)
      const [busy, setBusy] = useState(false)
      const [caps, setCaps] = useState(data.capabilities)
      // `initialToggleRows` exists so the offline render harness can paint the
      // capability cards, whose rows are otherwise fetched after mount.
      const [toggleRows, setToggleRows] = useState(Array.isArray(initialToggleRows) ? initialToggleRows : [])
      // Restored from the shared draft too: a ticked-but-unsaved group used to be
      // thrown away just by leaving the page and coming back.
      const [groups, setGroups] = useState(draft.groups ?? settings.enabledGroups ?? ['core'])
      // Profile default for the per-stage retry budget; a task can override it at creation.
      const [maxAttempts, setMaxAttempts] = useState(String(draft.stageMaxAttempts ?? settings.stageMaxAttempts ?? 3))
      // Profile-wide cap for W9/W10 comparison+rerun cycles. Costly by construction, so
      // it has its own card, its own save button and a warning next to the field.
      const [loopRounds, setLoopRounds] = useState(String(draft.loopMaxRounds ?? settings.loopMaxRounds ?? 2))
      // How many candidate works one comparison may try for a readable original before it
      // has to stop; failures do not escalate at once, so this bounds the retries.
      const [fullTextAttempts, setFullTextAttempts] = useState(String(draft.loopFullTextAttempts ?? settings.loopFullTextAttempts ?? 10))
      // Which toggle row has its credential field open, and what is typed in it.
      const [credentialFor, setCredentialFor] = useState(null)
      const [credentialValue, setCredentialValue] = useState('')
      // Capability installs: what the page started, how far it got, and which report is open.
      const [installs, setInstalls] = useState(data.capabilityInstall?.states ?? {})
      const [startingInstall, setStartingInstall] = useState(null)
      const [openReports, setOpenReports] = useState(() => new Set())
      const installCatalog = Array.isArray(data.capabilityInstall?.catalog) ? data.capabilityInstall.catalog : []
      const installableByKey = new Map(installCatalog.map(entry => [String(entry.key), entry]))
      const anyInstalling = Object.values(installs ?? {}).some(state => state?.status === 'running')

      // Three independent drafts with three independent save buttons: a user who only
      // ticks groups must not have to discover a save button in another card, and
      // switching language must not silently discard a group choice — nor a typed
      // retry budget, which used to be dropped without a word.
      const savedAttempts = Number(settings.stageMaxAttempts ?? 3)
      const typedAttempts = Number(maxAttempts)
      // One to ten whole numbers, the range the Host accepts. Checked here as well so
      // the button refuses instead of sending a value the Host will reject anyway.
      const attemptsValid = Number.isInteger(typedAttempts) && typedAttempts >= 1 && typedAttempts <= 10
      const savedLoopRounds = Number(settings.loopMaxRounds ?? 2)
      const typedLoopRounds = Number(loopRounds)
      const loopValid = Number.isInteger(typedLoopRounds) && typedLoopRounds >= 1 && typedLoopRounds <= 10
      const savedFullTextAttempts = Number(settings.loopFullTextAttempts ?? 10)
      const typedFullTextAttempts = Number(fullTextAttempts)
      const fullTextValid = Number.isInteger(typedFullTextAttempts) && typedFullTextAttempts >= 1 && typedFullTextAttempts <= 100
      const languageDirty = uiLanguage !== settings.uiLanguage || outputLanguage !== settings.outputLanguage
      const groupsDirty = groups.slice().sort().join(',') !== (settings.enabledGroups ?? []).slice().sort().join(',')
      const attemptsDirty = String(maxAttempts).trim() !== String(savedAttempts)
      const loopDirty = String(loopRounds).trim() !== String(savedLoopRounds)
      const fullTextDirty = String(fullTextAttempts).trim() !== String(savedFullTextAttempts)
      const dirty = languageDirty || groupsDirty || attemptsDirty || loopDirty || fullTextDirty

      // Keep the shared draft in step so switching tabs and coming back does not
      // lose an unsaved choice, and let the shell warn before that happens.
      useEffect(() => {
        SETTINGS_DRAFT = dirty ? { uiLanguage, outputLanguage, groups, stageMaxAttempts: maxAttempts, loopMaxRounds: loopRounds, loopFullTextAttempts: fullTextAttempts } : null
        if (dirtyRef !== undefined) dirtyRef.current = dirty
      }, [uiLanguage, outputLanguage, groups, maxAttempts, loopRounds, fullTextAttempts, dirty, dirtyRef])

      /**
       * After one card saves, keep exactly what is still unsaved in the other cards.
       *
       * Dropping the draft would lose a number the user typed; keeping it wholesale
       * would make the shell warn about a change that was already written.
       */
      const keepDraft = pending => {
        const any = pending.language === true || pending.groups === true || pending.attempts === true || pending.loops === true || pending.fulltext === true
        SETTINGS_DRAFT = any ? { uiLanguage, outputLanguage, groups, stageMaxAttempts: maxAttempts, loopMaxRounds: loopRounds, loopFullTextAttempts: fullTextAttempts } : null
        if (dirtyRef !== undefined) dirtyRef.current = any
      }

      const saveLanguage = useCallback(async () => {
        setBusy(true)
        try {
          // Language only. The retry budget is its own card with its own button, and
          // writing it from here persisted a number the user never pressed save on.
          const result = await apiPost('settings.update', { uiLanguage, outputLanguage })
          keepDraft({ groups: groupsDirty, attempts: attemptsDirty, loops: loopDirty, fulltext: fullTextDirty })
          toast(T('toast.settingsSaved'))
          const applied = await onSaved(result.settings.uiLanguage)
          if (applied === false) toast(T('toast.localeFailed'), 'error')
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        } finally {
          setBusy(false)
        }
      }, [uiLanguage, outputLanguage, groups, groupsDirty, attemptsDirty, loopDirty, fullTextDirty, maxAttempts, loopRounds, fullTextAttempts, toast, onSaved, dirtyRef])

      // `groups` is a dependency here on purpose: leaving it out kept a stale
      // array in the closure, so ticking a group and saving wrote the old list.
      const saveGroups = useCallback(async () => {
        setBusy(true)
        try {
          await apiPost('settings.update', { enabledGroups: groups })
          keepDraft({ language: languageDirty, attempts: attemptsDirty, loops: loopDirty, fulltext: fullTextDirty })
          toast(T('settings.groupsSaved'))
          await onSaved(settings.uiLanguage)
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        } finally {
          setBusy(false)
        }
      }, [groups, uiLanguage, outputLanguage, languageDirty, attemptsDirty, loopDirty, fullTextDirty, maxAttempts, loopRounds, fullTextAttempts, toast, onSaved, dirtyRef, settings.uiLanguage])

      /**
       * Save the profile-wide retry budget.
       *
       * This button used to be wired to `saveGroups`, so pressing "保存上限" wrote the
       * group list and toasted "分组已保存" while the number itself was never sent —
       * and because the draft did not include it either, leaving the page dropped it
       * and coming back showed the old value again.
       */
      const saveAttempts = useCallback(async () => {
        if (!attemptsValid) {
          toast(T('settings.stageMaxAttemptsInvalid'), 'error')
          return
        }
        setBusy(true)
        try {
          await apiPost('settings.update', { stageMaxAttempts: typedAttempts })
          // Show the stored value rather than what was typed: "05" or "5.0" is the same
          // budget, and the field must stop looking unsaved after it is written.
          setMaxAttempts(String(typedAttempts))
          keepDraft({ language: languageDirty, groups: groupsDirty, loops: loopDirty, fulltext: fullTextDirty })
          toast(T('toast.stageMaxAttemptsSaved', { count: typedAttempts }))
          await onSaved(settings.uiLanguage)
          // `onSaved` refreshes the page data and drops the shared draft; put back what
          // is still unsaved in the other two cards so saving this one does not throw
          // their edits away.
          keepDraft({ language: languageDirty, groups: groupsDirty, loops: loopDirty, fulltext: fullTextDirty })
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        } finally {
          setBusy(false)
        }
      }, [attemptsValid, typedAttempts, languageDirty, groupsDirty, loopDirty, fullTextDirty, uiLanguage, outputLanguage, groups, maxAttempts, loopRounds, fullTextAttempts, toast, onSaved, dirtyRef, settings.uiLanguage])

      const saveLoop = useCallback(async () => {
        if (!loopValid) {
          toast(T('settings.loopMaxRoundsInvalid'), 'error')
          return
        }
        setBusy(true)
        try {
          await apiPost('settings.update', { loopMaxRounds: typedLoopRounds })
          setLoopRounds(String(typedLoopRounds))
          keepDraft({ language: languageDirty, groups: groupsDirty, attempts: attemptsDirty, fulltext: fullTextDirty })
          toast(T('toast.loopMaxRoundsSaved', { count: typedLoopRounds }))
          await onSaved(settings.uiLanguage)
          // onSaved refreshes the page data and drops the shared draft; put back what is
          // still unsaved in the other cards so saving this one does not throw them away.
          keepDraft({ language: languageDirty, groups: groupsDirty, attempts: attemptsDirty, fulltext: fullTextDirty })
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        } finally {
          setBusy(false)
        }
      }, [loopValid, typedLoopRounds, languageDirty, groupsDirty, attemptsDirty, fullTextDirty, uiLanguage, outputLanguage, groups, maxAttempts, loopRounds, fullTextAttempts, toast, onSaved, dirtyRef, settings.uiLanguage])

      const saveFullTextAttempts = useCallback(async () => {
        if (!fullTextValid) {
          toast(T('settings.loopFullTextAttemptsInvalid'), 'error')
          return
        }
        setBusy(true)
        try {
          await apiPost('settings.update', { loopFullTextAttempts: typedFullTextAttempts })
          setFullTextAttempts(String(typedFullTextAttempts))
          keepDraft({ language: languageDirty, groups: groupsDirty, attempts: attemptsDirty, loops: loopDirty })
          toast(T('toast.loopFullTextAttemptsSaved', { count: typedFullTextAttempts }))
          await onSaved(settings.uiLanguage)
          keepDraft({ language: languageDirty, groups: groupsDirty, attempts: attemptsDirty, loops: loopDirty })
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        } finally {
          setBusy(false)
        }
      }, [fullTextValid, typedFullTextAttempts, languageDirty, groupsDirty, attemptsDirty, loopDirty, uiLanguage, outputLanguage, groups, maxAttempts, loopRounds, fullTextAttempts, toast, onSaved, dirtyRef, settings.uiLanguage])

      const refreshCaps = useCallback(async () => {
        setBusy(true)
        try {
          const result = await apiPost('capabilities.refresh', {})
          setCaps(result.capabilities)
          const rows = await apiPost('toggles.get', {})
          setToggleRows(rows.rows ?? [])
          toast(T('toast.capabilitiesRefreshed'))
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        } finally {
          setBusy(false)
        }
      }, [toast])

      /**
       * Ask the installation agent to fix one missing capability.
       *
       * The Host answers immediately with a `running` state; this page then polls the state
       * endpoint. Nothing here claims success — when the agent's turn ends, the Host re-runs
       * the probe and the capability's own `ok` decides what the row says.
       */
      const startInstall = useCallback(async key => {
        setStartingInstall(key)
        try {
          const result = await apiPost('capability.install', { key })
          setInstalls(result.states ?? {})
          toast(T('toast.installStarted'))
        } catch (error) {
          toast(String(error.message ?? error), 'error')
          setStartingInstall(null)
        }
      }, [toast])

      const toggleReport = useCallback(key => {
        setOpenReports(previous => {
          const next = new Set(previous)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
      }, [])

      // While an install runs, follow it. The poll stops as soon as nothing is running, and a
      // dropped poll is not an error: the agent keeps working on the Host side regardless.
      useEffect(() => {
        if (anyInstalling !== true) return undefined
        const timer = setInterval(async () => {
          try {
            const result = await apiPost('capability.installState', {})
            setInstalls(result.states ?? {})
            if (result.capabilities !== undefined) setCaps(result.capabilities)
            const stillRunning = Object.values(result.states ?? {}).some(state => state?.status === 'running')
            if (stillRunning !== true) {
              setStartingInstall(null)
              const states = Object.values(result.states ?? {})
              const ok = states.some(state => state?.status === 'ok')
              toast(ok ? T('toast.installOk') : T('toast.installFailed'), ok ? undefined : 'error')
            }
          } catch { /* the next poll will tell the same story */ }
        }, 2000)
        return () => clearInterval(timer)
      }, [anyInstalling, toast])

      // Toggles live on their own endpoint: flipping one must not touch the
      // language/group draft the user may be editing on this page.
      const saveToggle = useCallback(async (key, value) => {
        setBusy(true)
        try {
          const result = await apiPost('toggles.update', { changes: { [key]: value } })
          setToggleRows(result.rows ?? [])
          toast(T('toast.togglesSaved'))
          await onSaved(settings.uiLanguage)
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        } finally {
          setBusy(false)
        }
      }, [toast, onSaved, settings.uiLanguage])

      /** Store a credential through the host, then re-read the row states. */
      const saveCredential = useCallback(async key => {
        setBusy(true)
        try {
          const result = await apiPost('credential.set', { key, value: credentialValue })
          setToggleRows(result.rows ?? [])
          setCredentialValue('')
          setCredentialFor(null)
          toast(T('toast.credentialSaved'))
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        } finally {
          setBusy(false)
        }
      }, [credentialValue, toast])

      const clearCredential = useCallback(async key => {
        setBusy(true)
        try {
          const result = await apiPost('credential.clear', { key })
          setToggleRows(result.rows ?? [])
          setCredentialValue('')
          setCredentialFor(null)
          toast(T('toast.credentialCleared'))
        } catch (error) {
          toast(String(error.message ?? error), 'error')
        } finally {
          setBusy(false)
        }
      }, [toast])

      useEffect(() => {
        let cancelled = false
        ;(async () => {
          try {
            const result = await apiPost('toggles.get', {})
            if (!cancelled) setToggleRows(result.rows ?? [])
          } catch {
            // The rows stay empty; the rest of the page still works.
          }
        })()
        return () => { cancelled = true }
      }, [])

      return h('div', { className: 'rw-col', style: { gap: 12, maxWidth: 900 } },
        h('div', { className: 'rw-card' },
          h('div', { className: 'rw-section', style: { marginTop: 0 } }, T('settings.languageTitle')),
          h('div', { className: 'rw-banner', 'data-tone': 'info', style: { marginBottom: 10 } }, T('settings.languageIndependent')),
          h(Field, { label: T('settings.uiLanguage'), hint: T('settings.uiLanguageHint'), id: 'rw-settings-ui-lang' },
            h(LanguagePicker, {
              value: uiLanguage,
              onChange: setUiLanguage,
              options: data.languages,
              labelledBy: 'rw-settings-ui-lang',
            })),
          h(Field, { label: T('settings.outputLanguage'), hint: T('settings.outputLanguageHint'), id: 'rw-settings-out-lang' },
            h(LanguagePicker, {
              value: outputLanguage,
              onChange: setOutputLanguage,
              options: data.outputLanguages,
              labelledBy: 'rw-settings-out-lang',
            })),
          h('div', { className: 'rw-hint', style: { marginBottom: 8 } },
            T('settings.currentSummary', {
              ui: settings.uiLanguageLabel,
              out: settings.outputLanguageLabel,
            })),
          languageDirty
            ? h('div', { className: 'rw-banner', 'data-tone': 'warn', style: { marginBottom: 8 } }, T('settings.dirtyLanguage'))
            : null,
          h('div', { className: 'rw-row', style: { justifyContent: 'flex-end' } },
            h(Btn, {
              onClick: () => { setUiLanguage(settings.uiLanguage); setOutputLanguage(settings.outputLanguage) },
              disabled: !languageDirty || busy,
            }, T('settings.reset')),
            h(Btn, { kind: 'primary', onClick: saveLanguage, disabled: !languageDirty || busy }, busy
              ? T('common.saving')
              : (uiLanguage !== settings.uiLanguage
                ? T('settings.saveAndSwitch', { lang: (data.languages.find(item => item.code === uiLanguage) ?? {}).label ?? uiLanguage })
                : T('settings.languageSave')))),
          // The language-scope note belongs with the language card, not under data security.
          h('div', { className: 'rw-hint', style: { marginTop: 8, lineHeight: '1.65' } }, T('settings.localeScopeHint'))),
        h('div', { className: 'rw-card' },
          h('div', { className: 'rw-section', style: { marginTop: 0 } }, T('settings.stageMaxAttempts')),
          h('div', { className: 'rw-hint', style: { marginBottom: 8 } }, T('settings.stageMaxAttemptsHint')),
          h('div', { className: 'rw-row', style: { gap: 8, alignItems: 'center' } },
            h('input', {
              className: 'rw-input',
              type: 'number',
              min: 1,
              max: 10,
              style: { maxWidth: 120 },
              value: maxAttempts,
              onChange: event => setMaxAttempts(event.target.value),
            }),
            h('span', { className: 'rw-hint' }, T('settings.stageMaxAttemptsUnit'))),
          attemptsValid
            ? null
            : h('div', { className: 'rw-banner', 'data-tone': 'error', style: { marginTop: 8 } },
              T('settings.stageMaxAttemptsInvalid')),
          attemptsValid && attemptsDirty
            ? h('div', { className: 'rw-banner', 'data-tone': 'warn', style: { marginTop: 8 } },
              T('settings.dirtyAttempts'))
            : null,
          h('div', { className: 'rw-row', style: { justifyContent: 'flex-end', marginTop: 8 } },
            h(Btn, {
              size: 'sm',
              kind: 'primary',
              disabled: busy || !attemptsValid || !attemptsDirty,
              onClick: saveAttempts,
            }, busy ? T('common.saving') : T('settings.stageMaxAttemptsSave')))),
        h('div', { className: 'rw-card' },
          h('div', { className: 'rw-section', style: { marginTop: 0 } }, T('settings.loopMaxRounds')),
          h('div', { className: 'rw-banner', 'data-tone': 'warn', style: { marginBottom: 8 } }, T('settings.loopMaxRoundsWarn')),
          h('div', { className: 'rw-hint', style: { marginBottom: 8 } }, T('settings.loopMaxRoundsHint')),
          h('div', { className: 'rw-row', style: { gap: 8, alignItems: 'center' } },
            h('input', {
              className: 'rw-input',
              type: 'number',
              min: 1,
              max: 10,
              style: { maxWidth: 120 },
              value: loopRounds,
              onChange: event => setLoopRounds(event.target.value),
            }),
            h('span', { className: 'rw-hint' }, T('settings.loopMaxRoundsUnit'))),
          loopValid
            ? null
            : h('div', { className: 'rw-banner', 'data-tone': 'error', style: { marginTop: 8 } },
              T('settings.loopMaxRoundsInvalid')),
          loopValid && loopDirty
            ? h('div', { className: 'rw-banner', 'data-tone': 'warn', style: { marginTop: 8 } },
              T('settings.dirtyLoopRounds'))
            : null,
          h('div', { className: 'rw-row', style: { justifyContent: 'flex-end', marginTop: 8 } },
            h(Btn, {
              size: 'sm',
              kind: 'primary',
              disabled: busy || !loopValid || !loopDirty,
              onClick: saveLoop,
            }, busy ? T('common.saving') : T('settings.loopMaxRoundsSave')))),
        h('div', { className: 'rw-card' },
          h('div', { className: 'rw-section', style: { marginTop: 0 } }, T('settings.loopFullTextAttempts')),
          h('div', { className: 'rw-hint', style: { marginBottom: 8 } }, T('settings.loopFullTextAttemptsHint')),
          h('div', { className: 'rw-row', style: { gap: 8, alignItems: 'center' } },
            h('input', {
              className: 'rw-input',
              type: 'number',
              min: 1,
              max: 100,
              style: { maxWidth: 120 },
              value: fullTextAttempts,
              onChange: event => setFullTextAttempts(event.target.value),
            }),
            h('span', { className: 'rw-hint' }, T('settings.loopFullTextAttemptsUnit'))),
          fullTextValid
            ? null
            : h('div', { className: 'rw-banner', 'data-tone': 'error', style: { marginTop: 8 } },
              T('settings.loopFullTextAttemptsInvalid')),
          fullTextValid && fullTextDirty
            ? h('div', { className: 'rw-banner', 'data-tone': 'warn', style: { marginTop: 8 } },
              T('settings.dirtyFullTextAttempts'))
            : null,
          h('div', { className: 'rw-row', style: { justifyContent: 'flex-end', marginTop: 8 } },
            h(Btn, {
              size: 'sm',
              kind: 'primary',
              disabled: busy || !fullTextValid || !fullTextDirty,
              onClick: saveFullTextAttempts,
            }, busy ? T('common.saving') : T('settings.loopFullTextAttemptsSave')))),
        h('div', { className: 'rw-card' },
          h('div', { className: 'rw-section', style: { marginTop: 0 } }, T('settings.groupsTitle')),
          h('div', { className: 'rw-hint', style: { marginBottom: 8 } }, T('settings.groupsHint')),
          h('div', { className: 'rw-row', style: { gap: 6, marginBottom: 8, flexWrap: 'wrap' } },
            h(Btn, {
              size: 'sm',
              onClick: () => setGroups((data.groups ?? []).map(group => group.key)),
            }, T('settings.groupsEnableAll')),
            h(Btn, { size: 'sm', onClick: () => setGroups(['core']) }, T('settings.groupsEnableCore'))),
          h('div', { className: 'rw-col', style: { gap: 4 } },
            (data.groups ?? []).map(group => h('label', {
              key: group.key,
              className: 'rw-check',
              style: { cursor: 'pointer' },
            },
            h('input', {
              type: 'checkbox',
              checked: groups.includes(group.key),
              onChange: event => {
                setGroups(prev => (event.target.checked
                  ? [...prev, group.key]
                  : prev.filter(key => key !== group.key)))
              },
            }),
            h('div', { style: { flex: 1 } },
              h('div', { className: 'rw-row', style: { gap: 6 } },
                h('span', { className: 'rw-name', style: { fontWeight: 500 } }, group.label),
                h('span', { className: 'rw-hint' }, T('settings.groupsCount', { count: group.count })),
                group.enabled ? null : h(Tag, { tone: 'warn' }, T('settings.groupsOff'))))))),
          groups.length === 0 ? h('div', { className: 'rw-banner', 'data-tone': 'error', style: { marginTop: 8 } }, T('settings.groupsEmpty')) : null,
          groupsDirty
            ? h('div', { className: 'rw-banner', 'data-tone': 'warn', style: { marginTop: 8 } }, T('settings.dirtyGroups'))
            : null,
          h('div', { className: 'rw-row', style: { justifyContent: 'flex-end', marginTop: 8 } },
            h(Btn, {
              onClick: () => setGroups(settings.enabledGroups ?? ['core']),
              disabled: !groupsDirty || busy,
            }, T('settings.reset')),
            h(Btn, { kind: 'primary', onClick: saveGroups, disabled: !groupsDirty || busy || groups.length === 0 },
              busy ? T('common.saving') : T('settings.groupsSave')))),
        h(ModelRolesCard, { settings, toast, onSaved }),
        h('div', { className: 'rw-card' },
          h('div', { className: 'rw-section', style: { marginTop: 0 } }, T('settings.statusTitle')),
          h('div', { className: 'rw-kv' },
            h('span', { className: 'rw-label' }, T('settings.version')),
            h('span', { className: 'rw-mono' }, data.version),
            h('span', { className: 'rw-label' }, T('settings.dataPath')),
            h('span', { className: 'rw-mono', style: { wordBreak: 'break-all' } }, data.dataDir),
            h('span', { className: 'rw-label' }, T('settings.interfaceLanguage')),
            h('span', null, settings.uiLanguageLabel),
            h('span', { className: 'rw-label' }, T('settings.deliverableLanguage')),
            h('span', null, settings.outputLanguageLabel),
            h('span', { className: 'rw-label' }, T('settings.modelRoute')),
            h('span', null, settings.resolvedRoute === null
              ? h('span', null, T('settings.noRoute'), ' ',
                h('span', { className: 'rw-hint' }, T('settings.noRouteWhere')))
              : h('span', { className: 'rw-mono' }, `${settings.resolvedRoute.provider} / ${settings.resolvedRoute.model}`)),
            h('span', { className: 'rw-label' }, T('settings.counts')),
            h('span', null, T('settings.countsValue', {
              tasks: data.stats.tasks,
              forks: data.stats.forks,
              skills: data.stats.skills,
              customSkills: data.stats.customSkills,
              workflows: data.stats.workflows,
              customWorkflows: data.stats.customWorkflows,
            })))),
        h('div', { className: 'rw-card' },
          h('div', { className: 'rw-section', style: { marginTop: 0 } }, T('settings.togglesTitle')),
          h('div', { className: 'rw-hint', style: { marginBottom: 6 } }, T('settings.togglesHint')),
          h('div', { className: 'rw-banner', 'data-tone': 'info', style: { marginBottom: 8 } }, T('settings.togglesHowTo')),
          h('div', { className: 'rw-col', style: { gap: 8 } },
            toggleRows.map(row => {
              const stateLabel = row.state === 'ready'
                ? (row.enabled ? T('settings.toggleOn') : T('settings.toggleOff'))
                : (row.state === 'missing'
                  ? T('settings.toggleMissing')
                  : (row.state === 'needs-credential' ? T('settings.toggleNeedsCredential') : T('settings.toggleAbsent')))
              const credentialOpen = credentialFor === row.key
              const info = row.credentialInfo ?? null
              return h('div', { key: row.key, className: 'rw-card', style: { padding: '8px 10px' } },
                h('label', { className: 'rw-row', style: { gap: 8, cursor: row.canEnable || row.enabled ? 'pointer' : 'default', flexWrap: 'wrap' } },
                  h('input', {
                    type: 'checkbox',
                    checked: row.enabled === true,
                    disabled: busy || (row.canEnable !== true && row.enabled !== true),
                    onChange: event => saveToggle(row.key, event.target.checked),
                  }),
                  h('span', { className: 'rw-name', style: { fontWeight: 500 } }, row.label),
                  h(Tag, {
                    tone: row.state === 'ready' ? (row.enabled ? 'ok' : undefined) : 'warn',
                  }, stateLabel),
                  h('span', { className: 'rw-mono rw-hint' }, row.key)),
                h('div', { className: 'rw-col', style: { gap: 3, marginTop: 4 } },
                  h('div', { className: 'rw-hint', style: { lineHeight: '1.6' } }, row.hint),
                  h('div', { className: 'rw-hint' }, row.nextStep),
                  row.probeDetail === null
                    ? null
                    : h('div', { className: 'rw-mono rw-hint' }, T('settings.toggleProbe', { detail: row.probeDetail })),
                  row.affects.length === 0
                    ? null
                    : h('div', { className: 'rw-hint' }, T('settings.toggleAffects', { list: row.affects.join(', ') }))),
                row.credentialRef === null
                  ? null
                  : h('div', { className: 'rw-col', style: { gap: 4, marginTop: 6 } },
                    h('div', { className: 'rw-row', style: { gap: 6, flexWrap: 'wrap' } },
                      h('span', { className: 'rw-hint' }, T('settings.credentialTitle', { ref: row.credentialRef })),
                      h(Tag, { tone: row.credentialReady ? 'ok' : 'warn' },
                        row.credentialReady
                          ? (info !== null && info.masked !== null && info.masked !== undefined
                            ? T('settings.credentialConfigured', {
                              masked: info.masked,
                              source: info.source ?? '-',
                            })
                            : T('settings.credentialConfiguredPlain'))
                          : T('settings.credentialNone')),
                      h('div', { className: 'rw-spacer' }),
                      h(Btn, {
                        size: 'sm',
                        kind: credentialOpen ? 'primary' : 'default',
                        disabled: busy,
                        onClick: () => {
                          setCredentialFor(credentialOpen ? null : row.key)
                          setCredentialValue('')
                        },
                      }, credentialOpen ? T('common.cancel') : T('settings.credentialSave')),
                      row.credentialReady
                        ? h(Btn, { size: 'sm', kind: 'ghost', disabled: busy, onClick: () => clearCredential(row.key) },
                          T('settings.credentialClear'))
                        : null),
                    credentialOpen
                      ? h('div', { className: 'rw-row', style: { gap: 6, marginTop: 4, flexWrap: 'wrap' } },
                        h('input', {
                          className: 'rw-input rw-mono',
                          type: 'password',
                          autoComplete: 'off',
                          value: credentialValue,
                          placeholder: T('settings.credentialPlaceholder', { ref: row.credentialRef }),
                          onChange: event => setCredentialValue(event.target.value),
                        }),
                        h(Btn, {
                          kind: 'primary',
                          size: 'sm',
                          disabled: busy || credentialValue.trim() === '',
                          onClick: () => saveCredential(row.key),
                        }, T('common.save')))
                      : null))
            }))),
        h('div', { className: 'rw-card' },
          h('div', { className: 'rw-row', style: { marginBottom: 8 } },
            h('div', { className: 'rw-section', style: { margin: 0 } }, T('settings.capabilitiesTitle')),
            h('div', { className: 'rw-spacer' }),
            h(Btn, { size: 'sm', disabled: busy, onClick: refreshCaps }, T('settings.refreshCapabilities'))),
          h('div', { className: 'rw-col', style: { gap: 2 } },
            Object.entries(caps ?? {}).map(([key, value]) => {
              const catalogEntry = installableByKey.get(key)
              const install = installs?.[key] ?? null
              const running = install?.status === 'running'
              const reportOpen = openReports.has(key)
              return h('div', { key, className: 'rw-check' },
                h(Dot, { status: value.ok ? 'pass' : 'warn' }),
                h('div', { style: { flex: 1, minWidth: 0 } },
                  h('div', { className: 'rw-row', style: { gap: 6, flexWrap: 'wrap' } },
                    h('span', { className: 'rw-name', style: { fontWeight: 500 } }, T(`requires.${key}`)),
                    h(Tag, { tone: value.ok ? 'ok' : 'warn' }, value.ok ? T('settings.ready') : T('settings.missing')),
                    // The install state is its own badge: "installed but the probe still says
                    // missing" is a real outcome and must not look like success.
                    running
                      ? h(Tag, { tone: 'brand' }, T('settings.installRunning'))
                      : (install?.status === 'ok'
                        ? h(Tag, { tone: 'ok' }, T('settings.installOk'))
                        : (install?.status === 'unverified'
                          ? h(Tag, { tone: 'warn' }, T('settings.installUnverified'))
                          : (install?.status === 'failed' ? h(Tag, { tone: 'error' }, T('settings.installFailed')) : null)))),
                  h('div', { className: 'rw-hint', style: { wordBreak: 'break-all' } }, String(value.detail ?? '')),
                  // The install controls live INSIDE the text column. As a third `rw-check`
                  // child they competed with the dot and the label inside a no-wrap flex row,
                  // so the long button label was squeezed into a narrow strip and wrapped onto
                  // several lines. Only a missing capability the installer knows how to add
                  // gets the button: offering it for `web` or `llm` would promise something no
                  // agent on this machine can do.
                  value.ok !== true && catalogEntry !== undefined
                    ? h('div', { style: { marginTop: 6, display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-start' } },
                      h('div', { className: 'rw-row', style: { gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
                        h(Btn, {
                          size: 'sm',
                          kind: 'primary',
                          disabled: busy || running || startingInstall !== null || anyInstalling,
                          onClick: () => startInstall(key),
                        }, h('span', { style: { whiteSpace: 'nowrap' } },
                          running ? T('settings.installRunning') : T('settings.installCapability'))),
                        catalogEntry.weight === 'heavy'
                          ? h('span', { className: 'rw-hint', style: { flex: '1 1 200px', minWidth: 0 } }, T('settings.installHeavy'))
                          : null,
                        install === null
                          ? null
                          : h(Btn, {
                            size: 'sm',
                            kind: 'ghost',
                            onClick: () => toggleReport(key),
                          }, h('span', { style: { whiteSpace: 'nowrap' } },
                            reportOpen ? T('settings.installReportHide') : T('settings.installReport')))),
                      // While it runs, show the agent's last move: a spinner alone cannot tell
                      // a working install from a stalled one.
                      running && install !== null && (install.lines ?? []).length > 0
                        ? h('div', { className: 'rw-hint', style: { wordBreak: 'break-all', maxWidth: '100%' } },
                          String(install.lines[install.lines.length - 1].title ?? ''))
                        : null,
                      install !== null && install.error !== '' && running !== true
                        ? h('div', { className: 'rw-banner', 'data-tone': 'error', style: { alignSelf: 'stretch' } }, String(install.error))
                        : null,
                      reportOpen && install !== null
                        ? h('div', { className: 'rw-feed-detail', style: { marginLeft: 0, maxHeight: 260, alignSelf: 'stretch' } },
                          String(install.report ?? '') === '' ? T('settings.installNoReport') : String(install.report))
                        : null)
                    : null))
            })),
          h('div', { className: 'rw-hint', style: { marginTop: 8 } }, T('settings.capabilitiesHint')),
          installCatalog.length === 0
            ? null
            : h('div', { className: 'rw-hint', style: { marginTop: 6 } }, T('settings.installHint'))),
        // Data security, stated as the two cases that actually exist: a cloud model (the
        // request travels through DSH's own architecture, so the guarantee is DSH's) and a
        // private/local model (no third party in the path at all). Saying "data stays on this
        // machine" was short and false the moment a model was called.
        h('div', { className: 'rw-card' },
          h('div', { className: 'rw-section', style: { marginTop: 0 } }, T('settings.privacyTitle')),
          h('div', { className: 'rw-hint', style: { lineHeight: '1.68' } }, T('settings.privacyBody')),
          h('div', { style: { marginTop: 10 } },
            h('div', { className: 'rw-label' }, T('settings.privacyCloudTitle')),
            h('div', { className: 'rw-hint', style: { lineHeight: '1.68', marginTop: 2 } }, T('settings.privacyCloudBody'))),
          h('div', { style: { marginTop: 9 } },
            h('div', { className: 'rw-label' }, T('settings.privacyLocalTitle')),
            h('div', { className: 'rw-hint', style: { lineHeight: '1.68', marginTop: 2 } }, T('settings.privacyLocalBody'))),
          h('div', { style: { marginTop: 9 } },
            h('div', { className: 'rw-label' }, T('settings.privacyOutboundTitle')),
            h('div', { className: 'rw-hint', style: { lineHeight: '1.68', marginTop: 2 } }, T('settings.privacyOutboundBody')))))
    }

    // ------------------------------------------------------------------- status

    // ------------------------------------------------------------------- status

    /** One row of the reconciliation table. */
    function SkillRow({ row }) {
      return h('tr', null,
        h('td', null,
          h('div', { className: 'rw-row', style: { gap: 6 } },
            h('span', { className: 'rw-name', style: { fontWeight: 500 } }, row.name),
            row.builtin === true ? null : h(Tag, null, T('common.custom'))),
          h('div', { className: 'rw-mono rw-hint' }, row.key)),
        h('td', null, h(Tag, null, row.categoryLabel)),
        h('td', { className: 'rw-mono rw-hint' }, row.rLevel === '' ? '—' : row.rLevel),
        h('td', { className: 'rw-hint' }, row.recommended === true ? '★' : ''),
        h('td', null, h(Tag, { tone: row.groupEnabled === true ? 'ok' : 'warn' },
          row.groupEnabled === true ? T('status.on') : T('status.off'))),
        h('td', null, h(Tag, {
          tone: row.available === true ? 'ok' : 'warn',
          title: row.blockedBy.length === 0 ? undefined : row.blockedBy.join(', '),
        }, row.available === true ? T('status.availableYes') : T('status.availableNo'))))
    }

    /** One project block: which files exist and the last few gate decisions. */
    function ProjectCard({ task, onOpenTask }) {
      const project = task.project
      const files = project.files.map(file => file.name).join('、')
      const head = h('div', { className: 'rw-row', style: { gap: 8, flexWrap: 'wrap' } },
        h('span', { className: 'rw-name' }, task.name),
        h(Tag, { tone: STATUS_TONE[task.status] }, taskStatus(task.status)),
        h('div', { className: 'rw-spacer' }),
        h(Btn, { size: 'sm', kind: 'ghost', onClick: () => onOpenTask(task.id) }, T('table.enter')))
      if (project.present !== true) {
        return h('div', { className: 'rw-card', style: { padding: '8px 10px' } },
          head,
          h('div', { className: 'rw-banner', 'data-tone': 'warn', style: { marginTop: 6 } },
            T('status.projectMissing', { folder: task.folder })))
      }
      const gate = project.gateLog.slice(-5).reverse().map((entry, index) => h('div', {
        key: index,
        className: 'rw-mono rw-hint',
      }, gateLine(entry)))
      return h('div', { className: 'rw-card', style: { padding: '8px 10px' } },
        head,
        h('div', { className: 'rw-col', style: { gap: 4, marginTop: 6 } },
          h('div', { className: 'rw-hint' }, T('status.projectFiles', {
            files,
            verdicts: project.verdicts,
            events: project.events,
          })),
          h('div', { className: 'rw-mono rw-hint', style: { wordBreak: 'break-all' } }, project.dir),
          project.gateLog.length === 0 ? null : h('div', { className: 'rw-col', style: { gap: 2, marginTop: 2 } },
            h('div', { className: 'rw-hint' }, T('status.gateTail')),
            gate)))
    }

    /** The P5 status panel: reconciliation table plus per-project evidence. */
    function StatusView({ data, onRefresh, onOpenTask }) {
      const [panel, setPanel] = useState(null)
      const [error, setError] = useState(null)
      const [level, setLevel] = useState('all')

      const load = useCallback(async () => {
        try {
          const result = await apiGet('/status')
          setPanel(result)
          setError(null)
        } catch (err) {
          setError(String(err.message ?? err))
        }
      }, [])

      useEffect(() => { load() }, [load])

      if (error !== null) {
        return h('div', { className: 'rw-col' },
          h('div', { className: 'rw-banner', 'data-tone': 'error' }, error),
          h(Btn, { onClick: load }, T('common.refresh')))
      }
      if (panel === null) return h(Spinner)

      const rows = level === 'all' ? panel.rows : panel.rows.filter(row => row.rLevel === level)
      const levels = ['all', 'R1', 'R2', 'R3', 'R4'].map(tag => h(Btn, {
        key: tag,
        size: 'sm',
        kind: level === tag ? 'primary' : 'default',
        onClick: () => setLevel(tag),
      }, tag === 'all' ? T('status.all') : tag))

      const reconcile = h('div', { className: 'rw-card' },
        h('div', { className: 'rw-section', style: { marginTop: 0 } }, T('status.reconcileTitle')),
        h('div', { className: 'rw-kv' },
          h('span', { className: 'rw-label' }, T('status.totalSkills')),
          h('span', null, T('status.totalSkillsValue2', {
            total: panel.counts.skills,
            published: panel.counts.publishedSkills,
            blocked: panel.counts.skills - panel.counts.publishedSkills + panel.counts.auxiliary,
            auxiliary: panel.counts.auxiliary,
          })),
          h('span', { className: 'rw-label' }, T('status.byLevel')),
          h('span', { className: 'rw-mono' }, 'R1 ' + panel.byLevel.R1 + ' · R2 ' + panel.byLevel.R2 + ' · R3 ' + panel.byLevel.R3 + ' · R4 ' + panel.byLevel.R4),
          h('span', { className: 'rw-label' }, T('status.workflows')),
          h('span', null, T('status.workflowsValue', { total: panel.counts.workflows, entries: panel.counts.publishedEntries })),
          h('span', { className: 'rw-label' }, T('status.groups')),
          h('span', null, panel.groups.filter(group => group.enabled).map(group => group.label).join('、') || T('common.none')),
          h('span', { className: 'rw-label' }, T('status.toggles')),
          h('span', null, T('status.togglesValue', {
            on: panel.toggles.filter(toggle => toggle.enabled).length,
            total: panel.toggles.length,
            absent: panel.toggles.filter(toggle => toggle.state === 'absent').length,
          }))))

      const table = h('div', { className: 'rw-card' },
        h('div', { className: 'rw-row', style: { marginBottom: 8, flexWrap: 'wrap' } },
          h('div', { className: 'rw-section', style: { margin: 0 } }, T('status.tableTitle')),
          h('div', { className: 'rw-spacer' }),
          levels),
        h('table', { className: 'rw-table' },
          h('thead', null, h('tr', null,
            h('th', { style: { width: '30%' } }, T('table.skill')),
            h('th', { style: { width: 120 } }, T('table.category')),
            h('th', { style: { width: 64 } }, T('status.level')),
            h('th', { style: { width: 70 } }, T('status.recommended')),
            h('th', { style: { width: 92 } }, T('status.group')),
            h('th', { style: { width: 92 } }, T('status.available')))),
          h('tbody', null, rows.map(row => h(SkillRow, { key: row.key, row })))))

      const entries = h('div', { className: 'rw-card' },
        h('div', { className: 'rw-section', style: { marginTop: 0 } }, T('status.entriesTitle')),
        panel.entries.length === 0
          ? h('div', { className: 'rw-hint' }, T('status.entriesNone'))
          : h('div', { className: 'rw-row', style: { gap: 6, flexWrap: 'wrap' } },
            panel.entries.map(entry => h(Tag, { key: entry.name, tone: 'brand' }, entry.name))))

      const auxiliary = panel.auxiliaryRows.length === 0 ? null : h('div', { className: 'rw-card' },
        h('div', { className: 'rw-section', style: { marginTop: 0 } }, T('status.auxiliaryTitle')),
        h('div', { className: 'rw-hint', style: { marginBottom: 6 } }, T('status.auxiliaryHint')),
        h('div', { className: 'rw-col', style: { gap: 4 } },
          panel.auxiliaryRows.map(row => h('div', { key: row.key, className: 'rw-check' },
            h(Dot, { status: row.published ? 'pass' : 'warn' }),
            h('div', null,
              h('div', { className: 'rw-row', style: { gap: 6 } },
                h('span', { className: 'rw-name', style: { fontWeight: 500 } }, row.name),
                h(Tag, null, row.categoryLabel),
                h(Tag, { tone: row.published ? 'ok' : 'warn' },
                  row.published ? T('status.availableYes') : T('status.availableNo'))),
              h('div', { className: 'rw-mono rw-hint' }, row.key))))))

      const projects = h('div', { className: 'rw-card' },
        h('div', { className: 'rw-section', style: { marginTop: 0 } }, T('status.projectsTitle')),
        panel.tasks.length === 0
          ? h('div', { className: 'rw-hint' }, T('status.projectsNone'))
          : h('div', { className: 'rw-col', style: { gap: 8 } },
            panel.tasks.map(task => h(ProjectCard, { key: task.id, task, onOpenTask }))))

      const toolbar = h('div', { className: 'rw-toolbar' },
        h('span', { className: 'rw-hint' }, T('status.snapshotAt', { at: fmtTime(panel.at) })),
        h('div', { className: 'rw-spacer' }),
        h(Btn, { kind: 'ghost', onClick: () => { load(); onRefresh() } }, T('common.refresh')))

      return h('div', { className: 'rw-col', style: { gap: 12 } }, toolbar, reconcile, table, entries, auxiliary, projects)
    }


    function gateLine(entry) {
      const mark = entry.ok === true ? ' ✓' : (entry.ok === false ? ' ✗' : '')
      const stage = entry.stageIndex === undefined ? '' : ` · #${entry.stageIndex}`
      return `${fmtTime(entry.at)} · ${entry.action}${mark}${stage}`
    }

    function ProjectCard({ task, onOpenTask }) {
      const project = task.project
      return h('div', { className: 'rw-card', style: { padding: '8px 10px' } },
        h('div', { className: 'rw-row', style: { gap: 8, flexWrap: 'wrap' } },
          h('span', { className: 'rw-name' }, task.name),
          h(Tag, { tone: STATUS_TONE[task.status] }, taskStatus(task.status)),
          h('div', { className: 'rw-spacer' }),
          h(Btn, { size: 'sm', kind: 'ghost', onClick: () => onOpenTask(task.id) }, T('table.enter'))),
        project.present !== true
          ? h('div', { className: 'rw-banner', 'data-tone': 'warn', style: { marginTop: 6 } },
            T('status.projectMissing', { folder: task.folder }))
          : h('div', { className: 'rw-col', style: { gap: 4, marginTop: 6 } },
            h('div', { className: 'rw-hint' }, T('status.projectFiles', {
              files: project.files.map(file => file.name).join('、'),
              verdicts: project.verdicts,
              events: project.events,
            })),
            h('div', { className: 'rw-mono rw-hint', style: { wordBreak: 'break-all' } }, project.dir),
            project.gateLog.length === 0 ? null : h('div', { className: 'rw-col', style: { gap: 2, marginTop: 2 } },
              h('div', { className: 'rw-hint' }, T('status.gateTail')),
              project.gateLog.slice(-5).reverse().map((entry, index) => h('div', {
                key: index,
                className: 'rw-mono rw-hint',
              }, gateLine(entry))))
          ))
    }

    // -------------------------------------------------------------------- boundary

    /**
     * Catches a render error inside one section.
     *
     * Without this, a single bad field blanks the whole panel and there is no way
     * back — the user has to reload the page. Here the section shows what broke
     * and offers a way out, and the rest of the shell (tabs) keeps working.
     */
    class Boundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
        this.reset = this.reset.bind(this)
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      componentDidCatch(error, info) {
        // Keep the stack available for a bug report without breaking the UI.
        console.error('research workbench: section crashed', error, info)
      }

      reset() {
        this.setState({ error: null })
        if (typeof this.props.onReset === 'function') this.props.onReset()
      }

      render() {
        if (this.state.error === null) return this.props.children
        return h('div', { className: 'rw-col', style: { gap: 10 } },
          h('div', { className: 'rw-banner', 'data-tone': 'error' }, T('app.sectionCrashed')),
          h('div', { className: 'rw-card', style: { padding: '10px 12px' } },
            h('div', { className: 'rw-hint', style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word' } },
              String(this.state.error?.message ?? this.state.error))),
          h('div', { className: 'rw-row' },
            h(Btn, { kind: 'primary', onClick: this.reset }, T('app.sectionRetry')),
            h(Btn, { kind: 'ghost', onClick: () => window.location.reload() }, T('app.reload'))))
      }
    }

    // ------------------------------------------------------------------------ app

    /**
     * The tour, shot by shot.
     *
     * Every step points at a real control (`spot` names its `data-tour` anchor).
     * Steps that live inside the wizard also carry `wizard`, which makes the panel
     * open the wizard on the right step with example values filled in — so the user
     * walks the real form, not a picture of it.
     *
     * `seq` groups steps that share a wizard step: it only changes when the wizard
     * has to jump, so moving between two steps of the same form does not remount it
     * and lose what the user has typed.
     *
     * The tour creates nothing and executes nothing: it ends on the wizard's create
     * button, and the sample task is left as a draft for the user to run later.
     */
    function tutorialSteps(t) {
      return [
        { id: 'tabs', spot: 'tab-tasks', tab: 'tasks', title: t('tour.s1.title'), line: t('tour.s1.line'), hint: t('tour.s1.hint') },
        { id: 'task', spot: 'new-task', tab: 'tasks', title: t('tour.s2.title'), line: t('tour.s2.line'), hint: t('tour.s2.hint') },
        { id: 'name', spot: 'wizard-name', tab: 'tasks', wizard: { step: 0, seq: 1 }, title: t('tour.s3.title'), line: t('tour.s3.line'), hint: t('tour.s3.hint') },
        { id: 'folder', spot: 'wizard-folder', tab: 'tasks', wizard: { step: 0, seq: 1 }, title: t('tour.s4.title'), line: t('tour.s4.line'), hint: t('tour.s4.hint') },
        { id: 'mode', spot: 'wizard-mode', tab: 'tasks', wizard: { step: 1, seq: 2 }, title: t('tour.s5.title'), line: t('tour.s5.line'), hint: t('tour.s5.hint') },
        { id: 'workflow', spot: 'wizard-list', tab: 'tasks', wizard: { step: 1, seq: 2 }, title: t('tour.s6.title'), line: t('tour.s6.line'), hint: t('tour.s6.hint') },
        { id: 'entry', spot: 'wizard-entry', tab: 'tasks', wizard: { step: 1, seq: 2 }, title: t('tour.s7.title'), line: t('tour.s7.line'), hint: t('tour.s7.hint') },
        { id: 'summary', spot: 'wizard-summary', tab: 'tasks', wizard: { step: 2, seq: 3 }, title: t('tour.s8.title'), line: t('tour.s8.line'), hint: t('tour.s8.hint') },
        { id: 'create', spot: 'wizard-create', tab: 'tasks', wizard: { step: 2, seq: 3 }, title: t('tour.s9.title'), line: t('tour.s9.line'), hint: t('tour.s9.hint') },
        { id: 'models', spot: 'tab-settings', tab: 'settings', title: t('tour.s10.title'), line: t('tour.s10.line'), hint: t('tour.s10.hint') },
      ]
    }

    /**
     * Where the callout goes, decided from measurements only.
     *
     * floating — beside the spotlight, below or above, when it fits;
     * docked   — pinned to the bottom edge when neither side has room;
     * centred  — nothing to point at, so the card sits in the middle;
     * sheet    — the panel is too small to point at anything.
     */
    function tourLayout({ rect, cardHeight, panelWidth, panelHeight }) {
      const margin = 10
      const gap = 14
      const safeHeight = panelHeight > 0 ? panelHeight : 600
      const safeWidth = panelWidth > 0 ? panelWidth : 800
      const height = Math.min(cardHeight > 0 ? cardHeight : 340, Math.max(120, safeHeight - margin * 2))
      const width = Math.min(360, Math.max(200, safeWidth - margin * 2))

      if (safeWidth < 360 || safeHeight < 320) return { mode: 'sheet', style: null, width: safeWidth, height: safeHeight }
      if (rect === null) return { mode: 'centred', style: null, width, height }

      const targetOnScreen = rect.top >= 0 && rect.top + rect.height <= safeHeight
      const below = rect.top + rect.height + gap
      const above = rect.top - height - gap
      const fitsBelow = targetOnScreen && below + height <= safeHeight - margin
      const fitsAbove = targetOnScreen && above >= margin
      if (fitsBelow || fitsAbove) {
        const left = Math.max(margin, Math.min(safeWidth - width - margin, rect.left + rect.width / 2 - width / 2))
        return { mode: 'floating', style: { width, left, top: fitsBelow ? below : above }, width, height }
      }
      return { mode: 'docked', style: null, width: safeWidth, height: Math.min(height, safeHeight * 0.62) }
    }

    /**
     * Coach-mark tour over the panel.
     *
     * It points rather than explains: each step dims everything except one real
     * control, and puts a sentence beside it. Keyboard: ← → to move, Esc to leave.
     */
    function TutorialModal({ steps, index, onIndex, activeTab, onGo, onClose }) {
      // Controlled from App: the panel needs to know which step is showing so it can
      // open the wizard on the right step while the tour walks it.
      const [rect, setRect] = useState(null)
      const [cardHeight, setCardHeight] = useState(340)
      const [viewport, setViewport] = useState({ width: 0, height: 0 })
      const step = steps[Math.min(index, steps.length - 1)]
      const isLast = index === steps.length - 1
      const calloutRef = useRef(null)
      const go = useCallback(next => onIndex(Math.max(0, Math.min(steps.length - 1, next))), [onIndex, steps.length])

      // Follow the target while the panel resizes, the tab switches or it scrolls.
      //
      // Everything here is measured in VIEWPORT coordinates, because the overlay is
      // position:fixed. Measuring against .rw-root and positioning an absolute child
      // is what put the spotlight in the wrong place before: .rw-root is not a
      // positioned ancestor, so the browser resolved the offsets against something
      // else entirely.
      useEffect(() => {
        let frame = 0
        let alive = true
        const measure = () => {
          if (!alive) return
          setViewport({ width: window.innerWidth ?? 0, height: window.innerHeight ?? 0 })
          const target = step.spot === null || step.spot === undefined
            ? null
            : document.querySelector(`[data-tour="${step.spot}"]`)
          if (target === null) { setRect(null); return }
          const box = target.getBoundingClientRect()
          if (box.width === 0 || box.height === 0) { setRect(null); return }
          setRect({ left: box.left, top: box.top, width: box.width, height: box.height })
        }
        // The target may appear only after the wizard opens, so poll briefly.
        const tick = count => {
          measure()
          if (count > 0) frame = window.requestAnimationFrame(() => tick(count - 1))
        }
        tick(20)
        const measureCard = () => {
          const node = calloutRef.current
          if (node !== null && node.offsetHeight > 0) setCardHeight(node.offsetHeight)
        }
        let observer = null
        if (typeof window.ResizeObserver === 'function') {
          observer = new window.ResizeObserver(() => { measure(); measureCard() })
          if (document.body !== null && document.body !== undefined) observer.observe(document.body)
        }
        measureCard()
        window.addEventListener('resize', measure)
        window.addEventListener('resize', measureCard)
        window.addEventListener('scroll', measure, true)
        return () => {
          alive = false
          if (frame !== 0) window.cancelAnimationFrame(frame)
          if (observer !== null) observer.disconnect()
          window.removeEventListener('resize', measure)
          window.removeEventListener('resize', measureCard)
          window.removeEventListener('scroll', measure, true)
        }
      }, [step.spot, activeTab, index])

      useEffect(() => {
        const onKey = event => {
          if (event.key === 'Escape') { event.preventDefault(); onClose(); return }
          if (event.key === 'ArrowRight') { event.preventDefault(); go(index + 1); return }
          if (event.key === 'ArrowLeft') { event.preventDefault(); go(index - 1) }
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [index, go, onClose])

      const needsSwitch = step.tab !== undefined && step.tab !== activeTab
      const layout = tourLayout({
        rect,
        cardHeight,
        panelWidth: viewport.width,
        panelHeight: viewport.height,
      })

      const callout = h('div', {
        ref: calloutRef,
        className: `rw-tour-callout${layout.mode === 'centred' ? ' is-centred' : ''}`,
        style: layout.style ?? undefined,
      },
      h('div', { className: 'rw-tour-head' },
        h('span', { className: 'rw-tour-step' }, `${index + 1}/${steps.length}`),
        h('strong', { className: 'rw-tour-title' }, step.title),
        h('button', { type: 'button', className: 'rw-tour-close', onClick: onClose, 'aria-label': T('common.close'), title: T('tour.exit') }, '✕')),
      h('p', { className: 'rw-tour-line' }, step.line),
      step.hint ? h('p', { className: 'rw-tour-hint' }, step.hint) : null,
      h('div', { className: 'rw-tour-dots' },
        steps.map((item, position) => h('button', {
          key: item.id,
          type: 'button',
          className: `rw-tour-dot${position === index ? ' is-active' : ''}${position < index ? ' is-done' : ''}`,
          title: item.title,
          'aria-label': item.title,
          onClick: () => go(position),
        }))),
      h('div', { className: 'rw-tour-actions' },
        needsSwitch
          ? h(Btn, { size: 'sm', onClick: () => onGo(step.tab) }, T('tour.goTab'))
          : null,
        h('div', { className: 'rw-spacer' }),
        h(Btn, { size: 'sm', disabled: index === 0, onClick: () => go(index - 1) }, T('tour.prev')),
        isLast
          ? h(Btn, { size: 'sm', kind: 'primary', onClick: onClose }, T('tour.done'))
          : h(Btn, { size: 'sm', kind: 'primary', onClick: () => go(index + 1) }, T('tour.next'))))

      return h('div', {
        className: `rw-tour is-${layout.mode}`,
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': T('tour.title'),
      },
      // A hole in the dim only makes sense when there is something to point at.
      // Otherwise dim the whole viewport, so the card is not floating over live UI
      // the user might click.
      layout.mode === 'floating' && rect !== null
        ? h('div', {
          className: 'rw-tour-dim',
          style: {
            left: rect.left - 6,
            top: rect.top - 6,
            width: rect.width + 12,
            height: rect.height + 12,
          },
        })
        : h('div', { className: 'rw-tour-dim is-solid' }),
        callout)
    }
    function App(props) {
      const [data, setData] = useState(null)
      const [error, setError] = useState(null)
      const [loading, setLoading] = useState(true)
      const [section, setSection] = useState('tasks')
      const [taskId, setTaskId] = useState(null)
      const [toastState, setToastState] = useState(null)
      const [mode, setMode] = useState('list')
      const [selected, setSelected] = useState(() => new Set())
      // Remounting the body on a language change is what makes T() re-render.
      const [lang, setLang] = useState('zh')
      // Set by SettingsView so the shell can warn before an unsaved language
      // choice is thrown away by a tab switch.
      const settingsDirty = useRef(false)
      // The guided tour: a spotlight over this panel, opened from the header. Holds the
      // step index so the shell can drive the wizard while the tour walks it.
      const [tourIndex, setTourIndex] = useState(null)

      const tourSteps = tutorialSteps(T)
      const tourStep = tourIndex === null ? null : tourSteps[Math.min(tourIndex, tourSteps.length - 1)]
      // Steps that live in the wizard carry the wizard step to show. The sample name is
      // prefilled once; the folder is deliberately left to the user, which is why a
      // tour step points at it instead of inventing a path for them.
      const tourWizard = tourStep?.wizard === undefined || tourStep?.wizard === null
        ? null
        : {
          step: tourStep.wizard.step,
          initial: { step: tourStep.wizard.step, name: T('tour.sampleName') },
        }

      const toast = useCallback((text, tone) => {
        setToastState({ text: String(text), tone: tone ?? 'info' })
      }, [])

      useEffect(() => {
        if (toastState === null) return undefined
        const timer = setTimeout(() => setToastState(null), 4200)
        return () => clearTimeout(timer)
      }, [toastState])

      const refresh = useCallback(async () => {
        try {
          const result = await apiGet('/state')
          setData(result)
          setError(null)
          return result
        } catch (err) {
          setError(String(err.message ?? err))
          return null
        } finally {
          setLoading(false)
        }
      }, [])

      // Load the dictionary for the configured interface language before the
      // first paint, then keep it in step with the setting.
      useEffect(() => {
        let cancelled = false
        ;(async () => {
          try {
            const state = await apiGet('/state')
            if (cancelled) return
            const uiLanguage = state.settings?.uiLanguage ?? 'zh'
            await loadDictionary(uiLanguage)
            if (cancelled) return
            setLang(uiLanguage)
            setData(state)
            setError(null)
          } catch (err) {
            if (!cancelled) setError(String(err.message ?? err))
          } finally {
            if (!cancelled) setLoading(false)
          }
        })()
        return () => { cancelled = true }
      }, [])

      useEffect(() => {
        const handler = event => {
          setTaskId(event.detail)
          setSection('tasks')
        }
        window.addEventListener('rw-open-task', handler)
        return () => window.removeEventListener('rw-open-task', handler)
      }, [])

      const applyLanguage = useCallback(async nextLang => {
        // Order matters: fetch the dictionary and the new state FIRST, then bump
        // the render key. Bumping the key before the state arrived remounts the
        // Settings page with stale settings, which shows the old language as
        // selected and marks the form dirty again.
        const loaded = await loadDictionary(nextLang)
        if (!loaded) {
          toast(T('toast.localeFailed'), 'error')
          return false
        }
        await refresh()
        SETTINGS_DRAFT = null
        setLang(nextLang)
        return true
      }, [refresh, toast])

      if (loading) return h('div', { className: 'rw-root' }, h(Style), h('div', { style: { padding: 24 } }, h(Spinner)))
      if (error !== null || data === null) {
        return h('div', { className: 'rw-root' }, h(Style),
          h('div', { style: { padding: 24 } },
            h('div', { className: 'rw-banner', 'data-tone': 'error' }, error ?? T('app.noData')),
            h(Btn, { onClick: refresh, kind: 'primary' }, T('common.refresh'))))
      }

      const nav = [
        ['tasks', T('nav.tasks')],
        ['skills', T('nav.skills')],
        ['templates', T('nav.templates')],
        ['workflows', T('nav.workflows')],
        ['status', T('nav.status')],
        ['settings', T('nav.settings')],
      ]

      return h('div', { className: 'rw-root' }, h(Style),
        h('div', { className: 'rw-header' },
          h('div', null,
            h('div', { className: 'rw-title' }, T('app.title')),
            h('div', { className: 'rw-subtitle' }, T('app.subtitle'))),
          h('div', { className: 'rw-spacer' }),
          h('div', { className: 'rw-row', style: { gap: 8, flexWrap: 'wrap' } },
            h(Tag, null, T('app.tagTasks', { count: data.stats.tasks })),
            h(Tag, null, T('app.tagSkills', { count: data.stats.skills })),
            h(Tag, null, T('app.tagTemplates', { count: data.stats.templates ?? data.templates?.length ?? 0 })),
            h(Tag, null, T('app.tagWorkflows', { count: data.stats.workflows })),
            data.settings.resolvedRoute === null || data.settings.resolvedRoute === undefined
              ? h(Tag, { tone: 'warn', title: T('app.noRouteHint') }, T('app.noRoute'))
              : h(Tag, { tone: 'ok', title: `${data.settings.resolvedRoute.provider} / ${data.settings.resolvedRoute.model}` }, T('app.routeReady'))),
          // Top-right: the way in for a first-time user. Sits next to the status tags
          // and outside the tabs, so it is reachable from every page.
          h('div', { style: { flex: 'none' } },
            h(Btn, {
              kind: 'primary',
              onClick: () => {
                // Start from the tasks page: that is where a first task begins.
                setSection('tasks')
                setTaskId(null)
                setTourIndex(0)
              },
              title: T('tour.openHint'),
            }, T('tour.open')))),
        h('div', { className: 'rw-tabs' }, nav.map(([key, label]) => h('button', {
          key,
          'data-tour': `tab-${key}`,
          className: 'rw-tab',
          'data-active': section === key && taskId === null ? '1' : '0',
          onClick: async () => {
            if (section === 'settings' && key !== 'settings' && settingsDirty.current) {
              const leave = await askConfirm({ title: T('settings.leaveWithUnsaved'), danger: true })
              if (leave !== true) return
              SETTINGS_DRAFT = null
              settingsDirty.current = false
            }
            setSection(key)
            setTaskId(null)
          },
        }, label))),
        h('div', { className: 'rw-body' },
          h(Boundary, { key: `boundary-${lang}-${section}-${taskId ?? ''}`, onReset: () => { setTaskId(null); refresh() } },
            taskId !== null
              ? h(TaskDetail, { taskId, data, onBack: () => setTaskId(null), onRefresh: refresh, toast, key: `detail-${lang}` })
              : (section === 'tasks'
                ? h(TasksView, {
                  data,
                  onOpen: setTaskId,
                  onRefresh: refresh,
                  toast,
                  mode,
                  setMode,
                  selected,
                  setSelected,
                  tourActive: tourIndex !== null,
                  tourWizard,
                  key: `tasks-${lang}`,
                })
                : (section === 'skills'
                  ? h(SkillsView, { data, toast, onRefresh: refresh, key: `skills-${lang}` })
                  : (section === 'templates'
                    ? h(TemplatesView, { data, toast, onRefresh: refresh, key: `templates-${lang}` })
                    : (section === 'workflows'
                      ? h(WorkflowsView, { data, toast, onRefresh: refresh, key: `workflows-${lang}` })
                      : (section === 'status'
                        ? h(StatusView, { data, onRefresh: refresh, onOpenTask: setTaskId, key: `status-${lang}` })
                        : h(SettingsView, { data, toast, onSaved: applyLanguage, dirtyRef: settingsDirty, key: `settings-${lang}` })))))))),
        // The tour overlays the panel, so it mounts last: it must sit above the
        // header, tabs and body it is pointing at.
        tourIndex === null
          ? null
          : h(TutorialModal, {
            steps: tourSteps,
            index: Math.min(tourIndex, tourSteps.length - 1),
            onIndex: setTourIndex,
            activeTab: taskId !== null ? 'tasks' : section,
            onGo: next => { setTaskId(null); setSection(next) },
            onClose: () => setTourIndex(null),
          }),
        h(DialogHost, null),
        h(Toast, { toast: toastState }))
    }

    function PanelIcon({ size = 20, active = false }) {
      const edge = active ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-secondary)'
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
        h('rect', { x: 4.2, y: 4.2, width: 4.6, height: 4.6, rx: 1, stroke: edge, strokeWidth: 1.4 }),
        h('rect', { x: 4.2, y: 15.2, width: 4.6, height: 4.6, rx: 1, stroke: edge, strokeWidth: 1.4 }),
        h('rect', { x: 15.2, y: 9.7, width: 4.6, height: 4.6, rx: 1, stroke: edge, strokeWidth: 1.4 }),
        h('path', { d: 'M8.8 6.5h3v5.5M8.8 17.5h3v-5.5M11.8 12h3.4', stroke: edge, strokeWidth: 1.2, strokeLinecap: 'round' }))
    }

    return {
      inject: ['slots', 'locale'],
      // Test seam: the dialogs are driven by component-local state, which the
      // offline render harness cannot advance, so they are exposed for direct
      // rendering. The Host ignores unknown keys.
      // The tasks table and the flow canvas are here because neither had any render
      // coverage: a broken flow view shipped without a test noticing, since the smoke
      // test only ever exercised the list.
    __test: { WorkflowDetailDialog, Boundary, SettingsView, FolderField, CreateTaskWizard, EntryInputForm, WorkflowsView, WorkflowEditor, TutorialModal, TasksView, TaskFlow, TaskTable, DuplicateDialog, TaskDetail, GroupSwitcher, ReportView, RunFeed, groupFeed, FeedUnits, feedText, renderFeedMarkdown, pickRunStage, DebugDialog, DebugDocPane, DebugReviewPane, renderMarkedText, MARK_KINDS, tutorialSteps, tourLayout, buildTree, layoutTree, suggestCopyFolder, TemplatesView, TemplateLibraryRow },
      apply(ctx) {
        CLIENT_CTX = ctx
        // The dictionary is fetched from the local API, so the locale service
        // only contributes the panel label; the page itself uses T().
        ctx.effect(() => ctx.locale.register(NS, {
          zh: { 'panel.title': '研究工作台' },
          en: { 'panel.title': 'Research workbench' },
        }), 'research workbench: dictionaries')
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 50,
          label: () => t('panel.title'),
        }, PanelIcon)), 'research workbench: sidebar entry')
        ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          label: () => t('panel.title'),
          locale: NS,
          inject: () => ({ t }),
        }, App)), 'research workbench: main panel')
      },
    }
  },
})
