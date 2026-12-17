/**
 * Environment installer: a missing local capability, fixed by an agent.
 *
 * The capability probe (`probeCapabilities` in validator.js) answers "is this machine able
 * to do X". When the answer is no, the old page could only say so — the user had to leave,
 * work out which interpreter was being probed, and install the right thing themselves.
 * Measured on this machine: matplotlib and python-docx had been installed twice, into a
 * directory Python never imports from, so the probe kept reporting them missing.
 *
 * So each missing capability gets a recipe and an agent: a PTC-preset turn on the profile's
 * default model, with the same tools every other agent here has. The prompt is the
 * interesting part — it carries the exact probe command, the exact verification command, and
 * the traps this machine has actually fallen into. The agent is told to verify, and to say
 * plainly when it could not finish, because "installed" that does not survive
 * `python -c "import matplotlib"` is exactly the failure this feature exists to end.
 *
 * Nothing here installs anything by itself: `spawnSync('winget' …)` from inside a plugin
 * would be an unaccountable side effect. The agent runs the commands, and the probe decides
 * whether the run succeeded.
 */

/**
 * What can be installed here, and how.
 *
 * `weight` is not cosmetic: TeX and Lean pull gigabytes, and the page says so before the
 * user presses the button. `timeoutMs` is the agent turn's budget, not a download timer.
 */
export const INSTALLABLE_CAPABILITIES = {
  git: {
    label: 'Git',
    weight: 'light',
    timeoutMs: 600_000,
    steps: [
      'Windows：`winget install --id Git.Git -e --source winget`；没有 winget 就试 `choco install git -y`，再不行去 git-scm.com 下安装包。',
      'macOS：`brew install git`。Linux：用发行版包管理器（apt/dnf/pacman）。',
      '装完确认 `git` 在新开的 shell 里能被找到（PATH 里要有它的 bin 目录）。',
    ],
    verify: 'git --version',
  },
  python: {
    label: 'Python',
    weight: 'medium',
    timeoutMs: 900_000,
    steps: [
      'Windows：`winget install --id Python.Python.3.13 -e --source winget`（或更高版本；有现成的 python 安装包也行）。',
      'macOS：`brew install python`。Linux：用发行版包管理器。',
      '关键是让 `python` 这个命令在 PATH 上可解析——探测就是按这个名字找的，找不到才回退 `python3`。',
    ],
    verify: 'python --version',
  },
  tex: {
    label: 'TeX（latexmk / pdflatex）',
    weight: 'heavy',
    timeoutMs: 1_800_000,
    steps: [
      'Windows 首选 MiKTeX：`winget install --id MiKTeX.MiKTeX -e --source winget`；装完需要把它的 bin 目录加进 PATH，并确认 `latexmk` 与 `pdflatex` 都能跑。',
      'macOS：`brew install --cask mactex-no-gui`。Linux：`apt install texlive-latex-recommended latexmk`。',
      '这个包体积很大（GB 级）、耗时可能十几分钟，先跟用户说明再动手；如果下载明显不可行就停下来说清楚。',
    ],
    verify: 'latexmk -v',
  },
  lean: {
    label: 'Lean',
    weight: 'heavy',
    timeoutMs: 1_800_000,
    steps: [
      '用官方 elan 安装器装 Lean 工具链（`elan` 会管理 lean 版本），Windows 也可以 `winget install --id LeanProver.Lean -e`（若该 source 存在）。',
      '装完确认 `lean --version` 能跑；PATH 里要有 elan 的 bin 目录。',
      '这一步会拉数百 MB 到 GB 级依赖，先判断网络是否可行。',
    ],
    verify: 'lean --version',
  },
  matplotlib: {
    label: 'matplotlib（Python 包）',
    weight: 'light',
    timeoutMs: 600_000,
    steps: [
      '用**探测时那一个**解释器安装：`python -m pip install matplotlib`（如果 python 不可用则先按 python 的配方处理）。',
      '出图要在无界面环境可用，装完顺手确认 `python -c "import matplotlib; matplotlib.use(\'Agg\'); print(matplotlib.__version__)"` 不报错。',
    ],
    verify: "python -c \"import matplotlib, importlib.metadata as m; print(m.version('matplotlib'))\"",
  },
  docx: {
    label: 'python-docx（Python 包）',
    weight: 'light',
    timeoutMs: 600_000,
    steps: [
      '用**探测时那一个**解释器安装：`python -m pip install python-docx`。',
      '导入名是 `docx`，发行包名是 `python-docx`——元数据查询要用后者。',
    ],
    verify: "python -c \"import docx, importlib.metadata as m; print(m.version('python-docx'))\"",
  },
}

/** Order the page lists them in: cheap and common first. */
export const INSTALLABLE_KEYS = ['python', 'git', 'matplotlib', 'docx', 'tex', 'lean']

/** True when this key is one the installer can handle. */
export function isInstallable(key) {
  return Object.prototype.hasOwnProperty.call(INSTALLABLE_CAPABILITIES, String(key ?? ''))
}

/**
 * The pip trap, stated as a rule rather than a story.
 *
 * This machine's user-level `pip.ini` sets `global.target` to a directory Python never
 * imports from, so `pip install matplotlib` reported success twice while
 * `import matplotlib` kept failing. An installer agent that does not know this will repeat
 * exactly that, so the prompt says what to check and how to fix it.
 */
const PIP_TARGET_RULE = [
  'pip 的坑（本机真实踩过）：`pip install` 可能因为 pip.ini 里的 `global.target` 把包装进一个**不在 Python sys.path 上**的目录，于是「装过了却 import 不进来」。',
  '所以：装完必须用 `python -c "import <模块>"` 验证；如果 import 失败但 pip 说已装，先跑 `python -m pip config debug` 看 target，把包装进解释器真正会加载的位置（`python -m pip install --target "<该解释器的 site-packages>" <包>`，或把那个 target 配置注释掉再装），然后重新验证。',
  '用 `python -c "import sys; print(sys.path)"` 和 `python -c "import sys; print(sys.executable)"` 确认到底装到了哪个解释器。',
].join('\n')

/**
 * Build the instruction one installation agent receives.
 *
 * `probe` is the capability row the page showed the user: `{ ok, detail }`. Passing it
 * verbatim matters — the detail line is the probe's own words, and the agent's job starts
 * from that exact failure, not from a paraphrase.
 */
export function installPrompt({ key, recipe, probe, platform = process.platform }) {
  const target = recipe ?? INSTALLABLE_CAPABILITIES[key] ?? null
  if (target === null) throw new Error(`unknown capability: ${String(key)}`)
  const lines = [
    `你是这个 DSH 插件里的「环境安装智能体」。用户在工作台的设置页点了「用智能体智能安装所需能力」，目标只有一个：把本机缺失的「${target.label}」装好，并让它真的可用。`,
    '',
    '## 插件探测到的现状（原话）',
    `- 能力键：${key}（探测时按这个键判断可用性）`,
    `- 探测结论：不可用`,
    `- 探测详情：${String(probe?.detail ?? '(未提供)')}`,
    '',
    '## 这台机器',
    `- 平台：${platform}`,
    '- 探测方式：插件用 PATH 上的 `python`（失败再试 `python3`）、`git`、`latexmk`（失败再试 `pdflatex`）、`lean` 跑探测命令。装完必须用**同样的命令**验证，换解释器、换路径都不算。',
    '',
    '## 要做的事',
    ...(Array.isArray(target.steps) ? target.steps.map((step, index) => `${index + 1}. ${step}`) : []),
    '',
    '## 验证（必须真的跑，并把输出写进报告）',
    '```',
    target.verify,
    '```',
  ]
  if (key === 'matplotlib' || key === 'docx' || key === 'python') {
    lines.push('', '## 额外规则', PIP_TARGET_RULE)
  }
  lines.push(
    '',
    '## 硬性规则',
    '1. 只做这一件事：把这一个能力装好。不要修改这个插件的任何代码或数据文件，不要动用户的研究文件夹，不要顺手升级别的东西。',
    '2. 装完必须自己跑一次上面的验证命令。验证通过才算完成；没通过就如实说明卡在哪一步、报了什么错。',
    '3. 需要联网、管理员权限（UAC）、或体积很大时，选最快的可行路径；确实做不到就停下来写清缺什么，**不要假装成功**，也不要用「应该可以了」代替验证输出。',
    '4. 如果发现这个能力其实已经能用（例如换了个解释器就能导入），说明清楚是怎么找到的，并把正确的调用方式写进报告。',
    '',
    '## 报告格式（中文，简洁）',
    '- 跑了哪些命令（关键的那几条即可）；',
    '- 验证命令的输出；',
    '- 结论：现在可用 / 仍不可用（为什么）；',
    '- 还残留什么（需要用户手动做什么，例如重启终端、批准 UAC）。',
  )
  return lines.join('\n')
}
