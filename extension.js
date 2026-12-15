const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { pickIcon } = require('./iconMap');
const userConfig = require('./userConfig');
const achievements = require('./achievements');
const i18n = require('./i18n/strings');
const tokenUsage = require('./tokenUsage');

// Defense-in-depth against prototype pollution. JSON.parse usually
// places these as own properties (so the parent prototype isn't
// mutated), but dynamic-key access (`cfg.skills[name]`) becomes
// undefined behavior when the name is one of these. Reject early
// and recursively strip from imported objects.
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
function stripDangerousKeys(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) {
    for (const v of obj) stripDangerousKeys(v);
    return obj;
  }
  for (const k of Object.keys(obj)) {
    if (DANGEROUS_KEYS.has(k)) {
      delete obj[k];
      continue;
    }
    stripDangerousKeys(obj[k]);
  }
  return obj;
}

// Token tracking lifecycle — only running when cfg.meta.trackTokens is on.
// Default OFF so that JSONL session files are never read unless the user
// explicitly opts in.
let _tokenInterval = null;
function startTokenTracking() {
  if (_tokenInterval) return;
  const cfg = userConfig.read();
  if (!cfg.meta || !cfg.meta.trackTokens) return;
  try { tokenUsage.scanAll(); } catch {}
  _tokenInterval = setInterval(() => {
    try { tokenUsage.scanAll(); } catch {}
  }, 30000);
}
function stopTokenTracking() {
  if (_tokenInterval) { clearInterval(_tokenInterval); _tokenInterval = null; }
  tokenUsage.reset();
}

// Buddy actions lifecycle — independent of token tracking. Polls JSONL
// mtime every 5s and pushes 'busy' / 'completed' / 'idle' to all webviews
// so they can play fighting / completion animations. Only mtime is read,
// no file content — privacy footprint identical to fs.stat.
let _buddyActionsInterval = null;
const _buddyActionsListeners = new Set();
function startBuddyActions() {
  if (_buddyActionsInterval) return;
  const cfg = userConfig.read();
  if (!cfg.meta || !cfg.meta.buddyActions) return;
  tokenUsage.resetActivity();
  const tick = () => {
    // Light scan so getMostRecentCommand() reflects the latest <command-name>
    // marker — needed to pick the active fighter buddy. Only message.usage
    // metadata + the marker regex are touched; no prompt body retained.
    try { tokenUsage.scanAll(); } catch {}
    let snap;
    try { snap = tokenUsage.getActivityState(8000); } catch { return; }
    for (const fn of _buddyActionsListeners) {
      try { fn(snap); } catch {}
    }
  };
  tick();
  _buddyActionsInterval = setInterval(tick, 5000);
}
function stopBuddyActions() {
  if (_buddyActionsInterval) { clearInterval(_buddyActionsInterval); _buddyActionsInterval = null; }
  tokenUsage.resetActivity();
  for (const fn of _buddyActionsListeners) {
    try { fn({ state: 'idle', latestMtimeMs: 0 }); } catch {}
  }
}

// OS-level paste keystroke. Cmd+V (macOS) / Ctrl+V (Windows / Linux).
// Optionally follows with Enter for fully autonomous send.
//   - macOS: uses osascript (System Events)   → needs Accessibility permission
//   - Windows: uses PowerShell SendKeys       → no permission prompt
//   - Linux: uses xdotool if available        → must install xdotool
function osKeystroke(withEnter) {
  const cp = require('child_process');
  if (process.platform === 'darwin') {
    const script = withEnter
      ? `tell application "System Events" to keystroke "v" using command down
         delay 0.06
         tell application "System Events" to keystroke return`
      : `tell application "System Events" to keystroke "v" using command down`;
    try {
      cp.execFile('osascript', ['-e', script], { timeout: 2000 }, () => {});
      return true;
    } catch { return false; }
  }
  if (process.platform === 'win32') {
    const cmd = withEnter
      ? "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('^v'); Start-Sleep -Milliseconds 60; [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')"
      : "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('^v')";
    try {
      cp.execFile('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', cmd], { timeout: 3000 }, () => {});
      return true;
    } catch { return false; }
  }
  if (process.platform === 'linux') {
    // xdotool: not preinstalled on most distros — installs via apt/dnf/pacman
    try {
      cp.execFile('xdotool', ['key', 'ctrl+v'], { timeout: 1500 }, () => {});
      if (withEnter) {
        setTimeout(() => {
          try { cp.execFile('xdotool', ['key', 'Return'], { timeout: 1500 }, () => {}); } catch {}
        }, 60);
      }
      return true;
    } catch { return false; }
  }
  return false;
}

async function tryFocus() {
  const cmds = await vscode.commands.getCommands(true);
  const focusCmd = cmds.find((c) => c === 'claude-vscode.focus' || c === 'claude-code.focus');
  if (!focusCmd) return false;
  try {
    await vscode.commands.executeCommand(focusCmd);
    await new Promise((r) => setTimeout(r, 120));
    return true;
  } catch {
    return false;
  }
}

// Dispatch slash skill execution.
//   paste    → clipboard only (caller already wrote) — user pastes manually
//   auto     → focus + OS keystroke Cmd/Ctrl+V + Enter (fully autonomous)
//   terminal → send to active terminal with newline
async function dispatchExec(name, mode) {
  if (!mode || mode === 'paste' || mode === 'off') return;
  const text = '/' + name;
  if (mode === 'auto') {
    await tryFocus();
    await new Promise((r) => setTimeout(r, 60));
    osKeystroke(true);
    return;
  }
  if (mode === 'terminal') {
    let term = vscode.window.activeTerminal;
    if (!term) {
      const named = vscode.window.terminals.find((t) => /claude/i.test(t.name));
      term = named || vscode.window.terminals[0];
    }
    if (!term) term = vscode.window.createTerminal('Claude');
    term.show(true);
    term.sendText(text, true);
    return;
  }
}

let PIXEL_MANIFEST = {};
let PIXEL_DIR = null;
let ASSETS_DIR = null;
function loadPixelManifest(extPath) {
  ASSETS_DIR = path.join(extPath, 'assets');
  PIXEL_DIR = path.join(extPath, 'assets', 'pixel-icons');
  try {
    PIXEL_MANIFEST = JSON.parse(fs.readFileSync(path.join(PIXEL_DIR, 'manifest.json'), 'utf8'));
  } catch {
    PIXEL_MANIFEST = {};
  }
}

function parseFrontmatter(text) {
  const match = text.match(/^---\s*\n([\s\S]*?)\n---/);
  if (!match) return {};
  const out = {};
  for (const line of match[1].split('\n')) {
    const m = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[m[1]] = v;
  }
  return out;
}

function walkSkills(rootDir, group, seen, extra) {
  const results = [];
  if (!fs.existsSync(rootDir)) return results;
  const stack = [rootDir];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
        continue;
      }
      // SKILL.md (skill format)
      if (ent.name === 'SKILL.md') {
        try {
          const text = fs.readFileSync(full, 'utf8');
          const fm = parseFrontmatter(text);
          if (fm.name && !seen.has(fm.name)) {
            seen.add(fm.name);
            results.push({
              group,
              kind: 'skill',
              name: fm.name,
              description: fm.description || '',
              iconOverride: fm.icon || null,
              file: full,
              ...(extra || {}),
            });
          }
        } catch {}
        continue;
      }
      // commands/<name>.md (slash-command format) — only when parent dir is "commands"
      if (
        ent.name.endsWith('.md') &&
        path.basename(dir) === 'commands' &&
        ent.name !== 'README.md'
      ) {
        try {
          const text = fs.readFileSync(full, 'utf8');
          const fm = parseFrontmatter(text);
          const name = ent.name.replace(/\.md$/, '');
          if (!seen.has(name)) {
            seen.add(name);
            results.push({
              group,
              kind: 'command',
              name,
              description: fm.description || '',
              iconOverride: fm.icon || null,
              file: full,
              ...(extra || {}),
            });
          }
        } catch {}
      }
    }
  }
  return results;
}

// Discover installed Claude Code plugins from ~/.claude/plugins/cache/.
// Returns an array of { dir, group, plugin, marketplace } sources, one per
// installed plugin version. Falls back to a single coarse source if the
// expected layout isn't present (e.g. legacy installs).
function discoverPluginSources(home) {
  const cacheRoot = path.join(home, '.claude', 'plugins', 'cache');
  if (!fs.existsSync(cacheRoot)) return [];
  const sources = [];
  let foundLayout = false;
  let marketplaces;
  try {
    marketplaces = fs.readdirSync(cacheRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const m of marketplaces) {
    if (!m.isDirectory()) continue;
    const mDir = path.join(cacheRoot, m.name);
    let plugins;
    try {
      plugins = fs.readdirSync(mDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const p of plugins) {
      if (!p.isDirectory()) continue;
      const pDir = path.join(mDir, p.name);
      let versions;
      try {
        versions = fs.readdirSync(pDir, { withFileTypes: true });
      } catch {
        continue;
      }
      // Only keep the most recently mtime'd version dir to avoid duplicates
      const versionDirs = versions
        .filter((v) => v.isDirectory())
        .map((v) => {
          const full = path.join(pDir, v.name);
          let mtime = 0;
          try { mtime = fs.statSync(full).mtimeMs; } catch {}
          return { name: v.name, full, mtime };
        })
        .sort((a, b) => b.mtime - a.mtime);
      if (!versionDirs.length) continue;
      foundLayout = true;
      const latest = versionDirs[0];
      sources.push({
        dir: latest.full,
        group: 'plugin',
        plugin: p.name,
        marketplace: m.name,
      });
    }
  }
  // Fallback: if directory exists but layout looks unfamiliar, scan it whole
  if (!foundLayout) {
    sources.push({ dir: cacheRoot, group: 'plugin' });
  }
  return sources;
}

function loadAllSkills() {
  const home = os.homedir();
  const sources = [
    // User-level skills + commands
    { dir: path.join(home, '.claude', 'skills'), group: 'user' },
    { dir: path.join(home, '.claude', 'commands'), group: 'user' },
  ];
  const ws = vscode.workspace.workspaceFolders;
  if (ws && ws[0]) {
    sources.push({ dir: path.join(ws[0].uri.fsPath, '.claude', 'skills'), group: 'project' });
    sources.push({ dir: path.join(ws[0].uri.fsPath, '.claude', 'commands'), group: 'project' });
  }
  // All installed plugins (covers superpowers, code-review, frontend-design, etc.)
  sources.push(...discoverPluginSources(home));

  const seen = new Set();
  const all = [];
  for (const s of sources) {
    const extra = {};
    if (s.plugin) extra.plugin = s.plugin;
    if (s.marketplace) extra.marketplace = s.marketplace;
    all.push(...walkSkills(s.dir, s.group, seen, extra));
  }
  all.sort((a, b) => {
    const order = { user: 0, project: 1, plugin: 2 };
    if (order[a.group] !== order[b.group]) return order[a.group] - order[b.group];
    if (a.group === 'plugin' && a.plugin !== b.plugin) {
      return String(a.plugin || '').localeCompare(String(b.plugin || ''));
    }
    return a.name.localeCompare(b.name);
  });
  return all;
}

// Build a starter SKILL.md body from a chosen template. `name` is already
// validated as kebab-case; `description` is serialized JSON-style so any
// character stays YAML-safe (JSON double-quoted scalars are valid YAML).
function buildSkillMarkdown(template, name, description) {
  const desc = (description && description.trim()) || 'TODO: describe what this skill does';
  const fm = `---\nname: ${name}\ndescription: ${JSON.stringify(desc)}\n---\n\n`;
  if (template === 'workflow') {
    return fm + `# ${name}

Use this skill for a repeatable, multi-step task.

## When to use
- Trigger phrases: "...", "..."

## Steps
1. **Gather context** — read the relevant files/state first.
2. **Do the work** — make the change, keeping edits minimal.
3. **Verify** — run tests / typecheck / a quick manual check.
4. **Report** — summarize what changed and why.

## Notes
- Match the surrounding code's conventions.
`;
  }
  if (template === 'review') {
    return fm + `# ${name}

A checklist this skill runs before shipping a change.

## Checklist
- [ ] Correctness — the logic does what it claims
- [ ] Edge cases — nulls, empties, and boundaries are handled
- [ ] Tests — new behavior is covered
- [ ] Naming & readability — matches the surrounding style
- [ ] No dead code or leftover debug output

## Output
Report findings grouped by severity (high / medium / low), most severe first.
`;
  }
  // blank (default)
  return fm + `# ${name}

Describe what this skill does and when Claude should use it.

## Instructions

1. First step
2. Second step
`;
}

// Build the natural-language prompt sent to the terminal so Claude Code
// itself drafts the SKILL.md. `name` is validated kebab-case; the chosen
// template becomes a structural style hint.
function buildDraftPrompt(name, description, template) {
  const styleHint =
    template === 'workflow'
      ? "Structure the body as a step-by-step workflow with a '## When to use' section and a numbered '## Steps' section."
      : template === 'review'
        ? "Structure the body as a review checklist with checkbox items and an '## Output' section."
        : '';
  const purpose = (description && description.trim())
    ? description.trim()
    : `infer a useful purpose from the name "${name}"`;
  return [
    `Create a new Claude Code skill file at ~/.claude/skills/${name}/SKILL.md.`,
    ``,
    `Begin the file with YAML frontmatter:`,
    `---`,
    `name: ${name}`,
    `description: (a concise one-line description)`,
    `---`,
    ``,
    `Then write clear, actionable instructions. The skill should: ${purpose}.`,
    styleHint,
    `Create the directory if needed and write the file.`,
  ].filter(Boolean).join('\n');
}

// `label` is an i18n key; sub-text is path-like and stays as-is across locales.
// Map a raw model id (claude-opus-4-8, claude-sonnet-4-5, …) to a display
// label + power tier (1 Haiku · 2 Sonnet · 3 Opus · 4 Opus-5/Fable) that
// drives the buddy yard's model label and Super-Saiyan power aura.
function modelInfo(id) {
  const s = String(id || '').toLowerCase();
  if (!s) return { label: '', tier: 0 };
  const m = s.match(/(fable|opus|sonnet|haiku)-?(\d+)?(?:[.\-](\d+))?/);
  if (!m) return { label: String(id).toUpperCase().slice(0, 14), tier: 1 };
  const fam = m[1];
  const ver = m[2] ? (m[3] ? m[2] + '.' + m[3] : m[2]) : '';
  const NAMES = { fable: 'Fable', opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku' };
  let tier = fam === 'haiku' ? 1 : fam === 'sonnet' ? 2 : fam === 'opus' ? 3 : 4;
  if (fam === 'opus' && m[2] && Number(m[2]) >= 5) tier = 4;
  return { label: (NAMES[fam] + (ver ? ' ' + ver : '')).trim(), tier };
}

const GROUP_LABELS = {
  user: { labelKey: 'group.user.label', sub: '~/.claude/skills', emoji: '📁' },
  project: { labelKey: 'group.project.label', sub: '.claude/skills', emoji: '📂' },
  plugin: { labelKey: 'group.plugin.label', sub: '~/.claude/plugins', emoji: '🧩' },
};

// Distinct count of plugins in a list of skills (for group sub-text).
function pluginCount(skills) {
  const set = new Set();
  for (const s of skills) if (s.plugin) set.add(s.plugin);
  return set.size;
}

// Read installed_plugins.json into a Set of "name@marketplace" keys for
// quick "is this plugin installed?" lookups in the marketplace browser.
function loadInstalledPluginSet(home) {
  const f = path.join(home, '.claude', 'plugins', 'installed_plugins.json');
  const out = new Set();
  if (!fs.existsSync(f)) return out;
  try {
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    for (const k of Object.keys(d.plugins || {})) out.add(k);
  } catch {}
  return out;
}

// Walk every configured marketplace under ~/.claude/plugins/marketplaces/
// and aggregate every plugin entry into a flat list, annotated with installed state.
function loadMarketplaceCatalog() {
  const home = os.homedir();
  const installed = loadInstalledPluginSet(home);
  const root = path.join(home, '.claude', 'plugins', 'marketplaces');
  const result = { marketplaces: [], plugins: [] };
  if (!fs.existsSync(root)) return result;
  let dirs;
  try { dirs = fs.readdirSync(root, { withFileTypes: true }); }
  catch { return result; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const manifest = path.join(root, d.name, '.claude-plugin', 'marketplace.json');
    if (!fs.existsSync(manifest)) continue;
    let m;
    try { m = JSON.parse(fs.readFileSync(manifest, 'utf8')); }
    catch { continue; }
    result.marketplaces.push({
      id: d.name,
      name: m.name || d.name,
      description: m.description || '',
      owner: (m.owner && m.owner.name) || '',
      pluginCount: Array.isArray(m.plugins) ? m.plugins.length : 0,
    });
    if (!Array.isArray(m.plugins)) continue;
    for (const p of m.plugins) {
      if (!p || !p.name) continue;
      const key = `${p.name}@${d.name}`;
      result.plugins.push({
        marketplace: d.name,
        name: p.name,
        description: p.description || '',
        category: p.category || 'other',
        author: (p.author && p.author.name) || '',
        homepage: p.homepage || '',
        installed: installed.has(key),
      });
    }
  }
  return result;
}

function buildWeeklyMarkdown(weekly) {
  const today = new Date().toISOString().slice(0, 10);
  const lines = [];
  lines.push('# Claude Skills Panel — Weekly Report');
  lines.push(`_Generated ${today}_`);
  lines.push('');
  lines.push('## Summary');
  lines.push(`- **This week**: ${weekly.weekTotal}×`);
  lines.push(`- **Streak**: ${weekly.streakDays} days`);
  lines.push(`- **All-time total**: ${weekly.totalCopies}×`);
  lines.push('');
  lines.push('## Last 7 days');
  lines.push('| Date | Count |');
  lines.push('|---|---|');
  for (let i = 0; i < weekly.days.length; i++) {
    lines.push(`| ${weekly.days[i]} | ${weekly.counts[i]} |`);
  }
  lines.push('');
  if (weekly.topSkills && weekly.topSkills.length) {
    lines.push("## Top 5 this week");
    weekly.topSkills.forEach((top, i) => {
      lines.push(`${i + 1}. **${top.label}** — ${top.count}×`);
    });
  } else {
    lines.push('_No activity this week yet._');
  }
  lines.push('');
  return lines.join('\n');
}

const escapeHtml = (s) =>
  String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

function renderStars(level) {
  const filled = '★'.repeat(level);
  const empty = '☆'.repeat(5 - level);
  return `<span class="stars lv${level}">${filled}${empty}</span>`;
}

function renderHtml(webview, skills) {
  const cfg = userConfig.read();
  const meta = userConfig.getMeta();
  const locale = i18n.resolveLocale((cfg.meta && cfg.meta.locale) || null, vscode.env.language);
  const t = i18n.tFor(locale);
  const theme = userConfig.getTheme();
  const font = userConfig.getFont();
  const layout = userConfig.getLayout();
  const customGroups = userConfig.getGroups();
  const trackTokens = !!(cfg.meta && cfg.meta.trackTokens);
  const enriched = skills.map((s) => {
    const e = userConfig.applyOverrides(s, cfg);
    e.tokenStats = trackTokens ? tokenUsage.getStatsFor(s.name) : null;
    return e;
  });

  const grouped = {};
  for (const s of enriched) {
    if (!grouped[s.group]) grouped[s.group] = [];
    grouped[s.group].push(s);
  }
  // Custom groups render first (in user-defined order), then auto groups.
  const customGroupIds = customGroups.map((g) => g.id);
  const order = [...customGroupIds, 'user', 'project', 'plugin'];
  const customGroupById = Object.fromEntries(customGroups.map((g) => [g.id, g]));

  // Recently used: top 6 by lastUsed (excludes hidden)
  const recents = enriched
    .filter((s) => !s.hidden && s.usage.lastUsed)
    .sort((a, b) => new Date(b.usage.lastUsed) - new Date(a.usage.lastUsed))
    .slice(0, 6);

  // Quick bar: 6 slots, each holds a skill name or null
  const skillByName = {};
  for (const s of enriched) skillByName[s.aliasOriginal] = s;
  const quickbar = (meta.quickbar || []).map((name) => (name && skillByName[name]) || null);

  // Achievements + weekly stats
  const achvStatus = achievements.getStatus(cfg);
  const weekly = userConfig.getWeeklyStats();

  // Buddy character
  const character = userConfig.getCharacter();
  const buddyImg = (() => {
    if (!PIXEL_DIR) return null;
    // Every level uses the class sprite (v0.35+). Brand-new users with no
    // recorded actions yet have no class; they see the default 'codey' until
    // their first slash-command click locks in their actual class.
    const cls = character.class || 'codey';
    const abs = path.join(PIXEL_DIR, 'buddy', 'class', `${cls}.png`);
    if (fs.existsSync(abs)) return webview.asWebviewUri(vscode.Uri.file(abs)).toString();
    return null;
  })();
  const buddyProgress = character.nextThreshold
    ? Math.round(((character.actions - character.currentThreshold) / (character.nextThreshold - character.currentThreshold)) * 100)
    : 100;
  // Annotate top skills with their display label
  weekly.topSkills = weekly.topSkills.map((t) => {
    const s = skillByName[t.name];
    return { ...t, label: (s && s.label) || t.name };
  });
  // Token TOP 5 (all-time) — only populated when tracking is on.
  weekly.topByTokens = trackTokens
    ? tokenUsage.topByTokens(5).map((row) => {
        const s = skillByName[row.name];
        return { ...row, label: (s && s.label) || row.name };
      })
    : [];

  const pixelUriFor = (name) => {
    const file = PIXEL_MANIFEST[name];
    if (!file || !PIXEL_DIR) return null;
    const abs = path.join(PIXEL_DIR, file);
    if (!fs.existsSync(abs)) return null;
    return webview.asWebviewUri(vscode.Uri.file(abs)).toString();
  };

  const defaultIconUri = (() => {
    if (!PIXEL_DIR) return null;
    const abs = path.join(PIXEL_DIR, '_default.png');
    if (!fs.existsSync(abs)) return null;
    return webview.asWebviewUri(vscode.Uri.file(abs)).toString();
  })();

  const userIconUriFor = (skill) => {
    const cfgEntry = (cfg.skills && cfg.skills[skill.name]) || {};
    // 1. Custom upload
    const abs = userConfig.resolveIconPath(cfgEntry.iconPath);
    if (abs) return webview.asWebviewUri(vscode.Uri.file(abs)).toString();
    // 2. Spark preset chosen by user
    if (cfgEntry.sparkIcon && PIXEL_DIR) {
      const sparkAbs = path.join(PIXEL_DIR, 'spark', `${cfgEntry.sparkIcon}.png`);
      if (fs.existsSync(sparkAbs)) return webview.asWebviewUri(vscode.Uri.file(sparkAbs)).toString();
    }
    return null;
  };

  // Build spark preset list for modal
  const sparkPresets = PIXEL_DIR
    ? fs.readdirSync(path.join(PIXEL_DIR, 'spark')).filter(f => f.endsWith('.png'))
        .map(f => {
          const name = f.replace('.png', '');
          const uri = webview.asWebviewUri(vscode.Uri.file(path.join(PIXEL_DIR, 'spark', f))).toString();
          return { name, uri };
        })
    : [];
  const sparkPresetsJson = escapeHtml(JSON.stringify(sparkPresets));

  const sections = order
    .filter((g) => grouped[g] && grouped[g].length)
    .map((g) => {
      const isCustom = !!customGroupById[g];
      const meta = isCustom
        ? { labelKey: null, sub: null, emoji: customGroupById[g].emoji || '📁', custom: true, name: customGroupById[g].name, id: g }
        : GROUP_LABELS[g];
      const visible = grouped[g].filter((s) => !s.hidden);
      if (!visible.length) return '';
      const cards = visible
        .map((s) => {
          const userUri = userIconUriFor(s);
          const pngUri = userUri || pixelUriFor(s.name) || defaultIconUri;
          const iconHtml = pngUri
            ? `<img class="skill-icon-img${userUri ? ' user-icon' : ''}" src="${pngUri}" alt="${escapeHtml(s.name)}" />`
            : `<div class="skill-icon">${pickIcon(s)}</div>`;
          const label = escapeHtml(s.label);
          const original = escapeHtml(s.aliasOriginal);
          const desc = escapeHtml(s.note || s.description);
          const aliased = s.label !== s.aliasOriginal;
          const starsHtml = s.level > 0 ? renderStars(s.level) : '<span class="stars lv0">☆☆☆☆☆</span>';
          const lvBadge = s.level > 0 ? `<span class="lv-badge lv${s.level}">LV.${s.level}</span>` : '';
          const sourceLine = s.plugin
            ? `<div class="hover-source">🧩 ${escapeHtml(s.plugin)}${s.marketplace ? ` <span class="hover-marketplace">@${escapeHtml(s.marketplace)}</span>` : ''}</div>`
            : '';
          return `
            <button class="skill"
              data-name="${original}"
              data-file="${escapeHtml(s.file)}"
              data-alias="${escapeHtml(s.label)}"
              data-note="${escapeHtml(s.note)}"
              data-prompt-template="${escapeHtml(s.promptTemplate || '')}"
              data-hidden="${s.hidden ? '1' : '0'}"
              data-icon-uri="${escapeHtml(userIconUriFor(s) || '')}"
              data-spark-icon="${escapeHtml(s.sparkIcon || '')}"
              data-count="${s.usage.count}"
              data-tokens="${s.tokenStats ? s.tokenStats.avg : 0}"
              data-has-tokens="${s.tokenStats && s.tokenStats.avg > 0 ? '1' : '0'}"
              data-last="${s.usage.lastUsed || ''}"
              data-level="${s.level}"
              data-plugin="${escapeHtml(s.plugin || '')}"
              data-marketplace="${escapeHtml(s.marketplace || '')}"
              data-group="${escapeHtml(s.customGroup || '')}">
              ${lvBadge}
              <span class="prompt-btn" title="${t('card.promptBtnTitle')}">💬</span>
              <span class="edit-btn" title="${t('card.edit')}">✎</span>
              ${iconHtml}
              <div class="skill-name">${label}</div>
              ${aliased ? `<div class="skill-original">/${original}</div>` : ''}
              ${starsHtml}
              ${s.tokenStats && s.tokenStats.avg > 0 ? `<div class="skill-tokens" title="${escapeHtml(t('card.tokensTitle', { avg: tokenUsage.formatShort(s.tokenStats.avg), total: s.tokenStats.total.toLocaleString(), invocations: s.tokenStats.invocations, input: tokenUsage.formatShort(s.tokenStats.input), output: tokenUsage.formatShort(s.tokenStats.output), cacheCreate: tokenUsage.formatShort(s.tokenStats.cacheCreate), cacheRead: tokenUsage.formatShort(s.tokenStats.cacheRead) }))}">${t('card.tokens', { tokens: tokenUsage.formatShort(s.tokenStats.avg) })}</div>` : ''}
              <div class="hover-card">
                <div class="hover-name">${label}${aliased ? ` <span class="hover-alias">/${original}</span>` : ''}</div>
                <div class="hover-desc">${desc || `<i>${t('card.descEmpty')}</i>`}</div>
                ${sourceLine}
                <div class="hover-meta">
                  ${s.usage.count ? t('card.usage', { count: s.usage.count, level: s.level }) : `<i>${t('card.notUsed')}</i>`}
                </div>
                <div class="hover-hint">${t('card.copyHint', { name: original })}</div>
              </div>
            </button>`;
        })
        .join('');
      const heading = isCustom
        ? escapeHtml(meta.name)
        : t(meta.labelKey);
      const subText = isCustom
        ? t('group.custom.sub')
        : (g === 'plugin' && pluginCount(grouped[g])
            ? t('group.plugin.sub', { plugins: pluginCount(grouped[g]) })
            : meta.sub);
      const editBtn = isCustom
        ? `<button class="group-edit-btn" data-group-id="${escapeHtml(g)}" title="${t('group.edit')}">✎</button>`
        : '';
      return `
        <section class="group${isCustom ? ' custom-group' : ''}" data-group-id="${escapeHtml(g)}">
          <header>
            <span class="group-icon">${meta.emoji}</span>
            <h3>${heading}</h3>
            <span class="sub">(${subText} · ${visible.length}${visible.length !== grouped[g].length ? `/${grouped[g].length}` : ''})</span>
            ${editBtn}
            <span class="group-line"></span>
          </header>
          <div class="grid">${cards}</div>
        </section>`;
    })
    .join('');

  // Recently used section (pinned at top)
  const renderCardCompact = (s) => {
    const userUri = userIconUriFor(s);
    const pngUri = userUri || pixelUriFor(s.name) || defaultIconUri;
    const iconHtml = pngUri
      ? `<img class="skill-icon-img${userUri ? ' user-icon' : ''}" src="${pngUri}" alt="${escapeHtml(s.name)}" />`
      : `<div class="skill-icon">${pickIcon(s)}</div>`;
    const label = escapeHtml(s.label);
    const original = escapeHtml(s.aliasOriginal);
    const desc = escapeHtml(s.note || s.description);
    const aliased = s.label !== s.aliasOriginal;
    const lvBadge = s.level > 0 ? `<span class="lv-badge lv${s.level}">LV.${s.level}</span>` : '';
    return `
      <button class="skill"
        data-name="${original}"
        data-file="${escapeHtml(s.file)}"
        data-alias="${escapeHtml(s.label)}"
        data-note="${escapeHtml(s.note)}"
        data-prompt-template="${escapeHtml(s.promptTemplate || '')}"
        data-hidden="0"
        data-icon-uri="${escapeHtml(userIconUriFor(s) || '')}"
        data-spark-icon="${escapeHtml(s.sparkIcon || '')}"
        data-count="${s.usage.count}"
        data-tokens="${s.tokenStats ? s.tokenStats.avg : 0}"
        data-has-tokens="${s.tokenStats && s.tokenStats.avg > 0 ? '1' : '0'}"
        data-last="${s.usage.lastUsed || ''}"
        data-level="${s.level}">
        ${lvBadge}
        <span class="prompt-btn" title="${t('card.promptBtnTitle')}">💬</span>
        <span class="edit-btn" title="${t('card.edit')}">✎</span>
        ${iconHtml}
        <div class="skill-name">${label}</div>
        ${s.level > 0 ? renderStars(s.level) : '<span class="stars lv0">☆☆☆☆☆</span>'}
        ${s.tokenStats && s.tokenStats.avg > 0 ? `<div class="skill-tokens" title="${escapeHtml(t('card.tokensTitle', { avg: tokenUsage.formatShort(s.tokenStats.avg), total: s.tokenStats.total.toLocaleString(), invocations: s.tokenStats.invocations, input: tokenUsage.formatShort(s.tokenStats.input), output: tokenUsage.formatShort(s.tokenStats.output), cacheCreate: tokenUsage.formatShort(s.tokenStats.cacheCreate), cacheRead: tokenUsage.formatShort(s.tokenStats.cacheRead) }))}">${t('card.tokens', { tokens: tokenUsage.formatShort(s.tokenStats.avg) })}</div>` : ''}
        <div class="hover-card">
          <div class="hover-name">${label}${aliased ? ` <span class="hover-alias">/${original}</span>` : ''}</div>
          <div class="hover-desc">${desc || `<i>${t('card.descEmpty')}</i>`}</div>
          <div class="hover-meta">${t('card.usage', { count: s.usage.count, level: s.level })}</div>
          <div class="hover-hint">${t('card.copyHint', { name: original })}</div>
        </div>
      </button>`;
  };
  // Buddy yard — pixel garden above Quick Bar where every class the user has
  // ever invoked lives. Wide panels (≥400px) show it inline; narrow panels
  // collapse to a "View buddies" button that opens a modal version.
  const yardBuddies = userConfig.BUDDY_CLASSES
    .map((c) => ({
      ...c,
      count: (character.skillStats && character.skillStats[c.id]) || 0,
    }))
    .filter((b) => b.count > 0)
    .sort((a, b) => b.count - a.count);
  const yardSpriteUri = (cls) => {
    if (!PIXEL_DIR) return null;
    const abs = path.join(PIXEL_DIR, 'buddy', 'class', `${cls}.png`);
    if (!fs.existsSync(abs)) return null;
    return webview.asWebviewUri(vscode.Uri.file(abs)).toString();
  };
  const yardBuddyImgs = (extraClass) => yardBuddies.length
    ? yardBuddies.map((b, i) => {
        const uri = yardSpriteUri(b.id);
        if (!uri) return '';
        const info = buddyInfoFor(b);
        return `<img class="yard-buddy${extraClass ? ' ' + extraClass : ''}"
          src="${uri}"
          alt="${escapeHtml(info.name)}"
          data-class="${escapeHtml(info.classId)}"
          data-sprite="${uri}"
          data-name="${escapeHtml(info.name)}"
          data-role="${escapeHtml(info.role)}"
          data-count="${info.count}"
          data-triggers="${escapeHtml(info.triggers)}"
          data-current="${info.isCurrent ? '1' : '0'}"
          title="${escapeHtml(info.name + ' — ' + info.role + ' · ' + info.count)}"
          style="--idx: ${i}; --total: ${yardBuddies.length}; --delay: ${(i * 0.27).toFixed(2)}s;" />`;
      }).join('')
    : `<div class="yard-empty">${t('buddy.yard.empty')}</div>`;

  // Trigger keyword summaries per buddy class — shown in the per-buddy
  // info modal so users can see "what makes my buddy this class".
  // Strings come straight from userConfig.CATEGORY_RULES regexes, just
  // rendered human-friendly.
  const BUDDY_TRIGGER_KEYWORDS = {
    codey:   'code, refactor, simpl, implement, build, compile',
    docly:   'doc, write, markdown, readme, note',
    debuggo: 'debug, bug, fix, trace, stacktrace, logs',
    testra:  'test, spec, verify, check, review, audit',
    sheety:  'xlsx, csv, sheet, excel, table, tsv',
    slidey:  'slide, pptx, present, pitch, keynote',
    pdfox:   'pdf',
    webbie:  'web, frontend, ui, css, react, tailwind, figma, design',
    datia:   'analyze, chart, viz, visualize, metric, dashboard, stats',
    gitto:   'git, commit, branch, push, pr, merge, rebase',
  };

  // Inline pixel monster — fades in only during fighting state. Modeled
  // after the classic Space-Invaders-ish red cube the user referenced:
  // chunky body, two tall dark eyes, and three little legs.
  const monsterSvg = `<svg class="yard-monster" viewBox="0 0 16 16" aria-hidden="true">
    <rect x="2" y="2" width="12" height="10" fill="currentColor" />
    <rect x="4" y="5" width="2" height="4" fill="#1a0606" />
    <rect x="10" y="5" width="2" height="4" fill="#1a0606" />
    <rect x="3" y="12" width="2" height="2" fill="currentColor" />
    <rect x="7" y="12" width="2" height="2" fill="currentColor" />
    <rect x="11" y="12" width="2" height="2" fill="currentColor" />
  </svg>`;

  // Optional pixel forest backdrop. If the user drops an image at
  // `assets/buddy-yard-bg.{png,jpg,jpeg,webp}`, it gets used as a
  // `cover`-fitted background. Otherwise the existing gradient +
  // grass-dot pattern stays — no breakage if the file is missing.
  const yardBgUri = (() => {
    if (!ASSETS_DIR) return null;
    const candidates = ['png', 'jpg', 'jpeg', 'webp', 'gif']
      .map((ext) => path.join(ASSETS_DIR, `buddy-yard-bg.${ext}`));
    const found = candidates.find((p) => fs.existsSync(p));
    if (!found) return null;
    return webview.asWebviewUri(vscode.Uri.file(found)).toString();
  })();
  const yardBgStyle = yardBgUri ? ` style="--yard-bg-url: url('${yardBgUri}');"` : '';
  const yardBgClass = yardBgUri ? ' has-bg' : '';
  const _mInfo = modelInfo(tokenUsage.getMostRecentModel && tokenUsage.getMostRecentModel());

  // Per-buddy info data for the info modal. Each yard buddy attaches its
  // own data-* payload so the click handler can read it without another
  // lookup table on the webview side.
  const buddyInfoFor = (b) => ({
    classId: b.id,
    name: t('class.' + b.id + '.name'),
    role: t('class.' + b.id + '.role'),
    count: b.count,
    triggers: BUDDY_TRIGGER_KEYWORDS[b.id] || '',
    isCurrent: character.class === b.id,
  });

  const buddyYardHtml = `
    <div class="buddy-yard-wrap">
      <div class="buddy-yard${yardBgClass}" id="buddy-yard" title="${t('buddy.yard.title')}" data-buddy-state="idle" data-model-tier="${_mInfo.tier}"${yardBgStyle}>
        ${monsterSvg}
        ${yardBuddyImgs()}
      </div>
      <div class="yard-model${_mInfo.label ? ' show' : ''}" data-model-tier="${_mInfo.tier}">${escapeHtml(_mInfo.label)}</div>
      <button class="buddy-yard-btn" id="buddy-yard-btn" type="button">${t('buddy.yard.viewBtn')}</button>
    </div>`;

  // Modal version — same yard rendered larger, opened by the "View buddies"
  // button on narrow panels. Always emitted; CSS controls visibility.
  const buddyYardModalHtml = `
    <div class="modal-bg" id="buddy-yard-modal-bg">
      <div class="modal modal-wide buddy-yard-modal">
        <h4>${t('buddy.yard.title')}</h4>
        <div class="buddy-yard buddy-yard-modal-inner${yardBgClass}" data-model-tier="${_mInfo.tier}"${yardBgStyle}>
          ${yardBuddyImgs('big')}
        </div>
        <div class="yard-model${_mInfo.label ? ' show' : ''}" data-model-tier="${_mInfo.tier}">${escapeHtml(_mInfo.label)}</div>
        <div class="modal-actions">
          <button class="btn" id="buddy-yard-modal-close">${t('modal.edit.cancel')}</button>
        </div>
      </div>
    </div>`;

  // Per-buddy info modal — opened by clicking any sprite in the yard.
  // Shows the clicked buddy's class details (not the user's own current
  // class, which the character sheet handles).
  const buddyInfoModalHtml = `
    <div class="modal-bg" id="buddy-info-modal-bg" style="z-index: 280;">
      <div class="modal buddy-info-modal">
        <div class="buddy-info-hero">
          <img id="buddy-info-sprite" src="" alt="" />
          <div class="buddy-info-headline">
            <h4 id="buddy-info-name"></h4>
            <div class="buddy-info-role" id="buddy-info-role"></div>
            <div class="buddy-info-current" id="buddy-info-current" hidden>${t('buddy.info.currentClass')}</div>
          </div>
        </div>
        <dl class="buddy-info-rows">
          <dt>${t('buddy.info.invocations')}</dt>
          <dd id="buddy-info-count"></dd>
          <dt>${t('buddy.info.triggers')}</dt>
          <dd id="buddy-info-triggers" class="buddy-info-triggers"></dd>
        </dl>
        <div class="modal-actions">
          <button class="btn" id="buddy-info-close">${t('modal.edit.cancel')}</button>
        </div>
      </div>
    </div>`;

  // Slot i unlocked when character.stage >= i (slot 0 always unlocked)
  const unlockedSlots = Math.max(1, character.stage + 1);
  const quickbarHtml = `
    <section class="quickbar-section" id="quickbar-section">
      <header>
        <h3>Quick Bar</h3>
        <span class="sub">${t('quickbar.unlockHint', { unlocked: unlockedSlots })}</span>
        <span class="group-line"></span>
      </header>
      <div class="quickbar" id="quickbar">
        ${quickbar.map((s, i) => {
          const key = i + 1;
          const locked = i >= unlockedSlots;
          if (locked) {
            const stageNeed = t('stage.' + i + '.name');
            return `<div class="qslot locked" data-slot="${i}" data-key="${key}" title="${t('quickbar.locked', { stage: stageNeed })}">
              <span class="qslot-key">${key}</span>
              <span class="qslot-lock">🔒</span>
            </div>`;
          }
          if (!s) {
            return `<div class="qslot empty" data-slot="${i}" data-key="${key}">
              <span class="qslot-key">${key}</span>
              <span class="qslot-empty-label">+</span>
            </div>`;
          }
          const userUri = userIconUriFor(s);
          const pngUri = userUri || pixelUriFor(s.aliasOriginal) || defaultIconUri;
          const iconHtml = pngUri
            ? `<img class="skill-icon-img${userUri ? ' user-icon' : ''}" src="${pngUri}" alt="${escapeHtml(s.aliasOriginal)}" />`
            : `<div class="skill-icon">${pickIcon(s)}</div>`;
          return `<button class="qslot filled"
              draggable="true"
              data-slot="${i}"
              data-key="${key}"
              data-name="${escapeHtml(s.aliasOriginal)}"
              data-file="${escapeHtml(s.file)}"
              title="/${escapeHtml(s.aliasOriginal)} — Key ${key}">
            <span class="qslot-key">${key}</span>
            ${iconHtml}
            <span class="qslot-label">${escapeHtml(s.label)}</span>
          </button>`;
        }).join('')}
      </div>
    </section>`;

  const recentSection = recents.length
    ? `<section class="group recent-group">
        <header>
          <span class="group-icon">⏱</span>
          <h3>${t('section.recent')}</h3>
          <span class="sub">(top ${recents.length})</span>
          <span class="group-line"></span>
        </header>
        <div class="grid">${recents.map(renderCardCompact).join('')}</div>
      </section>`
    : '';

  // Hidden skills section (only visible in edit mode)
  const hiddenSkills = enriched.filter((s) => s.hidden);
  const hiddenSection = hiddenSkills.length
    ? `<section class="group hidden-group">
        <header>
          <span class="group-icon">👻</span>
          <h3>${t('section.hidden')}</h3>
          <span class="sub">(${hiddenSkills.length})</span>
          <span class="group-line"></span>
        </header>
        <div class="grid">${hiddenSkills
          .map((s) => {
            const userUri = userIconUriFor(s);
            const pngUri = userUri || pixelUriFor(s.name) || defaultIconUri;
            const iconHtml = pngUri
              ? `<img class="skill-icon-img${userUri ? ' user-icon' : ''}" src="${pngUri}" alt="${escapeHtml(s.name)}" />`
              : `<div class="skill-icon">${pickIcon(s)}</div>`;
            return `
              <button class="skill ghost"
                data-name="${escapeHtml(s.aliasOriginal)}"
                data-file="${escapeHtml(s.file)}"
                data-alias="${escapeHtml(s.label)}"
                data-note="${escapeHtml(s.note)}"
                data-hidden="1">
                <span class="edit-btn" title="${t('card.edit')}">✎</span>
                ${iconHtml}
                <div class="skill-name">${escapeHtml(s.label)}</div>
              </button>`;
          })
          .join('')}</div>
      </section>`
    : '';

  const csp = webview.cspSource;
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${csp} https: data:; style-src ${csp} 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com data:; script-src 'unsafe-inline'; connect-src 'none';" />
<link href="https://fonts.googleapis.com/css2?family=Press+Start+2P&family=DotGothic16&family=Noto+Sans+KR:wght@400;700;900&family=Noto+Sans+SC:wght@400;700;900&display=swap" rel="stylesheet" />
<style>
  :root, body[data-theme="dark"] {
    --bg: #0e1018;
    --bg-2: #161a26;
    --fg: #e4e7ed;
    --muted: #b8c2d6;
    --frame: #5a6273;
    --frame-strong: #2c3140;
    --tile-bg: #1f2533;
    --tile-bg-2: #161a26;
    --hover: rgba(125, 211, 252, 0.08);
    --accent: #7dd3fc;
    --accent-2: #f59e0b;
    --good: #22c55e;
    --bad: #ef4444;
    --magenta: #c084fc;
    --dot-grid: rgba(125, 211, 252, 0.06);
    --vignette: rgba(0, 0, 0, 0.5);
  }
  body[data-theme="retro"] {
    --bg: #1a0f08;
    --bg-2: #2a1810;
    --fg: #ffb454;
    --muted: #d4a366;
    --frame: #8b5a2b;
    --frame-strong: #4a2c14;
    --tile-bg: #2e1b0f;
    --tile-bg-2: #1f1308;
    --hover: rgba(255, 180, 84, 0.10);
    --accent: #ffb454;
    --accent-2: #ffe066;
    --good: #d4a017;
    --bad: #d4421c;
    --magenta: #d68c4f;
    --dot-grid: rgba(255, 180, 84, 0.07);
    --vignette: rgba(0, 0, 0, 0.65);
  }
  body[data-theme="lcd"] {
    --bg: #0f380f;
    --bg-2: #306230;
    --fg: #9bbc0f;
    --muted: #7ba328;
    --frame: #467246;
    --frame-strong: #1a3a1a;
    --tile-bg: #1c4a1c;
    --tile-bg-2: #133513;
    --hover: rgba(155, 188, 15, 0.10);
    --accent: #9bbc0f;
    --accent-2: #c8d83c;
    --good: #9bbc0f;
    --bad: #b04018;
    --magenta: #6f9420;
    --dot-grid: rgba(155, 188, 15, 0.08);
    --vignette: rgba(0, 0, 0, 0.45);
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 14px;
    font-family: 'DotGothic16', 'Noto Sans KR', 'Noto Sans SC', 'Press Start 2P', 'JetBrains Mono', 'SF Mono', 'Menlo', 'Consolas', monospace;
    color: var(--fg);
    background:
      /* vignette */
      radial-gradient(ellipse at center, transparent 0%, transparent 60%, var(--vignette) 100%),
      /* dot grid */
      radial-gradient(circle, var(--dot-grid) 1px, transparent 1px) 0 0/16px 16px,
      var(--bg);
    background-attachment: fixed;
    font-size: 12px;
    image-rendering: pixelated;
    -webkit-font-smoothing: none;
    font-smoothing: never;
    text-rendering: geometricPrecision;
    overflow-x: hidden;
    position: relative;
  }
  /* Hangul/Hanzi readability fix: DotGothic16 and Press Start 2P have no
     Korean/Chinese glyphs, so ko/zh text was silently falling back to a
     generic system monospace — and inherited the pixel font's disabled
     antialiasing, making it look thin and washed out. Noto Sans KR/SC
     (added to the font stack above) render Hangul/Hanzi properly, but need
     real antialiasing to look bold and legible at small UI sizes. Latin
     (en) and Japanese (ja, where DotGothic16 genuinely applies) keep the
     original hard-edged pixel look untouched. */
  body[data-locale="ko"], body[data-locale="zh"] {
    -webkit-font-smoothing: antialiased;
    font-smoothing: auto;
    text-rendering: optimizeLegibility;
  }
  /* CRT scanlines (subtle) */
  body::before {
    content: '';
    position: fixed;
    inset: 0;
    pointer-events: none;
    z-index: 999;
    background: repeating-linear-gradient(
      to bottom,
      transparent 0px,
      transparent 2px,
      rgba(0, 0, 0, 0.10) 3px,
      rgba(0, 0, 0, 0.10) 3px
    );
    opacity: 0.35;
    mix-blend-mode: multiply;
  }
  body.no-scanlines::before { display: none; }
  /* CRT corner curvature */
  body::after {
    content: '';
    position: fixed;
    inset: 0;
    pointer-events: none;
    z-index: 998;
    background: radial-gradient(ellipse at center, transparent 70%, rgba(0,0,0,0.35) 100%);
  }
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    align-items: center;
    margin-bottom: 16px;
    padding: 4px 8px;
    border: 3px solid var(--accent);
    border-radius: 0;
    background: var(--tile-bg-2);
    box-shadow:
      inset 0 0 0 1px #000,
      0 0 0 1px var(--frame-strong),
      0 4px 0 0 rgba(0, 0, 0, 0.4);
    clip-path: polygon(
      0 6px, 6px 0,
      calc(100% - 6px) 0, 100% 6px,
      100% calc(100% - 6px), calc(100% - 6px) 100%,
      6px 100%, 0 calc(100% - 6px)
    );
  }
  .sound-toggle, .scanlines-toggle {
    all: unset;
    cursor: pointer;
    width: 24px; height: 24px;
    border: 2px solid var(--frame);
    background: var(--tile-bg);
    color: var(--accent);
    font-size: 12px;
    text-align: center;
    line-height: 20px;
    transition: all 0.1s;
    flex-shrink: 0;
  }
  .sound-toggle:hover, .scanlines-toggle:hover {
    border-color: var(--accent-2);
    color: var(--accent-2);
  }
  .sound-toggle.off, .scanlines-toggle.off {
    color: var(--muted);
    border-color: var(--frame-strong);
  }
  .toolbar::before { content: '🔍'; font-size: 14px; padding-left: 2px; }
  .toolbar-search {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: 999 1 160px;
    min-width: 0;
  }
  .toolbar-buttons {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: 0 1 auto;
    flex-wrap: wrap;
  }
  .bracket-l, .bracket-r { color: var(--accent); font-weight: 700; user-select: none; }
  .search {
    flex: 1;
    padding: 6px 4px;
    background: transparent;
    color: var(--fg);
    border: none;
    outline: none;
    font-size: 13px;
    font-weight: 600;
    font-family: inherit;
  }
  .search::placeholder { color: var(--muted); letter-spacing: 1px; font-weight: 500; }
  .group { margin-bottom: 18px; }
  .group header {
    display: flex; align-items: center; gap: 8px; margin-bottom: 10px;
  }
  .group .group-icon { font-size: 16px; }
  .group h3 {
    margin: 0;
    font-size: 13px;
    font-weight: 700;
    letter-spacing: 1px;
    color: var(--accent);
    text-shadow: 0 0 8px rgba(125, 211, 252, 0.65);
  }
  .group .sub { color: var(--muted); font-size: 12px; font-weight: 700; letter-spacing: 0.3px; }
  .group .group-line {
    flex: 1; height: 1px;
    background: linear-gradient(to right, var(--frame) 0%, var(--frame) 70%, transparent 100%);
    margin-left: 4px;
  }
  .hidden-group { opacity: 0.6; }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(86px, 1fr));
    gap: 8px;
  }
  /* card entrance animation */
  @keyframes card-in {
    0% { opacity: 0; transform: translateY(8px); }
    100% { opacity: 1; transform: translateY(0); }
  }
  @keyframes shake {
    0%, 100% { transform: translate(0, 0); }
    20% { transform: translate(-2px, 1px); }
    40% { transform: translate(2px, -1px); }
    60% { transform: translate(-1px, 2px); }
    80% { transform: translate(1px, -2px); }
  }
  @keyframes sparkle {
    0% { opacity: 0; transform: scale(0); }
    50% { opacity: 1; transform: scale(1); }
    100% { opacity: 0; transform: scale(0.5); }
  }
  /* Click ripple — expanding pixel ring */
  @keyframes ripple {
    0% { transform: translate(-50%, -50%) scale(0.3); opacity: 0.7; }
    100% { transform: translate(-50%, -50%) scale(2.2); opacity: 0; }
  }
  .ripple {
    position: absolute;
    width: 60px; height: 60px;
    border: 2px solid var(--accent);
    border-radius: 0;
    pointer-events: none;
    animation: ripple 0.5s ease-out forwards;
    z-index: 6;
    clip-path: polygon(0 6px, 6px 0, calc(100% - 6px) 0, 100% 6px, 100% calc(100% - 6px), calc(100% - 6px) 100%, 6px 100%, 0 calc(100% - 6px));
  }
  /* Hover sparkle particles — short-lived */
  @keyframes particle {
    0% { opacity: 0; transform: translate(0, 0) scale(0.4); }
    20% { opacity: 1; }
    100% { opacity: 0; transform: translate(var(--dx), var(--dy)) scale(1.1); }
  }
  .particle {
    position: absolute;
    color: var(--accent);
    font-size: 10px;
    pointer-events: none;
    animation: particle 0.55s ease-out forwards;
    text-shadow: 0 0 4px var(--accent-2);
    z-index: 7;
  }
  /* Quick Bar slot pulse on register/swap */
  @keyframes slot-pulse {
    0% { box-shadow: 0 0 0 0 rgba(125, 211, 252, 0.0), inset 0 0 0 0 rgba(125, 211, 252, 0); }
    30% { box-shadow: 0 0 16px 4px rgba(125, 211, 252, 0.6), inset 0 0 12px rgba(125, 211, 252, 0.4); }
    100% { box-shadow: 0 0 0 0 rgba(125, 211, 252, 0), inset 0 0 0 0 rgba(125, 211, 252, 0); }
  }
  .qslot.pulsed { animation: slot-pulse 0.55s ease-out; }
  /* Achievement unlock screen flash */
  @keyframes achv-flash {
    0% { opacity: 0; }
    20% { opacity: 0.5; }
    100% { opacity: 0; }
  }
  .achv-flash {
    position: fixed; inset: 0;
    background: radial-gradient(ellipse at center, rgba(245, 158, 11, 0.6), transparent 60%);
    pointer-events: none;
    animation: achv-flash 0.7s ease-out forwards;
    z-index: 999;
  }
  .skill {
    all: unset;
    cursor: pointer;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    padding: 10px 4px 20px;
    border: 3px solid var(--frame);
    background: linear-gradient(180deg, var(--tile-bg) 0%, var(--tile-bg-2) 100%);
    box-shadow:
      inset 0 0 0 1px rgba(255, 255, 255, 0.04),
      inset 2px 2px 0 0 rgba(255, 255, 255, 0.05),
      inset -2px -2px 0 0 rgba(0, 0, 0, 0.4),
      0 3px 0 0 var(--frame-strong);
    transition: transform 0.08s, border-color 0.12s;
    text-align: center;
    position: relative;
    /* 8-bit chamfer corners */
    clip-path: polygon(
      0 5px, 5px 0,
      calc(100% - 5px) 0, 100% 5px,
      100% calc(100% - 5px), calc(100% - 5px) 100%,
      5px 100%, 0 calc(100% - 5px)
    );
    animation: card-in 0.3s ease-out backwards;
  }
  .skill:nth-child(1) { animation-delay: 0.02s; }
  .skill:nth-child(2) { animation-delay: 0.04s; }
  .skill:nth-child(3) { animation-delay: 0.06s; }
  .skill:nth-child(4) { animation-delay: 0.08s; }
  .skill:nth-child(5) { animation-delay: 0.10s; }
  .skill:nth-child(6) { animation-delay: 0.12s; }
  .skill:nth-child(n+7) { animation-delay: 0.14s; }
  .skill:hover {
    border-color: var(--accent);
    transform: translateY(-2px);
    box-shadow:
      inset 0 0 0 1px rgba(125, 211, 252, 0.18),
      inset 2px 2px 0 0 rgba(125, 211, 252, 0.1),
      inset -2px -2px 0 0 rgba(0, 0, 0, 0.4),
      0 5px 0 0 var(--frame-strong),
      0 0 16px rgba(125, 211, 252, 0.4);
    z-index: 5;
  }
  .skill:active { transform: translateY(1px); }
  .skill.copied {
    border-color: var(--good);
    animation: shake 0.3s;
    box-shadow:
      0 3px 0 0 #14532d,
      0 0 24px rgba(34, 197, 94, 0.6),
      inset 0 0 12px rgba(34, 197, 94, 0.2);
  }
  /* sparkle on hover */
  .skill::before {
    content: '✦';
    position: absolute;
    color: var(--accent);
    font-size: 12px;
    top: 8px;
    right: 32px;
    opacity: 0;
    pointer-events: none;
    text-shadow: 0 0 4px var(--accent);
  }
  .skill:hover::before {
    animation: sparkle 0.6s ease-out;
  }
  .skill.ghost { opacity: 0.75; filter: grayscale(0.3); }
  .skill-icon { font-size: 32px; line-height: 1; filter: drop-shadow(0 1px 0 rgba(0,0,0,0.5)); }
  .skill-icon-img {
    width: 40px; height: 40px;
    image-rendering: pixelated; image-rendering: crisp-edges;
    filter: drop-shadow(0 1px 0 rgba(0,0,0,0.6));
  }
  .skill-name {
    font-size: 12px; font-weight: 700; color: var(--fg);
    word-break: break-word; overflow: hidden;
    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
    letter-spacing: 0.2px;
  }
  .skill-original { font-size: 11px; color: var(--muted); margin-top: -3px; font-weight: 700; letter-spacing: 0.2px; }
  .stars {
    position: absolute;
    bottom: 5px;
    left: 0;
    right: 0;
    text-align: center;
    font-size: 10px;
    letter-spacing: 1px;
    line-height: 1;
    user-select: none;
    text-shadow: 0 0 4px currentColor;
    pointer-events: none;
  }
  .stars.lv0 { color: var(--frame); text-shadow: none; }
  .stars.lv1 { color: #94a3b8; }
  .stars.lv2 { color: var(--good); }
  .stars.lv3 { color: var(--accent); }
  .stars.lv4 { color: var(--magenta); }
  .stars.lv5 { color: var(--accent-2); }
  /* Token usage label — accumulated total tokens for this skill across
     ~/.claude/projects/*.jsonl. When token tracking is on, EVERY card
     gets the same extra bottom padding so heights stay uniform across
     the grid (prevents visible jitter when toggling modes). When tracking
     is off, the v0.39 card layout is untouched. */
  .skill-tokens {
    position: absolute;
    bottom: 4px;
    left: 0;
    right: 0;
    text-align: center;
    font-size: 10px;
    color: var(--muted);
    letter-spacing: 0.5px;
    line-height: 1;
    pointer-events: none;
    user-select: none;
  }
  body[data-tokens-on="1"] .skill { padding-bottom: 30px; }
  body[data-tokens-on="1"] .skill .stars { bottom: 18px; }

  /* Buddy yard — pixel diorama above the Quick Bar where every class the
     user has ever invoked idles and walks. Inline on wide panels (≥400px),
     collapses to a "View buddies" button + modal on narrow ones. */
  .buddy-yard-wrap {
    container-type: inline-size;
    margin: 6px 0 10px;
    text-align: center;
  }
  .buddy-yard {
    position: relative;
    min-width: 400px;
    max-width: 600px;
    height: 108px;
    margin: 0 auto;
    overflow: hidden;
    border: 2px solid var(--frame);
    background:
      radial-gradient(circle at 12% 78%, rgba(34,197,94,0.35) 1.5px, transparent 2px) 0 0/22px 22px,
      radial-gradient(circle at 60% 84%, rgba(34,197,94,0.25) 1.5px, transparent 2px) 8px 4px/26px 26px,
      linear-gradient(to bottom,
        var(--bg) 0%,
        rgba(99,102,241,0.18) 35%,
        rgba(132,90,52,0.55) 62%,
        rgba(91,62,38,0.85) 100%);
    cursor: default;
    image-rendering: pixelated;
  }
  /* When assets/buddy-yard-bg.png is present, swap to that image (cover) */
  .buddy-yard.has-bg {
    background: var(--yard-bg-url) center / cover no-repeat #87ceeb;
  }
  .yard-buddy {
    position: absolute;
    bottom: 6px;
    width: 28px;
    height: 28px;
    z-index: 2; /* above the tier-4 flame aura (z-index 1) */
    image-rendering: pixelated;
    transform-origin: 50% 100%;
    cursor: pointer;
    /* Buddies cluster on the RIGHT side of the yard. The active fighter
       reposition leftward (next to the monster) when fighting starts —
       the position transition makes the move read as "running over". */
    right: calc(8px + var(--idx) * 22px);
    left: auto;
    animation: yard-walk 3.4s ease-in-out infinite;
    animation-delay: var(--delay, 0s);
    transition: filter 0.12s, right 0.55s cubic-bezier(.4,0,.2,1), left 0.55s cubic-bezier(.4,0,.2,1);
    will-change: transform, left, right;
  }
  .yard-buddy:hover { filter: drop-shadow(0 0 4px var(--accent)); }
  .yard-buddy.big { width: 48px; height: 48px; bottom: 12px; }
  /* Idle walk — translateX (left/right) + translateY (bob/hop) + slight
     rotation for liveliness. Each buddy carries its own --delay so the
     yard never looks synchronised. Mid-cycle scaleX flip turns them
     around so they appear to walk back. */
  @keyframes yard-walk {
    0%   { transform: translate(-12px, 0) rotate(-2deg); }
    20%  { transform: translate(-6px, -3px) rotate(2deg); }
    40%  { transform: translate(6px, 0) rotate(-1deg); }
    48%  { transform: translate(12px, -2px) rotate(1deg); }
    50%  { transform: translate(12px, -2px) rotate(1deg) scaleX(-1); }
    60%  { transform: translate(6px, 0) rotate(-1deg) scaleX(-1); }
    78%  { transform: translate(-6px, -3px) rotate(2deg) scaleX(-1); }
    98%  { transform: translate(-12px, 0) rotate(-2deg) scaleX(-1); }
    100% { transform: translate(-12px, 0) rotate(-2deg); }
  }
  .yard-empty {
    text-align: center;
    padding: 32px 12px;
    color: var(--muted);
    font-size: 12px;
    letter-spacing: 0.4px;
    font-weight: 600;
  }
  .buddy-yard-btn {
    display: none;
    align-items: center;
    gap: 6px;
    background: var(--frame-strong);
    color: var(--accent);
    border: 2px solid var(--accent);
    padding: 6px 12px;
    font-family: inherit;
    font-size: 12px;
    font-weight: 700;
    cursor: pointer;
    letter-spacing: 0.4px;
  }
  .buddy-yard-btn:hover { background: var(--accent); color: var(--bg); }
  /* Narrow panel: hide inline yard, show button instead */
  @container (max-width: 419px) {
    .buddy-yard { display: none; }
    .buddy-yard-btn { display: inline-flex; }
  }
  .buddy-yard-modal-inner {
    width: 100%;
    max-width: none;
    min-width: 0;
    height: 200px;
    margin: 4px 0 12px;
  }

  /* Per-buddy info modal */
  .buddy-info-modal { width: 320px; }
  .buddy-info-hero {
    display: flex;
    gap: 14px;
    align-items: center;
    margin-bottom: 14px;
  }
  .buddy-info-hero img {
    width: 64px;
    height: 64px;
    image-rendering: pixelated;
    filter: drop-shadow(0 2px 0 rgba(0, 0, 0, 0.5));
  }
  .buddy-info-headline { flex: 1; min-width: 0; }
  .buddy-info-headline h4 { margin: 0 0 4px 0; color: var(--accent-2); font-size: 14px; }
  .buddy-info-role { font-size: 11px; color: var(--accent); letter-spacing: 0.4px; }
  .buddy-info-current {
    display: inline-block;
    margin-top: 6px;
    font-size: 10px;
    padding: 2px 6px;
    border: 1px solid var(--good);
    color: var(--good);
    letter-spacing: 0.4px;
  }
  .buddy-info-rows {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 6px 12px;
    margin: 0 0 12px 0;
    padding: 10px;
    background: var(--frame-strong);
    border: 1px solid var(--frame);
    font-size: 11px;
  }
  .buddy-info-rows dt { color: var(--muted); letter-spacing: 0.3px; }
  .buddy-info-rows dd { margin: 0; color: var(--fg); word-break: break-word; }
  .buddy-info-triggers { font-family: 'JetBrains Mono', 'SF Mono', 'Menlo', monospace; font-size: 10px; }

  /* Monster — visible only during fighting state. The buddies "fight" it
     with their existing yard-walk animation; on completion it fades and
     ✓! bubbles spawn above the buddies. */
  .yard-monster {
    position: absolute;
    /* Monster lives on the LEFT now — the buddies are clustered on
       the right and the active fighter dashes leftward to attack. */
    left: 12%;
    bottom: 6px;
    width: 36px;
    height: 36px;
    /* Classic invader red. Stays readable on every theme background. */
    color: #ef4444;
    opacity: 0;
    transform: translateY(6px) scale(0.8);
    transition: opacity 0.4s ease, transform 0.4s ease;
    image-rendering: pixelated;
    pointer-events: none;
    filter: drop-shadow(0 0 4px rgba(239, 68, 68, 0.65));
  }
  .buddy-yard.fighting .yard-monster {
    opacity: 1;
    transform: translateY(0) scale(1);
    animation: monster-shake 0.45s ease-in-out infinite;
  }
  .buddy-yard.completed .yard-monster {
    opacity: 0;
    transform: translateY(-12px) scale(0.6);
  }
  @keyframes monster-shake {
    0%, 100% { transform: translate(0, 0); }
    25%      { transform: translate(-2px, -1px); }
    75%      { transform: translate(2px, 1px); }
  }
  /* Fighting state — full side-scroller energy. The vignette darkens the
     scene; buddies cycle through wind-up → lunge → impact → recoil → reset
     with a slight rotation so the action reads even at 28px sprite size.
     Damage numbers spawn dynamically (see startYardDamage in webview JS). */
  .buddy-yard.fighting::after {
    content: '';
    position: absolute;
    inset: 0;
    background:
      radial-gradient(ellipse at right, rgba(244, 114, 182, 0.22), transparent 65%),
      linear-gradient(to bottom, rgba(0, 0, 0, 0.18) 0%, transparent 30%);
    pointer-events: none;
  }
  /* Default fighting behavior: cheer in place. The active fighter (the
     class matching the current task) overrides this with a real strike. */
  .buddy-yard.fighting .yard-buddy {
    animation: yard-cheer 0.9s ease-in-out infinite;
    animation-delay: var(--delay, 0s);
  }
  @keyframes yard-cheer {
    0%, 100% { transform: translateY(0); }
    50%      { transform: translateY(-5px) scale(1.05); }
  }
  /* Active fighter: rushes from the right cluster to the monster's side
     (left: 18% — just to the monster's right). Then plays a tight strike
     loop until the task ends. */
  .buddy-yard.fighting .yard-buddy.active-fighter {
    right: auto !important;
    left: calc(12% + 38px);
    animation: yard-strike 0.65s ease-in-out infinite;
    z-index: 3;
  }
  @keyframes yard-strike {
    0%   { transform: translate(0, 0) rotate(0deg); }
    18%  { transform: translate(8px, -2px) rotate(8deg); }            /* wind-up: lean back */
    42%  { transform: translate(-12px, -4px) rotate(-18deg) scale(1.15); }  /* lunge */
    52%  { transform: translate(-16px, -1px) rotate(-24deg) scale(1.22); }  /* impact */
    66%  { transform: translate(-6px, 0) rotate(-8deg) scale(1.05); }      /* recoil */
    100% { transform: translate(0, 0) rotate(0deg); }
  }
  /* Per-class strike motions. The .active-fighter base rule sets position +
     a default yard-strike; these override the body animation per archetype.
     Ranged archetypes (cast/throw) also hang back from the monster. */
  .buddy-yard.fighting .yard-buddy.active-fighter.strike-lunge   { animation: strike-lunge 0.6s ease-in-out infinite; }
  .buddy-yard.fighting .yard-buddy.active-fighter.strike-stomp   { animation: strike-stomp 0.72s ease-in-out infinite; }
  .buddy-yard.fighting .yard-buddy.active-fighter.strike-jab     { animation: strike-jab 0.42s ease-in-out infinite; }
  .buddy-yard.fighting .yard-buddy.active-fighter.strike-channel { animation: strike-channel 1s ease-in-out infinite; }
  .buddy-yard.fighting .yard-buddy.active-fighter.strike-cast    { left: calc(12% + 82px); animation: strike-cast 0.8s ease-in-out infinite; }
  .buddy-yard.fighting .yard-buddy.active-fighter.strike-throw   { left: calc(12% + 82px); animation: strike-throw 0.5s ease-in-out infinite; }
  @keyframes strike-lunge {
    0%   { transform: translate(0,0) rotate(0deg); }
    18%  { transform: translate(8px,-2px) rotate(8deg); }
    42%  { transform: translate(-12px,-4px) rotate(-18deg) scale(1.15); }
    52%  { transform: translate(-16px,-1px) rotate(-24deg) scale(1.22); }
    66%  { transform: translate(-6px,0) rotate(-8deg) scale(1.05); }
    100% { transform: translate(0,0) rotate(0deg); }
  }
  @keyframes strike-stomp {
    0%   { transform: translate(0,0) rotate(0deg); }
    30%  { transform: translate(-4px,-14px) rotate(-6deg) scale(1.1); }   /* leap up */
    46%  { transform: translate(-8px,-16px) rotate(-8deg) scale(1.12); }  /* apex */
    60%  { transform: translate(-8px,2px) rotate(4deg) scale(1.2); }      /* slam down */
    74%  { transform: translate(-4px,0) rotate(0deg) scale(1.02); }
    100% { transform: translate(0,0) rotate(0deg); }
  }
  @keyframes strike-jab {
    0%   { transform: translate(0,0); }
    25%  { transform: translate(-8px,0) scale(1.08); }
    50%  { transform: translate(-1px,0); }
    75%  { transform: translate(-8px,0) scale(1.08); }
    100% { transform: translate(0,0); }
  }
  @keyframes strike-cast {
    0%   { transform: translate(0,0) rotate(0deg); }
    30%  { transform: translate(6px,-2px) rotate(6deg); }                 /* wind back */
    55%  { transform: translate(2px,-6px) rotate(-4deg) scale(1.12); }    /* rise + release */
    70%  { transform: translate(0,-3px) rotate(0deg) scale(1.05); }
    100% { transform: translate(0,0) rotate(0deg); }
  }
  @keyframes strike-throw {
    0%   { transform: translate(0,0) rotate(0deg); }
    30%  { transform: translate(7px,-1px) rotate(10deg); }                /* cock back */
    50%  { transform: translate(-6px,-2px) rotate(-14deg) scale(1.1); }   /* whip forward */
    70%  { transform: translate(-2px,0) rotate(-4deg); }
    100% { transform: translate(0,0) rotate(0deg); }
  }
  @keyframes strike-channel {
    0%   { transform: translate(0,0) scale(1) rotate(0deg); }
    50%  { transform: translate(0,-6px) scale(1.12) rotate(4deg); }       /* float + pulse */
    100% { transform: translate(0,0) scale(1) rotate(0deg); }
  }
  /* Crit burst — a ring of the class glyph erupts from the monster on the
     ~18% crit ticks (spawned by spawnCritBurst in the webview JS). */
  .yard-attack.burst {
    font-size: 16px;
    animation: attack-burst 0.55s ease-out forwards;
  }
  @keyframes attack-burst {
    0%   { opacity: 0; transform: translate(-50%, -50%) scale(0.3); }
    35%  { opacity: 1; transform: translate(-50%, -50%) scale(1.5); }
    100% { opacity: 0; transform: translate(calc(-50% + var(--bx, 0px)), calc(-50% + var(--by, 0px))) scale(0.7); }
  }
  /* --- Combat flair (Phase 2): shockwave, flash, sparks, crit shake,
     monster HP bar, victory confetti. All spawned by the webview JS while
     .fighting is active (which is itself gated by the buddy-actions toggle). */
  .yard-shock {
    position: absolute; width: 10px; height: 10px; margin: -5px 0 0 -5px;
    border: 2px solid #fff; border-radius: 50%;
    pointer-events: none; opacity: 0; z-index: 4;
    animation: yard-shock 0.4s ease-out forwards;
  }
  @keyframes yard-shock {
    0%   { opacity: 0.9; transform: scale(0.3); }
    100% { opacity: 0; transform: scale(3.4); }
  }
  .yard-flash {
    position: absolute; width: 24px; height: 24px; margin: -12px 0 0 -12px;
    border-radius: 50%;
    background: radial-gradient(circle, #fff 0%, rgba(255,255,255,0.55) 40%, transparent 70%);
    pointer-events: none; z-index: 4;
    animation: yard-flash 0.22s ease-out forwards;
  }
  @keyframes yard-flash {
    0%   { opacity: 0.95; transform: scale(0.5); }
    100% { opacity: 0; transform: scale(1.6); }
  }
  .yard-spark {
    position: absolute; width: 3px; height: 3px; margin: -1.5px 0 0 -1.5px;
    background: #fde68a; box-shadow: 0 0 4px #f59e0b;
    pointer-events: none; z-index: 5;
    animation: yard-spark 0.42s ease-out forwards;
  }
  @keyframes yard-spark {
    0%   { opacity: 1; transform: translate(0, 0) scale(1); }
    100% { opacity: 0; transform: translate(var(--sx, 0px), var(--sy, 0px)) scale(0.3); }
  }
  .buddy-yard.crit-shake { animation: yard-crit-shake 0.3s ease-in-out; }
  @keyframes yard-crit-shake {
    0%, 100% { transform: translate(0, 0); }
    20% { transform: translate(-2px, 1px); }
    40% { transform: translate(2px, -1px); }
    60% { transform: translate(-2px, -1px); }
    80% { transform: translate(2px, 1px); }
  }
  .yard-crit-label {
    position: absolute; transform: translate(-50%, -50%);
    font-family: 'Press Start 2P', monospace; font-size: 10px; font-weight: 700;
    color: #fda4af; text-shadow: 0 0 6px #f43f5e, 1px 1px 0 #000, -1px -1px 0 #000;
    pointer-events: none; z-index: 6;
    animation: crit-label 0.7s ease-out forwards;
  }
  @keyframes crit-label {
    0%   { opacity: 0; transform: translate(-50%, -40%) scale(0.4); }
    25%  { opacity: 1; transform: translate(-50%, -62%) scale(1.35); }
    100% { opacity: 0; transform: translate(-50%, -95%) scale(1); }
  }
  .yard-monster-hp {
    position: absolute; height: 4px; width: 40px; margin-left: -20px;
    border: 1px solid #000; background: #3f1d1d;
    opacity: 0; transition: opacity 0.3s; z-index: 4; pointer-events: none;
  }
  .buddy-yard.fighting .yard-monster-hp { opacity: 1; }
  .yard-monster-hp > i {
    display: block; height: 100%;
    background: linear-gradient(to right, #ef4444, #f59e0b);
    transition: width 0.35s ease-out;
  }
  .yard-confetti {
    position: absolute; font-size: 14px; pointer-events: none; z-index: 6;
    animation: confetti 0.9s ease-out forwards;
  }
  @keyframes confetti {
    0%   { opacity: 0; transform: translate(-50%, -50%) scale(0.3) rotate(0deg); }
    25%  { opacity: 1; }
    100% { opacity: 0; transform: translate(calc(-50% + var(--cx, 0px)), calc(-50% + var(--cy, 0px))) scale(1.1) rotate(var(--cr, 180deg)); }
  }
  .buddy-yard.completed { animation: yard-victory-flash 0.5s ease-out; }
  @keyframes yard-victory-flash {
    0%   { filter: brightness(1); }
    30%  { filter: brightness(1.6); }
    100% { filter: brightness(1); }
  }
  /* Current-model label — bigger text under the yard, colored by power tier. */
  .yard-model {
    margin-top: 6px;
    text-align: center;
    font-size: 13px;
    font-weight: 700;
    letter-spacing: 0.5px;
    color: var(--muted);
    opacity: 0;
    max-height: 0;
    overflow: hidden;
    white-space: nowrap;
    text-shadow: 0 0 5px currentColor;
    transition: opacity 0.25s ease, max-height 0.25s ease;
  }
  .yard-model.show { opacity: 1; max-height: 26px; }
  .yard-model[data-model-tier="1"] { color: #cbd5e1; }
  .yard-model[data-model-tier="2"] { color: #60a5fa; }
  .yard-model[data-model-tier="3"] { color: #fbbf24; }
  .yard-model[data-model-tier="4"] {
    color: #fef3c7;
    animation: model-legend 1.6s ease-in-out infinite;
  }
  @keyframes model-legend {
    0%, 100% { text-shadow: 0 0 8px #f59e0b, 0 0 3px #fff; }
    50%      { text-shadow: 0 0 16px #fbbf24, 0 0 8px #fde68a, 0 0 3px #fff; }
  }
  /* Tier-4 yard ambience — the whole diorama radiates a golden inner glow,
     as if the buddies' combined aura lights the scene. */
  .buddy-yard[data-model-tier="4"] {
    border-color: #f59e0b;
    animation: yard-legend-glow 2.2s ease-in-out infinite;
  }
  @keyframes yard-legend-glow {
    0%, 100% { box-shadow: inset 0 0 18px rgba(251, 191, 36, 0.18), 0 0 8px rgba(245, 158, 11, 0.35); }
    50%      { box-shadow: inset 0 0 30px rgba(251, 191, 36, 0.32), 0 0 14px rgba(245, 158, 11, 0.55); }
  }
  /* Model power aura — a Super-Saiyan-style glow hugging each buddy sprite,
     brighter + whiter-cored as the model tier climbs. The static drop-shadow
     (works on <img>, coexists with combat transforms) is the always-on base;
     idle buddies additionally pulse it for an energy-radiating feel. */
  .buddy-yard[data-model-tier="1"] .yard-buddy { filter: drop-shadow(0 0 2px rgba(203,213,225,0.5)); }
  .buddy-yard[data-model-tier="2"] .yard-buddy { filter: drop-shadow(0 0 4px rgba(96,165,250,0.85)); }
  .buddy-yard[data-model-tier="3"] .yard-buddy { filter: drop-shadow(0 0 6px rgba(251,191,36,0.95)) drop-shadow(0 0 3px rgba(245,158,11,0.7)); }
  .buddy-yard[data-model-tier="4"] .yard-buddy { filter: drop-shadow(0 0 12px rgba(253,224,71,1)) drop-shadow(0 0 6px rgba(249,115,22,0.9)) drop-shadow(0 0 2px #fff) brightness(1.12); }
  /* Fighting at tier 4: the aura crackles — irregular white-hot flashes
     (steps() so it flickers like unstable energy, not a smooth pulse). */
  .buddy-yard[data-model-tier="4"].fighting .yard-buddy {
    animation: yard-cheer 0.9s ease-in-out infinite, aura-crackle 0.9s steps(3, jump-none) infinite;
    animation-delay: var(--delay, 0s), 0s;
  }
  @keyframes aura-crackle {
    0%, 100% { filter: drop-shadow(0 0 10px rgba(253,224,71,0.95)) drop-shadow(0 0 4px #fff) brightness(1.08); }
    50%      { filter: drop-shadow(0 0 18px rgba(253,224,71,1)) drop-shadow(0 0 9px #fde68a) drop-shadow(0 0 3px #fff) brightness(1.3); }
  }
  /* Tier-4 combat particles (spawned by spawnLegendAura in webview JS):
     golden ki motes rising off the buddies + blue-white lightning arcs
     snapping around them. */
  .yard-ki {
    position: absolute; width: 4px; height: 4px; margin: -2px 0 0 -2px;
    background: #fde68a; box-shadow: 0 0 6px #f59e0b, 0 0 2px #fff;
    border-radius: 50%;
    pointer-events: none; z-index: 5;
    animation: ki-rise 1s ease-out forwards;
  }
  @keyframes ki-rise {
    0%   { opacity: 0; transform: translate(0, 0) scale(0.6); }
    20%  { opacity: 1; }
    100% { opacity: 0; transform: translate(var(--kx, 0px), -26px) scale(1.1); }
  }
  /* SSJ-style flame aura — a jagged golden burst SVG that blooms BEHIND the
     active fighter (z-index 1 < buddy's 2) and licks upward before fading. */
  .yard-flame {
    position: absolute; pointer-events: none; z-index: 1;
    transform: translate(-50%, -56%);
    filter: drop-shadow(0 0 6px rgba(245, 158, 11, 0.8));
    animation: flame-burst 0.95s ease-out forwards;
  }
  @keyframes flame-burst {
    0%   { opacity: 0;    transform: translate(-50%, -58%) scale(0.62, 0.5); }
    18%  { opacity: 0.95; transform: translate(-50%, -58%) scale(1.04, 1.0); }
    38%  { opacity: 0.8;  transform: translate(-50%, -59%) scale(0.94, 1.14); }
    58%  { opacity: 0.85; transform: translate(-50%, -60%) scale(1.02, 1.05); }
    78%  { opacity: 0.5;  transform: translate(-50%, -61%) scale(0.92, 1.2); }
    100% { opacity: 0;    transform: translate(-50%, -62%) scale(0.86, 1.34); }
  }
  /* Gohan-style lightning — a jagged polyline SVG that wraps down the
     sprite's body, snapping in and out in 2 steps like arcing electricity. */
  .yard-arc {
    position: absolute; pointer-events: none; z-index: 4;
    transform: translate(-50%, -50%);
    filter: drop-shadow(0 0 4px #3b82f6);
    animation: arc-flicker 0.28s steps(2, jump-none) forwards;
  }
  @keyframes arc-flicker {
    0%   { opacity: 0; }
    30%  { opacity: 1; }
    70%  { opacity: 0.65; }
    100% { opacity: 0; }
  }
  .buddy-yard[data-model-tier="2"]:not(.fighting) .yard-buddy { animation: yard-walk 3.4s ease-in-out infinite, aura-pulse-2 1.1s ease-in-out infinite; animation-delay: var(--delay, 0s), 0s; }
  .buddy-yard[data-model-tier="3"]:not(.fighting) .yard-buddy { animation: yard-walk 3.4s ease-in-out infinite, aura-pulse-3 0.7s ease-in-out infinite; animation-delay: var(--delay, 0s), 0s; }
  .buddy-yard[data-model-tier="4"]:not(.fighting) .yard-buddy { animation: yard-walk 3.4s ease-in-out infinite, aura-pulse-4 0.5s ease-in-out infinite; animation-delay: var(--delay, 0s), 0s; }
  @keyframes aura-pulse-2 { 0%, 100% { filter: drop-shadow(0 0 3px rgba(96,165,250,0.6)); } 50% { filter: drop-shadow(0 0 8px rgba(96,165,250,1)); } }
  @keyframes aura-pulse-3 { 0%, 100% { filter: drop-shadow(0 0 5px rgba(251,191,36,0.75)) drop-shadow(0 0 2px rgba(245,158,11,0.6)); } 50% { filter: drop-shadow(0 0 12px rgba(251,191,36,1)) drop-shadow(0 0 5px rgba(245,158,11,0.95)); } }
  @keyframes aura-pulse-4 { 0%, 100% { filter: drop-shadow(0 0 8px rgba(253,224,71,0.9)) drop-shadow(0 0 3px #fff) brightness(1.05); } 50% { filter: drop-shadow(0 0 18px rgba(253,224,71,1)) drop-shadow(0 0 9px #fde68a) drop-shadow(0 0 4px #93c5fd) brightness(1.2); } }
  /* Floating damage numbers above the monster — spawned on a JS timer
     while fighting is active. */
  .yard-damage {
    position: absolute;
    font-family: 'Press Start 2P', 'JetBrains Mono', monospace;
    font-size: 12px;
    font-weight: 700;
    color: #fef08a;
    text-shadow:
      0 0 4px #f59e0b,
      1px 1px 0 #000,
      -1px -1px 0 #000,
      1px -1px 0 #000,
      -1px 1px 0 #000;
    pointer-events: none;
    user-select: none;
    transform: translate(-50%, 0);
    animation: damage-float 0.95s ease-out forwards;
    z-index: 5;
  }
  .yard-damage.crit { color: #fda4af; font-size: 15px; }
  @keyframes damage-float {
    0%   { opacity: 0; transform: translate(-50%, 4px) scale(0.5); }
    18%  { opacity: 1; transform: translate(-50%, -8px) scale(1.35); }
    35%  { opacity: 1; transform: translate(-50%, -16px) scale(1.05); }
    100% { opacity: 0; transform: translate(-50%, -36px) scale(0.95); }
  }
  /* Class-specific attack glyphs. Three flavors:
       projectile → flies from the fighter to the monster (CSS vars --dx/--dy)
       melee      → flashes right at the monster body
       aura       → spreads multiple glyphs around the monster body */
  .yard-attack {
    position: absolute;
    font-size: 14px;
    pointer-events: none;
    user-select: none;
    transform: translate(-50%, -50%);
    z-index: 4;
    text-shadow: 0 0 6px currentColor;
    will-change: transform, opacity;
  }
  .yard-attack.projectile {
    animation: attack-projectile 0.5s ease-out forwards;
  }
  @keyframes attack-projectile {
    0%   { opacity: 0; transform: translate(-50%, -50%) scale(0.6) rotate(-15deg); }
    20%  { opacity: 1; transform: translate(-50%, -50%) scale(1.2) rotate(20deg); }
    100% { opacity: 0; transform: translate(calc(-50% + var(--dx, 0px)), calc(-50% + var(--dy, 0px))) scale(1.3) rotate(360deg); }
  }
  .yard-attack.melee {
    font-size: 18px;
    animation: attack-melee 0.36s ease-out forwards;
  }
  @keyframes attack-melee {
    0%   { opacity: 0; transform: translate(-50%, -50%) scale(0.4) rotate(-40deg); }
    50%  { opacity: 1; transform: translate(-50%, -50%) scale(1.6) rotate(20deg); }
    100% { opacity: 0; transform: translate(-50%, -50%) scale(1.1) rotate(60deg); }
  }
  .yard-attack.aura {
    font-size: 13px;
    animation: attack-aura 0.5s ease-out forwards;
  }
  @keyframes attack-aura {
    0%   { opacity: 0; transform: translate(-50%, -50%) scale(0.4); }
    35%  { opacity: 1; transform: translate(-50%, -50%) scale(1.3); }
    100% { opacity: 0; transform: translate(-50%, -50%) scale(0.9) translateY(-10px); }
  }
  /* Completion celebration — buddies pulse once, ✓! bubble floats up. */
  .buddy-yard.completed .yard-buddy {
    animation: yard-celebrate 0.8s ease-out;
  }
  @keyframes yard-celebrate {
    0%   { transform: translateY(0) scale(1); }
    40%  { transform: translateY(-10px) scale(1.15); }
    100% { transform: translateY(0) scale(1); }
  }
  .victory-bubble {
    position: absolute;
    bottom: 38px;
    transform: translateX(-50%);
    color: var(--good, #22c55e);
    font-size: 12px;
    font-weight: 700;
    pointer-events: none;
    text-shadow: 0 0 4px var(--good, #22c55e);
    animation: victory-float 1.2s ease-out forwards;
  }
  @keyframes victory-float {
    0%   { opacity: 0; transform: translate(-50%, 8px) scale(0.5); }
    20%  { opacity: 1; transform: translate(-50%, -2px) scale(1.1); }
    80%  { opacity: 1; transform: translate(-50%, -16px) scale(1); }
    100% { opacity: 0; transform: translate(-50%, -28px) scale(0.9); }
  }

  .lv-badge {
    position: absolute;
    top: 4px;
    left: 4px;
    font-size: 10px;
    font-weight: 700;
    padding: 1px 5px;
    background: var(--frame-strong);
    color: var(--accent);
    border: 1px solid var(--accent);
    letter-spacing: 0.4px;
    line-height: 1.2;
    z-index: 4;
  }
  .lv-badge.lv1 { color: #94a3b8; border-color: #94a3b8; }
  .lv-badge.lv2 { color: var(--good); border-color: var(--good); }
  .lv-badge.lv3 { color: var(--accent); border-color: var(--accent); }
  .lv-badge.lv4 { color: var(--magenta); border-color: var(--magenta); }
  .lv-badge.lv5 { color: var(--accent-2); border-color: var(--accent-2); box-shadow: 0 0 6px var(--accent-2); }

  /* Prompt-template mode banner — only visible in terminal/auto modes,
     letting any user (even those without saved templates yet) know they
     can edit the prompt before it gets sent. */
  .tpl-mode-banner {
    display: none;
    margin: 6px 0 4px;
    padding: 6px 10px;
    border: 1px solid var(--accent);
    background: var(--frame-strong);
    color: var(--accent);
    font-size: 10px;
    letter-spacing: 0.4px;
    line-height: 1.4;
    box-shadow: inset 0 0 0 1px var(--bg);
  }
  body[data-tpl-active="1"] .tpl-mode-banner { display: block; }

  .recent-group { margin-bottom: 22px; }
  .recent-group .grid { grid-template-columns: repeat(auto-fill, minmax(78px, 1fr)); }
  /* Quick bar */
  .quickbar-section { margin-bottom: 18px; }
  .quickbar {
    /* Fixed 6-column grid so empty/filled/locked slots all stay the same
       width and never overlap or wrap, even on narrow panels. minmax(0, 1fr)
       lets each slot shrink to fit very narrow viewports without busting
       the grid line. container-type lets the @container query below adapt
       on truly tiny widths without depending on the viewport. */
    display: grid;
    grid-template-columns: repeat(6, minmax(0, 1fr));
    gap: 6px;
    padding: 8px;
    border: 2px solid var(--accent-2);
    background:
      linear-gradient(180deg, rgba(245, 158, 11, 0.08) 0%, transparent 100%),
      var(--tile-bg-2);
    box-shadow:
      inset 0 0 0 1px #000,
      0 0 0 1px var(--frame-strong),
      0 4px 0 0 rgba(0, 0, 0, 0.4);
    clip-path: polygon(
      0 6px, 6px 0,
      calc(100% - 6px) 0, 100% 6px,
      100% calc(100% - 6px), calc(100% - 6px) 100%,
      6px 100%, 0 calc(100% - 6px)
    );
    container-type: inline-size;
  }
  /* On extremely narrow panels (activity-bar mode under ~280px), drop to a
     2-row grid so slot contents stay legible instead of being squeezed
     into 30px columns. */
  @container (max-width: 280px) {
    .quickbar { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  }
  .qslot {
    all: unset;
    box-sizing: border-box;
    cursor: pointer;
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 4px;
    padding: 10px 4px 8px;
    /* Explicit width:100% makes the empty <div> slots match the filled
       <button> slots; without this they were sometimes shrinking to
       content width and visually overlapping the next slot. */
    width: 100%;
    min-width: 0;
    min-height: 90px;
    border: 3px solid var(--frame);
    background: linear-gradient(180deg, var(--tile-bg) 0%, var(--tile-bg-2) 100%);
    box-shadow:
      inset 0 0 0 1px rgba(255, 255, 255, 0.04),
      0 3px 0 0 var(--frame-strong);
    text-align: center;
    transition: transform 0.08s, border-color 0.12s, box-shadow 0.12s;
    clip-path: polygon(
      0 5px, 5px 0,
      calc(100% - 5px) 0, 100% 5px,
      100% calc(100% - 5px), calc(100% - 5px) 100%,
      5px 100%, 0 calc(100% - 5px)
    );
  }
  .qslot:hover {
    border-color: var(--accent);
    transform: translateY(-2px);
    box-shadow: 0 5px 0 0 var(--frame-strong), 0 0 12px rgba(125, 211, 252, 0.3);
  }
  .qslot:active { transform: translateY(0); }
  .qslot.empty {
    border-style: dashed;
    background:
      repeating-linear-gradient(45deg, transparent, transparent 4px, rgba(90, 98, 115, 0.12) 4px, rgba(90, 98, 115, 0.12) 8px),
      var(--tile-bg-2);
    color: var(--muted);
  }
  .qslot.locked {
    cursor: not-allowed;
    opacity: 0.45;
    border-style: dotted;
    background: var(--tile-bg-2);
  }
  .qslot.locked:hover { transform: none; border-color: var(--frame); }
  .qslot-lock {
    font-size: 14px;
    line-height: 1;
    filter: grayscale(0.5);
  }
  .qslot.dragover {
    border-color: var(--accent-2);
    background: rgba(245, 158, 11, 0.15);
    box-shadow: 0 0 12px rgba(245, 158, 11, 0.5);
  }
  .qslot-key {
    position: absolute;
    top: 1px;
    left: 2px;
    font-size: 11px;
    font-weight: 700;
    color: var(--accent-2);
    background: var(--frame-strong);
    border: 1px solid var(--accent-2);
    padding: 0 4px;
    line-height: 1.3;
    z-index: 2;
    text-shadow: 0 0 4px rgba(245, 158, 11, 0.6);
  }
  .qslot-empty-label {
    font-size: 32px;
    letter-spacing: 0;
    color: var(--muted);
    opacity: 1;
    font-weight: 700;
    line-height: 1;
    margin-top: 8px;
  }
  .qslot-label {
    font-size: 12px;
    font-weight: 700;
    color: var(--fg);
    word-break: break-word;
    overflow: hidden;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    line-height: 1.2;
  }
  .qslot.filled .skill-icon-img {
    width: 36px;
    height: 36px;
  }
  .qslot.filled .skill-icon {
    font-size: 26px;
  }
  .qslot.copied {
    border-color: var(--good);
    box-shadow: 0 0 16px rgba(34, 197, 94, 0.6);
    animation: shake 0.3s;
  }
  /* Make skill cards draggable cursor */
  .skill[draggable="true"] { cursor: grab; }
  .skill[draggable="true"]:active { cursor: grabbing; }
  .skill.dragging { opacity: 0.4; }
  .qslot.filled[draggable="true"] { cursor: grab; }
  .qslot.filled[draggable="true"]:active { cursor: grabbing; }
  .qslot.dragging { opacity: 0.4; }

  /* Buddy hero in modal */
  .buddy-hero {
    display: flex;
    gap: 14px;
    align-items: center;
    margin-bottom: 16px;
    padding: 12px;
    background: var(--tile-bg-2);
    border: 2px solid var(--accent-2);
  }
  .buddy-portrait {
    width: 80px;
    height: 80px;
    border: 2px solid var(--frame);
    background: var(--frame-strong);
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 40px;
  }
  .buddy-portrait img {
    width: 100%; height: 100%;
    image-rendering: pixelated;
  }
  .buddy-info { flex: 1; min-width: 0; }
  .buddy-name-row { display: flex; gap: 6px; margin-bottom: 6px; }
  .buddy-name-row input {
    flex: 1;
    padding: 4px 6px;
    background: var(--tile-bg);
    color: var(--accent-2);
    border: 1px solid var(--frame);
    font-family: inherit;
    font-size: 13px;
    font-weight: 700;
    outline: none;
  }
  .buddy-name-row input:focus { border-color: var(--accent-2); }
  .buddy-stage {
    color: var(--accent);
    font-size: 11px;
    margin-bottom: 6px;
  }
  .buddy-progress {
    position: relative;
    height: 14px;
    background: var(--frame-strong);
    border: 1px solid var(--frame);
    overflow: hidden;
  }
  .buddy-progress-bar {
    height: 100%;
    background: linear-gradient(90deg, var(--accent-2) 0%, var(--good) 100%);
    transition: width 0.4s;
  }
  .buddy-progress-label {
    position: absolute;
    inset: 0;
    text-align: center;
    line-height: 14px;
    font-size: 10px;
    color: #fff;
    text-shadow: 0 0 4px #000;
  }
  .buddy-stats {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 8px;
    margin-bottom: 14px;
  }
  .buddy-stat {
    border: 2px solid var(--frame);
    background: var(--tile-bg-2);
    padding: 8px 4px;
    text-align: center;
  }
  .buddy-stat .stat-label { font-size: 11px; color: var(--muted); font-weight: 700; }
  .buddy-stat .stat-value {
    font-size: 18px;
    color: var(--accent);
    font-weight: 700;
    line-height: 1.2;
  }

  /* meta toolbar buttons */
  .meta-btn {
    all: unset;
    cursor: pointer;
    width: 24px; height: 24px;
    border: 2px solid var(--frame);
    background: var(--tile-bg);
    color: var(--accent-2);
    text-align: center;
    line-height: 20px;
    font-size: 11px;
    transition: all 0.1s;
    flex-shrink: 0;
  }
  .meta-btn:hover { border-color: var(--accent-2); transform: translateY(-1px); }
  /* Primary creation CTA — accent-tinted so it reads as the "add" action */
  .new-skill-btn {
    color: var(--accent);
    border-color: var(--accent);
    font-weight: 700;
  }
  .new-skill-btn:hover {
    background: var(--accent);
    color: var(--bg);
    border-color: var(--accent);
  }

  /* exec mode toggle */
  .exec-mode-btn {
    all: unset;
    cursor: pointer;
    height: 24px;
    padding: 0 8px;
    border: 2px solid var(--frame);
    background: var(--tile-bg);
    color: var(--muted);
    text-align: center;
    line-height: 20px;
    font-size: 11px;
    font-family: inherit;
    letter-spacing: 0.4px;
    font-weight: 700;
    transition: all 0.1s;
    flex-shrink: 0;
    white-space: nowrap;
    /* Stable width across modes — paste vs ▶💬 Term differ in length */
    min-width: 92px;
    box-sizing: border-box;
  }
  .exec-mode-btn:hover { border-color: var(--accent); }
  .exec-mode-btn.mode-paste {
    color: var(--accent);
    border-color: var(--accent);
    background: var(--frame-strong);
  }
  .exec-mode-btn.mode-auto {
    color: var(--accent-2);
    border-color: var(--accent-2);
    background: var(--frame-strong);
  }
  .exec-mode-btn.mode-terminal {
    color: var(--good);
    border-color: var(--good);
    background: var(--frame-strong);
  }

  /* Wide modal — capped at 720px on wide screens, never wider than the
     panel viewport on narrow/docked ones (prevents left-edge clipping). */
  .modal-wide { width: 540px; max-width: min(720px, 100%); min-height: min(300px, calc(100vh - 32px)); max-height: calc(100vh - 32px); overflow-y: auto; }
  /* Large base modals opt into the ~300px min-height floor (capped so it
     never overflows a short panel). Small dialogs stay compact. */
  .modal-tall { min-height: min(300px, calc(100vh - 32px)); }
  .modal-wide h4 { color: var(--accent-2); margin-bottom: 12px; }

  /* Achievements grid */
  .achv-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(110px, 1fr));
    gap: 8px;
    margin-bottom: 14px;
  }
  .achv {
    position: relative;
    padding: 10px 6px 6px;
    border: 2px solid var(--frame);
    background: var(--tile-bg-2);
    text-align: center;
    transition: all 0.12s;
  }
  .achv.unlocked {
    border-color: var(--accent-2);
    background: linear-gradient(180deg, rgba(245,158,11,0.15) 0%, var(--tile-bg-2) 100%);
    box-shadow: inset 0 0 0 1px rgba(245,158,11,0.3), 0 0 8px rgba(245,158,11,0.2);
  }
  .achv.locked { opacity: 0.4; filter: grayscale(0.7); }
  .achv-icon { font-size: 26px; line-height: 1; margin-bottom: 4px; }
  .achv-name { font-size: 11px; font-weight: 700; color: var(--fg); margin-bottom: 2px; }
  .achv-desc { font-size: 11px; color: var(--muted); line-height: 1.35; font-weight: 600; }
  .achv-tag {
    position: absolute;
    top: 2px; right: 2px;
    background: var(--accent-2);
    color: #1a1f2c;
    font-size: 10px;
    font-weight: 700;
    padding: 1px 4px;
    border: 1px solid #c2410c;
    line-height: 1.2;
  }

  /* Weekly report */
  .report-stats {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 8px;
    margin-bottom: 14px;
  }
  .stat-card {
    border: 2px solid var(--frame);
    background: var(--tile-bg-2);
    padding: 8px;
    text-align: center;
  }
  .stat-label { font-size: 11px; color: var(--muted); letter-spacing: 0.5px; font-weight: 700; }
  .stat-value {
    font-size: 22px;
    color: var(--accent-2);
    font-weight: 700;
    line-height: 1.2;
    margin-top: 2px;
    text-shadow: 0 0 6px rgba(245,158,11,0.4);
  }
  .stat-unit { font-size: 11px; color: var(--muted); margin-left: 2px; }
  .report-section { margin-bottom: 14px; }
  .report-title { font-size: 12px; color: var(--accent); margin-bottom: 6px; letter-spacing: 0.5px; font-weight: 700; }
  .day-bars {
    display: grid;
    grid-template-columns: repeat(7, 1fr);
    gap: 6px;
    height: 80px;
    align-items: end;
  }
  .day-bar {
    position: relative;
    height: 100%;
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    align-items: center;
  }
  .day-bar-fill {
    width: 100%;
    background: linear-gradient(180deg, var(--accent-2) 0%, var(--good) 100%);
    min-height: 2px;
    transition: height 0.3s;
    border: 1px solid #000;
  }
  .day-bar-count {
    position: absolute;
    top: -12px;
    font-size: 10px;
    color: var(--accent-2);
  }
  .day-bar-label {
    position: absolute;
    bottom: -16px;
    font-size: 10px;
    color: var(--muted);
  }
  .top-skills { list-style: none; padding: 0; margin: 0; }
  .top-skills li {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 4px 8px;
    border-bottom: 1px dashed var(--frame);
    font-size: 11px;
  }
  .top-skills li:last-child { border-bottom: none; }
  .top-skills .rank {
    color: var(--accent-2);
    font-weight: 700;
    width: 24px;
  }
  .top-skills .top-name { flex: 1; color: var(--fg); }
  .top-skills .top-count { color: var(--muted); }
  .report-empty { text-align: center; color: var(--muted); padding: 16px; }

  /* Achievement unlock toast (special) */
  .toast.achv-unlock {
    background: #0b0d12;
    color: var(--accent-2);
    border-color: var(--accent-2);
    box-shadow: inset 0 0 0 1px #000, 0 4px 0 #000, 0 0 24px rgba(245,158,11,0.6);
    font-size: 12px;
    padding: 10px 22px;
  }
  .footer-streak, .footer-total {
    color: var(--accent-2);
    font-weight: 600;
    text-shadow: 0 0 4px rgba(245, 158, 11, 0.4);
  }
  .hover-meta {
    color: var(--accent-2);
    font-size: 10px;
    margin-bottom: 4px;
    border-top: 1px dashed #374151;
    padding-top: 4px;
  }
  /* level-up celebration */
  @keyframes level-up {
    0% { transform: scale(1); }
    20% { transform: scale(1.15); filter: brightness(1.5); }
    40% { transform: scale(0.95); }
    100% { transform: scale(1); filter: brightness(1); }
  }
  .skill.leveled-up { animation: level-up 0.6s ease-out; border-color: var(--accent-2) !important; }
  .edit-btn {
    position: absolute;
    top: 4px;
    right: 4px;
    width: 18px;
    height: 18px;
    line-height: 15px;
    text-align: center;
    background: rgba(11, 13, 18, 0.6);
    color: var(--accent-2);
    border: 1px solid transparent;
    border-radius: 3px;
    font-size: 11px;
    cursor: pointer;
    opacity: 0;
    transition: opacity 0.12s, background 0.12s, border-color 0.12s;
    z-index: 6;
  }
  .skill:hover .edit-btn { opacity: 1; }
  .edit-btn:hover {
    background: var(--accent-2);
    color: #1a1f2c;
    border-color: #c2410c;
    opacity: 1 !important;
  }

  /* Prompt-edit button — appears on each card only when exec mode is
     terminal/auto. Click opens the pre-send edit modal. Stays visible
     even without hover so users discover the affordance immediately. */
  .prompt-btn {
    display: none;
    position: absolute;
    top: 4px;
    right: 26px;
    width: 18px;
    height: 18px;
    line-height: 14px;
    text-align: center;
    background: rgba(11, 13, 18, 0.6);
    color: var(--accent);
    border: 1px solid var(--accent);
    border-radius: 3px;
    font-size: 11px;
    cursor: pointer;
    transition: background 0.12s, box-shadow 0.12s;
    z-index: 6;
  }
  body[data-tpl-active="1"] .prompt-btn { display: inline-block; }
  .prompt-btn:hover {
    background: var(--accent);
    color: #1a1f2c;
    box-shadow: 0 0 6px var(--accent);
  }

  /* Hover popover */
  .hover-card {
    position: absolute;
    bottom: calc(100% + 6px);
    left: 50%;
    transform: translateX(-50%);
    min-width: 180px;
    max-width: 280px;
    background: #0b0d12;
    color: #e5e7eb;
    border: 2px solid var(--accent);
    border-radius: 6px;
    padding: 8px 10px;
    font-size: 11px;
    line-height: 1.5;
    text-align: left;
    box-shadow: 0 4px 0 rgba(0,0,0,0.6), 0 0 12px rgba(125,211,252,0.25);
    pointer-events: none;
    opacity: 0;
    transition: opacity 0.1s 0.08s;
    z-index: 100;
    white-space: normal;
  }
  .skill:hover .hover-card { opacity: 1; transition-delay: 0.08s; }
  .hover-name { font-weight: 700; color: var(--accent); margin-bottom: 4px; }
  .hover-alias { color: var(--fg); font-weight: 600; font-size: 11px; opacity: 0.85; }
  .hover-desc { color: #cbd5e1; margin-bottom: 6px; }
  .hover-source { color: #94a3b8; font-size: 10px; margin-bottom: 4px; }
  .hover-marketplace { color: var(--muted); }
  .hover-hint { color: var(--muted); font-size: 10px; border-top: 1px dashed #374151; padding-top: 4px; }

  /* Custom group sections + management */
  .group .group-edit-btn {
    margin-left: 6px;
    background: transparent;
    border: 1px solid var(--frame-strong);
    color: var(--muted);
    cursor: pointer;
    padding: 2px 6px;
    font-size: 10px;
    border-radius: 2px;
  }
  .group .group-edit-btn:hover { color: var(--accent); border-color: var(--accent); }
  .custom-group h3 { color: var(--accent-2); }

  /* Edit modal — group select */
  .m-select {
    width: 100%;
    padding: 6px 8px;
    background: var(--tile-bg);
    color: var(--fg);
    border: 2px solid var(--frame);
    font-family: inherit;
    font-size: 12px;
    margin-bottom: 8px;
  }
  .m-select:focus { outline: none; border-color: var(--accent); }

  /* Groups modal */
  .groups-list { display: flex; flex-direction: column; gap: 6px; max-height: 320px; overflow-y: auto; }
  .group-row {
    display: flex; gap: 6px; align-items: center;
    padding: 4px;
    background: var(--tile-bg-2);
    border: 1px solid var(--frame-strong);
  }
  .group-row .group-emoji {
    width: 36px; text-align: center;
    background: var(--bg);
    border: 1px solid var(--frame-strong);
    color: var(--fg);
    padding: 4px;
  }
  .group-row .group-name {
    flex: 1;
    background: var(--bg);
    border: 1px solid var(--frame-strong);
    color: var(--fg);
    padding: 4px 6px;
  }
  .group-row .btn-ghost {
    background: transparent;
    border: 1px solid var(--frame-strong);
    color: var(--muted);
    padding: 2px 6px;
    cursor: pointer;
  }
  .group-row .btn-ghost:hover:not([disabled]) { color: var(--accent); border-color: var(--accent); }
  .group-row .btn-ghost[disabled] { opacity: 0.3; cursor: not-allowed; }
  .group-add-row { display: flex; gap: 6px; align-items: center; }
  .group-add-row #group-add-emoji {
    width: 36px; text-align: center;
    background: var(--bg);
    border: 1px solid var(--frame-strong);
    color: var(--fg);
    padding: 4px;
  }
  .group-add-row #group-add-name {
    flex: 1;
    background: var(--bg);
    border: 1px solid var(--frame-strong);
    color: var(--fg);
    padding: 4px 6px;
  }

  /* Hidden markdown textarea (used as a transport for copy/save) */
  .report-md-hidden { position: absolute; left: -9999px; width: 1px; height: 1px; opacity: 0; pointer-events: none; }

  /* Buddy class skill-stats section */
  .skill-stats-section { margin-top: 14px; }
  .skill-stats-title { color: var(--muted); font-size: 11px; margin-bottom: 8px; }
  .skill-stats-bars { display: flex; flex-direction: column; gap: 4px; }
  .skill-stat-row {
    display: grid;
    grid-template-columns: 110px 1fr 32px;
    gap: 8px; align-items: center;
    padding: 3px 6px;
    border: 1px solid transparent;
    font-size: 10px;
  }
  .skill-stat-row.current {
    border-color: var(--accent);
    background: rgba(125, 211, 252, 0.06);
  }
  .ssr-name { color: var(--fg); }
  .skill-stat-row.current .ssr-name { color: var(--accent); font-weight: 700; }
  .ssr-bar {
    height: 8px;
    background: var(--bg);
    border: 1px solid var(--frame-strong);
    overflow: hidden;
    position: relative;
  }
  .ssr-fill {
    height: 100%;
    background: linear-gradient(to right, var(--accent), var(--accent-2));
    transition: width 0.4s ease;
  }
  .skill-stat-row.current .ssr-fill { background: var(--accent-2); }
  .ssr-count { color: var(--muted); text-align: right; font-variant-numeric: tabular-nums; }

  /* Telemetry first-run banner */
  .tlm-banner {
    display: flex; gap: 8px; align-items: center;
    padding: 8px 12px;
    margin-bottom: 10px;
    background: var(--tile-bg);
    border: 2px solid var(--accent);
    color: var(--fg);
    font-size: 11px;
  }
  .tlm-banner-text { flex: 1; }

  /* Marketplace browser modal — width/cap defined once on .modal-wide above */
  .market-toolbar { display: flex; gap: 8px; align-items: center; margin-bottom: 8px; flex-wrap: wrap; }
  .market-search {
    flex: 1; min-width: 200px;
    background: var(--bg);
    color: var(--fg);
    border: 2px solid var(--frame);
    padding: 6px 8px;
    font-family: inherit;
    font-size: 12px;
  }
  .market-toggle { display: flex; gap: 4px; align-items: center; font-size: 11px; color: var(--muted); }
  .market-status { color: var(--muted); font-size: 10px; margin-bottom: 6px; }
  .market-list {
    max-height: 480px; overflow-y: auto;
    display: grid; gap: 8px;
    grid-template-columns: 1fr;
  }
  @media (min-width: 600px) {
    .market-list { grid-template-columns: 1fr 1fr; }
  }
  .market-card {
    background: var(--tile-bg-2);
    border: 2px solid var(--frame-strong);
    padding: 10px;
    display: flex; flex-direction: column; gap: 6px;
  }
  .market-card.installed { border-color: var(--good); }
  .market-name { font-weight: 700; color: var(--accent); font-size: 12px; }
  .market-cat { color: var(--fg); font-weight: 600; font-size: 11px; opacity: 0.85; }
  .market-desc { color: #cbd5e1; font-size: 10px; line-height: 1.5; }
  .market-meta { color: var(--muted); font-size: 10px; display: flex; gap: 8px; align-items: center; }
  .market-meta code { background: var(--bg); padding: 2px 4px; }
  .market-actions { display: flex; gap: 6px; align-items: center; margin-top: auto; }
  .market-install-btn { padding: 4px 10px; font-size: 10px; }
  .market-badge { color: var(--good); font-size: 10px; font-weight: 700; }
  .market-link { color: var(--accent); font-size: 10px; text-decoration: none; cursor: pointer; }
  .market-link:hover { color: var(--accent-2); text-decoration: underline; }

  /* Settings modal */
  .settings-section { margin-bottom: 14px; }
  .settings-section label { display: block; font-weight: 700; color: var(--accent-2); margin-bottom: 4px; font-size: 11px; }
  .settings-section .hint { margin-bottom: 6px; }
  .settings-section textarea {
    width: 100%; min-height: 90px;
    background: var(--bg); color: var(--fg);
    border: 1px solid var(--frame-strong);
    font-family: monospace;
    font-size: 10px;
    padding: 6px;
    margin-bottom: 6px;
  }

  /* Keyboard-focused card during search */
  .skill.keyfocus {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
    box-shadow: 0 0 0 4px rgba(125, 211, 252, 0.15);
    z-index: 5;
  }

  /* Onboarding empty state */
  .onboarding {
    padding: 24px 12px 8px;
    text-align: center;
    animation: onb-fade 0.4s ease;
  }
  @keyframes onb-fade { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }
  .onboarding-title {
    font-family: 'Press Start 2P', 'DotGothic16', 'Noto Sans KR', 'Noto Sans SC', monospace;
    font-size: 14px;
    color: var(--accent);
    margin: 0 0 8px;
  }
  .onboarding-sub {
    color: var(--muted);
    font-size: 11px;
    margin: 0 auto 18px;
    max-width: 520px;
    line-height: 1.6;
  }
  .onboarding-cards {
    display: grid;
    gap: 10px;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    max-width: 720px;
    margin: 0 auto 16px;
  }
  .onb-card {
    position: relative;
    text-align: left;
    background: var(--tile-bg);
    border: 2px solid var(--frame);
    color: var(--fg);
    padding: 14px 12px 12px;
    cursor: pointer;
    font-family: inherit;
    transition: transform 0.12s ease, border-color 0.12s ease;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .onb-card:not(.readonly):hover {
    transform: translateY(-2px);
    border-color: var(--accent);
  }
  .onb-card.readonly { cursor: default; opacity: 0.85; }
  .onb-num {
    position: absolute;
    top: -10px; left: 10px;
    background: var(--bg);
    color: var(--accent);
    border: 2px solid var(--accent);
    width: 22px; height: 22px;
    display: grid; place-items: center;
    font-weight: 700;
    font-size: 11px;
  }
  .onb-h { font-weight: 700; color: var(--accent-2); font-size: 12px; margin-top: 4px; }
  .onb-d { font-size: 10px; color: var(--muted); line-height: 1.5; }
  .onb-cmd {
    background: var(--bg);
    color: var(--accent);
    padding: 4px 6px;
    font-size: 10px;
    border: 1px dashed var(--frame-strong);
    word-break: break-all;
    line-height: 1.4;
  }
  .onb-emoji { font-size: 18px; letter-spacing: 6px; margin-top: 4px; }
  .onb-cta {
    color: var(--accent);
    font-size: 10px;
    font-weight: 700;
    margin-top: auto;
    align-self: flex-end;
  }
  .onboarding-foot {
    color: var(--muted);
    font-size: 10px;
    margin-top: 8px;
  }

  /* Settings modal toggle pairs (Enable / Disable). The selected side gets
     a clear visual difference so users don't have to read the status line
     below to know which button is the current state — pure accessibility
     win. Inactive side stays dimmed but still clickable. */
  .toggle-group { display: flex; gap: 8px; }
  .toggle-btn {
    flex: 0 0 auto;
    min-width: 80px;
    opacity: 0.55;
    transition: opacity 0.12s, background 0.12s, color 0.12s, border-color 0.12s, box-shadow 0.12s;
  }
  .toggle-btn:hover { opacity: 0.85; }
  .toggle-btn.active {
    opacity: 1;
    background: var(--accent);
    color: var(--bg);
    border-color: var(--accent);
    box-shadow: 0 0 8px var(--accent), inset 0 0 0 1px var(--bg);
    cursor: default;
  }
  .toggle-btn.active:hover { opacity: 1; }

  /* Theme toggle button */
  .theme-toggle {
    background: transparent;
    border: 2px solid var(--frame);
    color: var(--accent);
    padding: 4px 8px;
    cursor: pointer;
    font-family: inherit;
    font-size: 10px;
    /* Stable width across themes — without this the search input next to
       it visibly resizes when toggling Dark / Retro / LCD. Width is sized
       for the longest label ("🎨 Retro"). */
    min-width: 86px;
    text-align: center;
    white-space: nowrap;
  }
  .theme-toggle:hover { border-color: var(--accent); color: var(--accent-2); }


  /* Edit modal */
  .modal-bg {
    position: fixed; inset: 0;
    background: rgba(0,0,0,0.6);
    display: none;
    align-items: center; justify-content: center;
    padding: 16px;
    overflow-y: auto;
    z-index: 200;
  }
  .modal-bg.show { display: flex; }
  .modal {
    background: var(--tile-bg);
    border: 2px solid var(--accent-2);
    border-radius: 8px;
    padding: 18px;
    width: 320px;
    max-width: 100%;
    /* Fit the panel height: never taller than the viewport (minus the
       .modal-bg 16px padding on each side), scroll internally when the
       content overflows. The ~300px min-height floor is opt-in per large
       modal via .modal-tall / .modal-wide — small dialogs (confirm,
       prompt) stay compact. */
    max-height: calc(100vh - 32px);
    overflow-y: auto;
    box-shadow: 0 6px 0 rgba(0,0,0,0.5), 0 0 20px rgba(245,158,11,0.3);
  }
  .modal h4 { margin: 0 0 12px 0; color: var(--accent-2); font-size: 13px; }
  .modal label { display: block; font-size: 10px; color: var(--muted); margin: 8px 0 4px; letter-spacing: 0.5px; }
  .modal input, .modal textarea {
    width: 100%;
    padding: 6px 8px;
    background: var(--tile-bg-2);
    color: var(--fg);
    border: 1px solid var(--frame);
    border-radius: 3px;
    font-family: inherit;
    font-size: 12px;
    outline: none;
  }
  .modal input:focus, .modal textarea:focus { border-color: var(--accent); }
  .modal textarea { resize: vertical; min-height: 56px; }
  .modal-row {
    display: flex;
    gap: 8px;
    align-items: center;
    margin-top: 12px;
    padding: 8px 10px;
    background: var(--tile-bg-2);
    border: 1px solid var(--frame);
    border-radius: 4px;
    font-size: 11px;
  }
  .modal-row input[type="checkbox"] {
    flex-shrink: 0;
    width: 14px;
    height: 14px;
    margin: 0;
    cursor: pointer;
    accent-color: var(--accent-2);
  }
  .modal-row label {
    margin: 0 !important;
    color: var(--fg) !important;
    font-size: 11px !important;
    cursor: pointer;
    flex: 1;
    line-height: 1.4;
  }
  .modal-actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; margin-top: 14px; }
  .btn {
    all: unset;
    cursor: pointer;
    padding: 6px 12px;
    border: 1px solid var(--frame);
    border-radius: 3px;
    font-size: 11px;
    font-family: inherit;
    background: var(--tile-bg-2);
  }
  .btn:hover { border-color: var(--accent); }
  .btn-primary { background: var(--accent-2); color: #1a1f2c; border-color: #c2410c; font-weight: 600; }
  .btn-draw { color: var(--accent); border-color: var(--accent); font-weight: 700; }
  .btn-draw:hover { background: var(--accent); color: var(--bg); border-color: var(--accent); }
  .btn-danger { color: var(--bad); border-color: var(--bad); }
  .spark-search-input {
    width: 100%;
    margin-top: 4px;
    padding: 4px 6px;
    font-family: inherit;
    font-size: 11px;
    color: var(--fg);
    background: var(--tile-bg-2);
    border: 1px solid var(--frame);
    border-radius: 3px;
    box-sizing: border-box;
  }
  .spark-search-input:focus { outline: 1px solid var(--accent); }
  .locale-toggle {
    background: transparent;
    border: 1px solid var(--frame);
    color: var(--fg);
    font: inherit;
    cursor: pointer;
    padding: 2px 6px;
    border-radius: 3px;
    /* Stable width — locale codes are all 2 chars but pad ensures parity */
    min-width: 56px;
    text-align: center;
    white-space: nowrap;
  }
  .locale-toggle:hover { border-color: var(--accent); }
  .spark-preset-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(40px, 1fr));
    gap: 4px;
    max-height: 160px;
    overflow-y: auto;
    margin-top: 4px;
    padding: 4px;
    background: var(--tile-bg-2);
    border: 1px solid var(--frame);
    border-radius: 3px;
  }
  .spark-preset-btn {
    all: unset;
    cursor: pointer;
    width: 36px;
    height: 36px;
    border: 2px solid transparent;
    border-radius: 3px;
    overflow: hidden;
    transition: border-color 0.1s;
    flex-shrink: 0;
  }
  .spark-preset-btn img {
    width: 100%;
    height: 100%;
    image-rendering: pixelated;
    display: block;
  }
  .spark-preset-btn:hover { border-color: var(--accent); }
  .spark-preset-btn.selected { border-color: var(--accent-2); box-shadow: 0 0 6px rgba(245,158,11,0.5); }
  .icon-row { display: flex; gap: 10px; align-items: stretch; margin-top: 4px; }
  .icon-preview {
    position: relative;
    width: 64px; height: 64px;
    border: 1px dashed var(--frame);
    border-radius: 4px;
    background:
      linear-gradient(45deg, var(--tile-bg-2) 25%, transparent 25%) 0 0/8px 8px,
      linear-gradient(-45deg, var(--tile-bg-2) 25%, transparent 25%) 0 4px/8px 8px,
      linear-gradient(45deg, transparent 75%, var(--tile-bg-2) 75%) 4px -4px/8px 8px,
      linear-gradient(-45deg, transparent 75%, var(--tile-bg-2) 75%) -4px 0/8px 8px,
      var(--frame-strong);
    display: flex; align-items: center; justify-content: center;
    color: var(--muted); font-size: 10px;
    overflow: hidden;
    flex-shrink: 0;
  }
  .icon-preview img { max-width: 100%; max-height: 100%; image-rendering: pixelated; }
  .preview-size {
    position: absolute;
    bottom: 0; left: 0; right: 0;
    background: rgba(0, 0, 0, 0.65);
    color: var(--accent);
    font-size: 10px;
    text-align: center;
    padding: 1px 0;
    line-height: 1.2;
    letter-spacing: 0.3px;
  }
  .preview-size:empty { display: none; }
  .icon-actions { display: flex; flex-direction: column; gap: 4px; flex: 1; }
  .icon-actions .btn { text-align: center; }
  .hint { color: var(--fg); font-size: 11px; font-weight: 600; opacity: 0.85; }
  .skill-icon-img.user-icon { image-rendering: auto; }

  .footer {
    margin-top: 16px;
    padding-top: 10px;
    border-top: 1px dashed var(--frame);
    color: var(--muted);
    font-size: 11px;
    display: flex; gap: 12px; align-items: center;
    flex-wrap: wrap;
  }
  .footer .sep { opacity: 0.5; }
  .footer-spacer { flex: 1; }
  .footer-link {
    color: var(--accent);
    text-decoration: none;
    cursor: pointer;
    font-size: 10px;
  }
  .footer-link:hover { color: var(--accent-2); text-decoration: underline; }
  .toast {
    position: fixed;
    bottom: 18px;
    left: 50%;
    transform: translateX(-50%) translateY(8px);
    background: #0b0d12;
    color: var(--accent);
    padding: 8px 18px;
    border: 3px solid var(--accent);
    font-size: 11px;
    font-weight: 400;
    opacity: 0;
    transition: opacity 0.2s, transform 0.2s;
    pointer-events: none;
    box-shadow:
      inset 0 0 0 1px #000,
      0 4px 0 #000,
      0 0 18px rgba(125, 211, 252, 0.5);
    z-index: 1000;
    letter-spacing: 0.5px;
    clip-path: polygon(
      0 6px, 6px 0,
      calc(100% - 6px) 0, 100% 6px,
      100% calc(100% - 6px), calc(100% - 6px) 100%,
      6px 100%, 0 calc(100% - 6px)
    );
  }
  .toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }
  .empty { color: var(--muted); text-align: center; padding: 24px; }

  /* Readability options (issues #2, #4). Kept at the end of the sheet so
     they win over the default card rules at equal specificity.

     data-font="clear": the pixel fonts blur on many monitors and the panel
     ignored the editor's font size (everything was a fixed 12px). Clear mode
     uses VS Code's own UI font and font size, with normal antialiasing. */
  body[data-font="clear"] {
    font-family: var(--vscode-font-family, system-ui, sans-serif);
    font-size: var(--vscode-font-size, 13px);
    -webkit-font-smoothing: antialiased;
    font-smoothing: auto;
    text-rendering: optimizeLegibility;
  }
  body[data-font="clear"] *:not(code):not(kbd):not(pre):not(textarea) { font-family: inherit; letter-spacing: 0; }
  body[data-font="clear"] .skill-name,
  body[data-font="clear"] .group h3,
  body[data-font="clear"] .hover-name,
  body[data-font="clear"] .hover-desc,
  body[data-font="clear"] .search {
    font-size: var(--vscode-font-size, 13px);
  }
  body[data-font="clear"] .skill-original,
  body[data-font="clear"] .group .sub,
  body[data-font="clear"] .hover-meta,
  body[data-font="clear"] .hover-hint {
    font-size: calc(var(--vscode-font-size, 13px) - 1px);
  }

  /* data-layout="list": grid cards clamp names to two lines, so similar
     long names (alora-df-...) look identical. List mode shows one skill per
     row with the full name; level, edit and prompt buttons move to the
     right edge of the row. */
  body[data-layout="list"] .grid { grid-template-columns: 1fr; gap: 4px; }
  body[data-layout="list"] .skill {
    display: grid;
    grid-template-columns: 28px 1fr;
    column-gap: 10px;
    row-gap: 2px;
    align-items: center;
    padding: 6px 52px 6px 10px;
    text-align: left;
  }
  /* Everything below is scoped to .skill so quick bar slots keep their look. */
  body[data-layout="list"] .skill .skill-icon,
  body[data-layout="list"] .skill .skill-icon-img { grid-row: span 3; justify-self: center; }
  body[data-layout="list"] .skill .skill-icon { font-size: 20px; }
  body[data-layout="list"] .skill .skill-icon-img { width: 24px; height: 24px; }
  body[data-layout="list"] .skill .skill-name {
    display: block;
    -webkit-line-clamp: unset;
    overflow: visible;
  }
  body[data-layout="list"] .skill .skill-original { margin-top: 0; }
  body[data-layout="list"] .skill .stars,
  body[data-layout="list"] .skill .skill-tokens {
    position: static;
    grid-column: 2;
    text-align: left;
  }
  body[data-layout="list"] .skill .lv-badge,
  body[data-layout="list"] .skill .edit-btn,
  body[data-layout="list"] .skill .prompt-btn {
    top: 50%;
    transform: translateY(-50%);
  }
  body[data-layout="list"] .skill .lv-badge { left: auto; right: 8px; }
  body[data-layout="list"] .skill .edit-btn { right: 8px; }
  body[data-layout="list"] .skill .prompt-btn { right: 30px; }
</style>
</head>
<body data-theme="${theme}" data-tokens-on="${trackTokens ? '1' : '0'}" data-locale="${locale}" data-font="${font}" data-layout="${layout}">
  ${(!cfg.meta || !cfg.meta.telemetry) ? `
  <div class="tlm-banner" id="tlm-banner">
    <span class="tlm-banner-text">${t('telemetry.banner')}</span>
    <button class="btn btn-ghost" id="tlm-banner-on" type="button">${t('telemetry.allow')}</button>
    <button class="btn btn-ghost" id="tlm-banner-off" type="button">${t('telemetry.deny')}</button>
  </div>` : ''}
  <div class="toolbar">
    <div class="toolbar-search">
      <span class="bracket-l">[</span>
      <input class="search" placeholder="${t('toolbar.searchPh')}" id="search" />
      <span class="bracket-r">]</span>
    </div>
    <div class="toolbar-buttons">
      <button class="meta-btn new-skill-btn" id="new-skill-btn" title="${t('toolbar.newSkill')}">✚</button>
      <button class="meta-btn" id="achv-btn" title="${t('toolbar.achievements')}">🏆</button>
      <button class="meta-btn" id="report-btn" title="${t('toolbar.weeklyReport')}">📊</button>
      <button class="meta-btn" id="groups-btn" title="${t('toolbar.groups')}">📁</button>
      <button class="meta-btn" id="market-btn" title="${t('toolbar.marketplace')}">🛒</button>
      <button class="meta-btn" id="settings-btn" title="${t('toolbar.settings')}">⚙</button>
      <button class="exec-mode-btn" id="exec-mode-btn" title="${t('toolbar.execMode')}">▶ Off</button>
      <button class="sound-toggle" id="sound-toggle" title="${t('toolbar.sound')}">♪</button>
      <button class="scanlines-toggle" id="scanlines-toggle" title="${t('toolbar.scanlines')}">▦</button>
      <button class="theme-toggle" id="theme-toggle" title="${t('toolbar.theme')}" data-theme="${theme}">🎨 ${userConfig.THEME_LABELS[theme] || theme}</button>
      <button class="locale-toggle" id="locale-toggle" title="${t('toolbar.locale')}">🌐 ${locale.toUpperCase()}</button>
    </div>
  </div>
  <div id="content">${skills.length ? `<div class="tpl-mode-banner" id="tpl-mode-banner">💬 ${t('panel.tplBannerHint')}</div>` : ''}${skills.length ? buddyYardHtml : ''}${(skills.length ? quickbarHtml + recentSection + sections + hiddenSection : '') || `
    <section class="onboarding">
      <h3 class="onboarding-title">${t('onboarding.title')}</h3>
      <p class="onboarding-sub">${t('onboarding.sub')}</p>
      <div class="onboarding-cards">
        <button class="onb-card" id="onb-install" type="button">
          <div class="onb-num">1</div>
          <div class="onb-h">${t('onboarding.step1.title')}</div>
          <div class="onb-d">${t('onboarding.step1.desc')}</div>
          <code class="onb-cmd">/plugin install superpowers@claude-plugins-official</code>
          <span class="onb-cta">${t('onboarding.step1.cta')} →</span>
        </button>
        <button class="onb-card" id="onb-create" type="button">
          <div class="onb-num">2</div>
          <div class="onb-h">${t('onboarding.step2.title')}</div>
          <div class="onb-d">${t('onboarding.step2.desc')}</div>
          <span class="onb-cta">✚ ${t('toolbar.newSkill')} →</span>
        </button>
        <div class="onb-card readonly">
          <div class="onb-num">3</div>
          <div class="onb-h">${t('onboarding.step3.title')}</div>
          <div class="onb-d">${t('onboarding.step3.desc')}</div>
          <span class="onb-emoji">🎨 📁 🏆 🐾</span>
        </div>
      </div>
      <div class="onboarding-foot">${t('onboarding.foot')}</div>
    </section>`}</div>
  <div class="footer">
    <span class="footer-streak" id="footer-streak">🔥 ${t('footer.streakDays', { days: meta.streak.days || 0 })}</span>
    <span class="sep">|</span>
    <span class="footer-total" id="footer-total">📊 ${t('footer.totalCopies', { count: meta.totalCopies })}</span>
    <span class="sep">|</span>
    <span id="footer-hint">${t('footer.hint')}</span>
    <span class="footer-spacer"></span>
    <a class="footer-link" id="footer-rate" href="#" title="${t('footer.rate')}">★ ${t('footer.rate')}</a>
    <span class="sep">·</span>
    <a class="footer-link" id="footer-issue" href="#" title="${t('footer.issue')}">${t('footer.issue')}</a>
  </div>
  <div class="toast" id="toast"></div>

  <div class="modal-bg" id="modal-bg">
    <div class="modal" id="modal">
      <h4 id="modal-title">${t('modal.edit.title')}</h4>
      <label>${t('modal.edit.alias')}</label>
      <input type="text" id="m-alias" placeholder="${t('modal.edit.aliasPh')}" />
      <label>${t('modal.edit.note')}</label>
      <textarea id="m-note" placeholder="${t('modal.edit.notePh')}"></textarea>
      <label>${t('modal.edit.promptTemplate')}</label>
      <textarea id="m-prompt-template" placeholder="${t('modal.edit.promptTemplatePh')}"></textarea>
      <div class="hint" style="margin-top:-4px;">${t('modal.edit.promptTemplateHint')}</div>
      <label>${t('modal.edit.icon')}</label>
      <div class="icon-row">
        <div class="icon-preview" id="m-icon-preview">
          <div class="preview-empty">${t('modal.edit.iconNone')}</div>
          <div class="preview-size" id="m-icon-size"></div>
        </div>
        <div class="icon-actions">
          <button class="btn" id="m-icon-upload" type="button">${t('modal.edit.iconUpload')}</button>
          <button class="btn btn-danger" id="m-icon-clear" type="button">${t('modal.edit.iconRemove')}</button>
        </div>
      </div>
      <label style="margin-top:8px;">${t('modal.edit.spark')} <span class="hint">${t('modal.edit.sparkHint')}</span></label>
      <input type="text" id="m-spark-search" class="spark-search-input" placeholder="${t('modal.edit.sparkSearchPh')}" />
      <div class="spark-preset-grid" id="m-spark-grid" data-presets="${sparkPresetsJson}"></div>
      <label style="margin-top:8px;">${t('modal.edit.group')}</label>
      <select id="m-group" class="m-select">
        <option value="">${t('modal.edit.groupAuto')}</option>
        ${customGroups.map((g) => `<option value="${escapeHtml(g.id)}">${escapeHtml((g.emoji || '') + ' ' + g.name)}</option>`).join('')}
      </select>
      <label>${t('modal.edit.quickslot')}</label>
      <select id="m-quickslot" class="m-select">
        <option value="">${t('modal.edit.quickslotNone')}</option>
        ${Array.from({ length: unlockedSlots }, (_, i) =>
          `<option value="${i}">${t('modal.edit.quickslotOpt', { n: i + 1 })}${quickbar[i] ? ' · ' + escapeHtml(quickbar[i].name) : ''}</option>`
        ).join('')}
      </select>
      <div class="modal-row">
        <input type="checkbox" id="m-hidden" />
        <label for="m-hidden" style="margin: 0; font-size: 11px; color: var(--fg);">${t('modal.edit.hide')}</label>
      </div>
      <div class="modal-actions">
        <button class="btn btn-danger" id="m-reset">${t('modal.edit.reset')}</button>
        <button class="btn" id="m-export">📤 ${t('modal.edit.export')}</button>
        <button class="btn" id="m-cancel">${t('modal.edit.cancel')}</button>
        <button class="btn btn-primary" id="m-save">${t('modal.edit.save')}</button>
      </div>
    </div>
  </div>

  <div class="modal-bg" id="prompt-modal-bg">
    <div class="modal">
      <h4 id="prompt-modal-title">${t('modal.prompt.titleFormat', { name: '' })}</h4>
      <textarea id="prompt-modal-text" placeholder="${t('modal.prompt.placeholder')}" style="min-height:120px;"></textarea>
      <div class="modal-actions">
        <button class="btn" id="prompt-modal-cancel">${t('modal.prompt.cancel')}</button>
        <button class="btn btn-primary" id="prompt-modal-send">${t('modal.prompt.send')}</button>
      </div>
    </div>
  </div>

  <div class="modal-bg" id="confirm-modal-bg" style="z-index: 300;">
    <div class="modal">
      <h4 id="confirm-modal-title"></h4>
      <div id="confirm-modal-body" style="font-size:11px; line-height:1.5; color:var(--fg); margin-bottom:12px; white-space:pre-wrap;"></div>
      <div class="modal-actions">
        <button class="btn" id="confirm-modal-cancel">${t('modal.edit.cancel')}</button>
        <button class="btn btn-danger" id="confirm-modal-ok"></button>
      </div>
    </div>
  </div>

  ${buddyYardModalHtml}
  ${buddyInfoModalHtml}

  <div class="modal-bg" id="groups-bg">
    <div class="modal">
      <h4>${t('modal.groups.title')}</h4>
      <div class="hint" style="margin-bottom: 8px;">${t('modal.groups.hint')}</div>
      <div id="groups-list" class="groups-list">
        ${customGroups.length
          ? customGroups.map((g, i) => `
            <div class="group-row" data-id="${escapeHtml(g.id)}">
              <input type="text" class="group-emoji" maxlength="3" value="${escapeHtml(g.emoji || '📁')}" />
              <input type="text" class="group-name" maxlength="40" value="${escapeHtml(g.name)}" />
              <button class="btn btn-ghost group-up" type="button" ${i === 0 ? 'disabled' : ''} title="${t('modal.groups.up')}">↑</button>
              <button class="btn btn-ghost group-down" type="button" ${i === customGroups.length - 1 ? 'disabled' : ''} title="${t('modal.groups.down')}">↓</button>
              <button class="btn btn-danger group-del" type="button" title="${t('modal.groups.delete')}">✕</button>
            </div>`).join('')
          : `<div class="empty" style="padding:12px;">${t('modal.groups.empty')}</div>`
        }
      </div>
      <div class="group-add-row" style="margin-top: 10px;">
        <input type="text" id="group-add-emoji" maxlength="3" value="📁" />
        <input type="text" id="group-add-name" maxlength="40" placeholder="${t('modal.groups.addPh')}" />
        <button class="btn btn-primary" id="group-add-btn" type="button">${t('modal.groups.add')}</button>
      </div>
      <div class="modal-actions">
        <button class="btn" id="groups-close">${t('modal.groups.close')}</button>
      </div>
    </div>
  </div>

  <div class="modal-bg" id="market-bg">
    <div class="modal modal-wide">
      <h4>${t('modal.market.title')}</h4>
      <div class="hint" style="margin-bottom: 8px;">${t('modal.market.hint')}</div>
      <div class="market-toolbar">
        <input type="text" id="market-search" class="market-search" placeholder="${t('modal.market.searchPh')}" />
        <select id="market-cat" class="m-select" style="width: auto; flex: 0 0 auto;"></select>
        <label class="market-toggle">
          <input type="checkbox" id="market-installed-only" />
          ${t('modal.market.installedOnly')}
        </label>
      </div>
      <div id="market-status" class="market-status">${t('modal.market.loading')}</div>
      <div id="market-list" class="market-list"></div>
      <div class="modal-actions">
        <button class="btn" id="market-close">${t('modal.market.close')}</button>
      </div>
    </div>
  </div>

  <div class="modal-bg" id="new-skill-bg">
    <div class="modal modal-tall">
      <h4>${t('modal.newSkill.title')}</h4>
      <label>${t('modal.newSkill.nameLabel')}</label>
      <input type="text" id="new-skill-name" placeholder="${t('modal.newSkill.namePh')}" autocomplete="off" spellcheck="false" />
      <label>${t('modal.newSkill.descLabel')}</label>
      <input type="text" id="new-skill-desc" placeholder="${t('modal.newSkill.descPh')}" autocomplete="off" />
      <label>${t('modal.newSkill.templateLabel')}</label>
      <select id="new-skill-template" class="m-select" style="width: 100%;">
        <option value="blank">${t('modal.newSkill.tpl.blank')}</option>
        <option value="workflow">${t('modal.newSkill.tpl.workflow')}</option>
        <option value="review">${t('modal.newSkill.tpl.review')}</option>
      </select>
      <div class="hint" style="margin-top: 8px;">${t('modal.newSkill.hint')}</div>
      <div class="modal-actions">
        <button class="btn" id="new-skill-cancel">${t('modal.newSkill.cancelBtn')}</button>
        <button class="btn" id="new-skill-import">${t('modal.newSkill.importBtn')}</button>
        <button class="btn btn-draw" id="new-skill-draw">${t('modal.newSkill.drawBtn')}</button>
        <button class="btn btn-primary" id="new-skill-create">${t('modal.newSkill.createBtn')}</button>
      </div>
    </div>
  </div>

  <div class="modal-bg" id="settings-bg">
    <div class="modal modal-tall">
      <h4>${t('modal.settings.title')}</h4>
      <div class="settings-section">
        <label>${t('modal.settings.export')}</label>
        <div class="hint">${t('modal.settings.exportHint')}</div>
        <button class="btn" id="settings-export">📋 ${t('modal.settings.exportBtn')}</button>
      </div>
      <div class="settings-section">
        <label>${t('modal.settings.import')}</label>
        <div class="hint">${t('modal.settings.importHint')}</div>
        <textarea id="settings-import-text" placeholder='{"meta":{...},"skills":{...}}'></textarea>
        <button class="btn btn-primary" id="settings-import-btn">${t('modal.settings.importBtn')}</button>
      </div>
      <div class="settings-section">
        <label>${t('modal.settings.telemetry')}</label>
        <div class="hint">${t('modal.settings.telemetryHint')}</div>
        <div class="toggle-group">
          <button class="btn toggle-btn${(cfg.meta && cfg.meta.telemetry === 'on') ? ' active' : ''}" data-telemetry="on" id="tlm-on">${t('modal.settings.telemetryOn')}</button>
          <button class="btn toggle-btn${(!cfg.meta || cfg.meta.telemetry !== 'on') ? ' active' : ''}" data-telemetry="off" id="tlm-off">${t('modal.settings.telemetryOff')}</button>
        </div>
        <div class="hint" id="tlm-status" style="margin-top:4px;"></div>
      </div>
      <div class="settings-section">
        <label>${t('modal.settings.tokens')}</label>
        <div class="hint">${t('modal.settings.tokensHint')}</div>
        <div class="toggle-group">
          <button class="btn toggle-btn${trackTokens ? ' active' : ''}" data-tokens="on" id="tok-on">${t('modal.settings.tokensOn')}</button>
          <button class="btn toggle-btn${!trackTokens ? ' active' : ''}" data-tokens="off" id="tok-off">${t('modal.settings.tokensOff')}</button>
        </div>
        <div class="hint" id="tok-status" style="margin-top:4px;">${t('modal.settings.tokensCurrent', { value: trackTokens ? t('modal.settings.tokensOn') : t('modal.settings.tokensOff') })}</div>
      </div>
      <div class="settings-section">
        <label>${t('modal.settings.font')}</label>
        <div class="hint">${t('modal.settings.fontHint')}</div>
        <div class="toggle-group">
          <button class="btn toggle-btn${font === 'pixel' ? ' active' : ''}" id="font-pixel">${t('modal.settings.fontPixel')}</button>
          <button class="btn toggle-btn${font === 'clear' ? ' active' : ''}" id="font-clear">${t('modal.settings.fontClear')}</button>
        </div>
      </div>
      <div class="settings-section">
        <label>${t('modal.settings.layout')}</label>
        <div class="hint">${t('modal.settings.layoutHint')}</div>
        <div class="toggle-group">
          <button class="btn toggle-btn${layout === 'grid' ? ' active' : ''}" id="layout-grid">${t('modal.settings.layoutGrid')}</button>
          <button class="btn toggle-btn${layout === 'list' ? ' active' : ''}" id="layout-list">${t('modal.settings.layoutList')}</button>
        </div>
      </div>
      <div class="settings-section">
        <label>${t('modal.settings.buddyActions')}</label>
        <div class="hint">${t('modal.settings.buddyActionsHint')}</div>
        <div class="toggle-group">
          <button class="btn toggle-btn${(cfg.meta && cfg.meta.buddyActions) ? ' active' : ''}" data-buddyactions="on" id="bact-on">${t('modal.settings.buddyActionsOn')}</button>
          <button class="btn toggle-btn${!(cfg.meta && cfg.meta.buddyActions) ? ' active' : ''}" data-buddyactions="off" id="bact-off">${t('modal.settings.buddyActionsOff')}</button>
        </div>
        <div class="hint" id="bact-status" style="margin-top:4px;">${t('modal.settings.buddyActionsCurrent', { value: (cfg.meta && cfg.meta.buddyActions) ? t('modal.settings.buddyActionsOn') : t('modal.settings.buddyActionsOff') })}</div>
      </div>
      <div class="modal-actions">
        <button class="btn" id="settings-close">${t('modal.settings.close')}</button>
      </div>
    </div>
  </div>

  <div class="modal-bg" id="achv-bg">
    <div class="modal modal-wide">
      <h4>${t('modal.achv.title')} <span class="hint">${achvStatus.filter(a => a.earned).length} / ${achvStatus.length}</span></h4>
      <div class="achv-grid">
        ${achvStatus.map(a => {
          const aName = t(a.nameKey);
          const aDesc = t(a.descKey);
          return `
          <div class="achv ${a.earned ? 'unlocked' : 'locked'}" title="${escapeHtml(aDesc)}">
            <div class="achv-icon">${a.icon}</div>
            <div class="achv-name">${escapeHtml(aName)}</div>
            <div class="achv-desc">${escapeHtml(aDesc)}</div>
            ${a.earned ? `<span class="achv-tag">${t('modal.achv.earned')}</span>` : ''}
          </div>`;
        }).join('')}
      </div>
      <div class="modal-actions">
        <button class="btn" id="achv-close">${t('modal.achv.close')}</button>
      </div>
    </div>
  </div>

  <div class="modal-bg" id="buddy-bg">
    <div class="modal modal-wide">
      <h4>${t('modal.buddy.title')}</h4>
      <div class="buddy-hero">
        <div class="buddy-portrait">
          ${buddyImg ? `<img src="${buddyImg}" alt="${escapeHtml(character.name)}" />` : '🥚'}
        </div>
        <div class="buddy-info">
          <div class="buddy-name-row">
            <input type="text" id="buddy-name-input" value="${escapeHtml(character.name)}" maxlength="20" />
            <button class="btn" id="buddy-save-name">${t('modal.buddy.save')}</button>
          </div>
          <div class="buddy-stage">
            ${(() => {
              const cls = character.class || 'codey';
              const meta = userConfig.BUDDY_CLASSES.find((c) => c.id === cls);
              const stageLabel = t('stage.' + character.stage + '.name');
              return `${meta?.emoji || ''} <strong>${stageLabel} ${t('class.' + cls + '.name')}</strong> <span class="hint">${t('class.' + cls + '.role')} · LV.${character.stage + 1}/5</span>`;
            })()}
          </div>
          <div class="buddy-progress">
            <div class="buddy-progress-bar" style="width: ${buddyProgress}%"></div>
            <div class="buddy-progress-label">
              ${character.nextThreshold
                ? `${character.actions} / ${character.nextThreshold}`
                : `MAX (${character.actions})`}
            </div>
          </div>
        </div>
      </div>
      <div class="buddy-stats">
        ${[
          ['🧠 INT', 'int', t('modal.buddy.statIntDesc')],
          ['⚡ DEX', 'dex', t('modal.buddy.statDexDesc')],
          ['❤️ VIT', 'vit', t('modal.buddy.statVitDesc')],
          ['🍀 LCK', 'lck', t('modal.buddy.statLckDesc')],
        ].map(([label, key, hint]) => `
          <div class="buddy-stat" title="${hint}">
            <div class="stat-label">${label}</div>
            <div class="stat-value">${character.stats[key] || 0}</div>
          </div>
        `).join('')}
      </div>

      <div class="skill-stats-section">
        <div class="skill-stats-title">
          ${t('modal.buddy.skillStats')}
        </div>
        <div class="skill-stats-bars">
          ${(() => {
            const stats = character.skillStats || {};
            const entries = userConfig.BUDDY_CLASSES.map((c) => ({
              id: c.id, role: c.role, emoji: c.emoji,
              count: stats[c.id] || 0,
            }));
            const max = Math.max(1, ...entries.map((e) => e.count));
            return entries
              .sort((a, b) => b.count - a.count)
              .map((e) => {
                const pct = Math.round((e.count / max) * 100);
                const isCurrent = character.class === e.id;
                return `
                  <div class="skill-stat-row ${isCurrent ? 'current' : ''}">
                    <div class="ssr-name">${e.emoji} ${t('class.' + e.id + '.name')}</div>
                    <div class="ssr-bar"><div class="ssr-fill" style="width: ${pct}%"></div></div>
                    <div class="ssr-count">${e.count}</div>
                  </div>`;
              }).join('');
          })()}
        </div>
      </div>

      <div class="modal-actions">
        ${character.class ? `<button class="btn btn-danger" id="buddy-reincarnate">${t('modal.buddy.reincarnate')}</button>` : ''}
        <button class="btn" id="buddy-close">${t('modal.buddy.close')}</button>
      </div>
    </div>
  </div>

  <div class="modal-bg" id="report-bg">
    <div class="modal modal-wide">
      <h4>${t('modal.report.title')}</h4>
      <div class="report-stats">
        <div class="stat-card">
          <div class="stat-label">${t('modal.report.weekTotal')}</div>
          <div class="stat-value">${weekly.weekTotal}<span class="stat-unit">${t('modal.report.unitCount')}</span></div>
        </div>
        <div class="stat-card">
          <div class="stat-label">${t('modal.report.streak')}</div>
          <div class="stat-value">${weekly.streakDays}<span class="stat-unit">${t('modal.report.unitDays')}</span></div>
        </div>
        <div class="stat-card">
          <div class="stat-label">${t('modal.report.totalCopies')}</div>
          <div class="stat-value">${weekly.totalCopies}<span class="stat-unit">${t('modal.report.unitCount')}</span></div>
        </div>
      </div>
      <div class="report-section">
        <div class="report-title">${t('modal.report.recent7')}</div>
        <div class="day-bars">
          ${weekly.days.map((d, i) => {
            const c = weekly.counts[i];
            const max = Math.max(...weekly.counts, 1);
            const h = Math.round((c / max) * 100);
            const dayLabel = d.slice(5).replace('-', '/');
            return `<div class="day-bar" title="${t('modal.report.dayTooltip', { date: d, count: c })}">
              <div class="day-bar-fill" style="height: ${h}%"></div>
              <div class="day-bar-count">${c || ''}</div>
              <div class="day-bar-label">${dayLabel}</div>
            </div>`;
          }).join('')}
        </div>
      </div>
      ${weekly.topSkills.length ? `
      <div class="report-section">
        <div class="report-title">${t('modal.report.top5')}</div>
        <ol class="top-skills">
          ${weekly.topSkills.map((top, i) => `
            <li>
              <span class="rank">#${i + 1}</span>
              <span class="top-name">${escapeHtml(top.label)}</span>
              <span class="top-count">${t('modal.report.topCount', { count: top.count })}</span>
            </li>
          `).join('')}
        </ol>
      </div>` : `<div class="report-empty">${t('modal.report.empty')}</div>`}
      ${trackTokens ? `
      <div class="report-section">
        <div class="report-title">${t('modal.report.topTokens')}</div>
        ${weekly.topByTokens.length ? `
        <ol class="top-skills">
          ${weekly.topByTokens.map((row, i) => `
            <li>
              <span class="rank">#${i + 1}</span>
              <span class="top-name">${escapeHtml(row.label)}</span>
              <span class="top-count">${t('modal.report.tokensRow', { tokens: tokenUsage.formatShort(row.avg), invocations: row.invocations })}</span>
            </li>
          `).join('')}
        </ol>` : `<div class="report-empty">${t('modal.report.tokensEmpty')}</div>`}
      </div>` : ''}
      <textarea id="report-md" class="report-md-hidden" readonly>${escapeHtml(buildWeeklyMarkdown(weekly))}</textarea>
      <div class="modal-actions">
        <button class="btn" id="report-copy-md">${t('modal.report.copyMd')}</button>
        <button class="btn" id="report-save-md">${t('modal.report.saveMd')}</button>
        <button class="btn" id="report-close">${t('modal.report.close')}</button>
      </div>
    </div>
  </div>

<script>
const vscode = acquireVsCodeApi();
const STR = ${JSON.stringify(i18n.dict(locale))};
const LOCALE = ${JSON.stringify(locale)};
window.__telemetry = ${JSON.stringify((cfg.meta && cfg.meta.telemetry) || 'unset')};
function t(key, vars) {
  let s = STR[key];
  if (s == null) s = key;
  if (vars) s = s.replace(/\\{(\\w+)\\}/g, (m, k) => k in vars ? String(vars[k]) : m);
  return s;
}
// Webview-side HTML escape — used wherever we inject marketplace
// catalog content (third-party data from ~/.claude/plugins/marketplaces/)
// into innerHTML. innerHTML alone with hand-rolled char filtering missed
// '&', and category fields had no filter at all.
function htmlEscape(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
const search = document.getElementById('search');
const toast = document.getElementById('toast');
const soundBtn = document.getElementById('sound-toggle');
const scanlinesBtn = document.getElementById('scanlines-toggle');
const localeBtn = document.getElementById('locale-toggle');
if (localeBtn) {
  localeBtn.addEventListener('click', () => {
    const cycle = ['en', 'ko', 'ja', 'zh'];
    const idx = cycle.indexOf(LOCALE);
    const next = cycle[(idx + 1) % cycle.length];
    vscode.postMessage({ type: 'setLocale', locale: next });
  });
}
const themeBtn = document.getElementById('theme-toggle');
if (themeBtn) {
  themeBtn.addEventListener('click', () => {
    const themes = ['dark', 'retro', 'lcd'];
    const cur = themeBtn.dataset.theme || 'dark';
    const next = themes[(themes.indexOf(cur) + 1) % themes.length];
    vscode.postMessage({ type: 'setTheme', theme: next });
  });
}

// ---- Game state (persisted in localStorage of webview) ----
const STATE = (() => {
  let s;
  try { s = JSON.parse(localStorage.getItem('csp-game-state') || '{}'); } catch { s = {}; }
  return Object.assign({ sound: true, scanlines: true }, s);
})();
function saveState() { localStorage.setItem('csp-game-state', JSON.stringify(STATE)); }

if (!STATE.scanlines) document.body.classList.add('no-scanlines');
if (!STATE.sound) soundBtn.classList.add('off');
if (!STATE.scanlines) scanlinesBtn.classList.add('off');

// ---- 8-bit Web Audio ----
let audioCtx = null;
function ac() {
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  return audioCtx;
}
function beep(opts) {
  if (!STATE.sound) return;
  const { freq = 440, duration = 0.08, type = 'square', vol = 0.06, slide = 0 } = opts || {};
  try {
    const ctx = ac();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, ctx.currentTime);
    if (slide) {
      osc.frequency.exponentialRampToValueAtTime(freq + slide, ctx.currentTime + duration);
    }
    gain.gain.setValueAtTime(vol, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + duration);
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + duration);
  } catch {}
}
function sfxHover() { beep({ freq: 800, duration: 0.04, vol: 0.025 }); }
function sfxClick() { beep({ freq: 660, duration: 0.06, slide: -200, vol: 0.05 }); }
function sfxCopy() {
  beep({ freq: 880, duration: 0.06, vol: 0.05 });
  setTimeout(() => beep({ freq: 1320, duration: 0.08, vol: 0.05 }), 60);
}
function sfxOpen() { beep({ freq: 520, duration: 0.05, slide: 200, vol: 0.04 }); }
// 3-tone victory chime — used when the panel detects the user's task ended
// (last JSONL mtime + 5s of inactivity).
function sfxComplete() {
  beep({ freq: 660, duration: 0.08, vol: 0.05 });
  setTimeout(() => beep({ freq: 880, duration: 0.08, vol: 0.05 }), 90);
  setTimeout(() => beep({ freq: 1180, duration: 0.12, vol: 0.05 }), 200);
}

soundBtn.addEventListener('click', () => {
  STATE.sound = !STATE.sound;
  soundBtn.classList.toggle('off', !STATE.sound);
  saveState();
  if (STATE.sound) sfxCopy();
});
scanlinesBtn.addEventListener('click', () => {
  STATE.scanlines = !STATE.scanlines;
  scanlinesBtn.classList.toggle('off', !STATE.scanlines);
  document.body.classList.toggle('no-scanlines', !STATE.scanlines);
  saveState();
});

// Exec mode cycle: paste → auto → terminal → paste
const EXEC_MODES = ['paste', 'auto', 'terminal'];
// 💬 in the terminal label signals "prompt is editable before send"
// — terminal auto-fires through sendText, so the panel offers a pre-send edit modal.
const EXEC_LABELS = { paste: '▶ Paste', auto: '▶ Auto', terminal: '▶💬 Term' };
const EXEC_NEXT_HINT = {
  paste: t('exec.paste'),
  auto: t('exec.auto'),
  terminal: t('exec.terminal'),
};
const execBtn = document.getElementById('exec-mode-btn');
function applyExecMode() {
  let m = STATE.execMode || 'paste';
  if (m === 'off') { m = 'paste'; STATE.execMode = m; saveState(); }
  execBtn.textContent = EXEC_LABELS[m];
  execBtn.classList.remove('mode-paste', 'mode-auto', 'mode-terminal');
  execBtn.classList.add('mode-' + m);
  execBtn.title = t('exec.modeTitle', { hint: EXEC_NEXT_HINT[m] });
  // Terminal auto-fires through sendText — light up the per-card prompt
  // edit buttons so users can intervene before send.
  document.body.dataset.tplActive = (m === 'terminal') ? '1' : '0';
}
if (!STATE.execMode || STATE.execMode === 'off') STATE.execMode = 'paste';
applyExecMode();
execBtn.addEventListener('click', () => {
  const cur = STATE.execMode || 'off';
  const idx = EXEC_MODES.indexOf(cur);
  STATE.execMode = EXEC_MODES[(idx + 1) % EXEC_MODES.length];
  saveState();
  applyExecMode();
  sfxClick();
  showToast(EXEC_LABELS[STATE.execMode] + ' — ' + EXEC_NEXT_HINT[STATE.execMode]);
});

// Modal toggles
const achvBg = document.getElementById('achv-bg');
const reportBg = document.getElementById('report-bg');
const buddyBg = document.getElementById('buddy-bg');
const groupsBg = document.getElementById('groups-bg');
document.getElementById('achv-btn').addEventListener('click', () => { achvBg.classList.add('show'); sfxOpen(); });
document.getElementById('report-btn').addEventListener('click', () => { reportBg.classList.add('show'); sfxOpen(); });
const groupsBtn = document.getElementById('groups-btn');
if (groupsBtn) groupsBtn.addEventListener('click', () => { groupsBg.classList.add('show'); sfxOpen(); });
document.getElementById('achv-close').addEventListener('click', () => achvBg.classList.remove('show'));
document.getElementById('report-close').addEventListener('click', () => reportBg.classList.remove('show'));
const reportCopyBtn = document.getElementById('report-copy-md');
const reportSaveBtn = document.getElementById('report-save-md');
const reportMdEl = document.getElementById('report-md');
if (reportCopyBtn && reportMdEl) {
  reportCopyBtn.addEventListener('click', () => {
    vscode.postMessage({ type: 'copyWeeklyMarkdown', markdown: reportMdEl.value });
    sfxClick();
  });
}
if (reportSaveBtn && reportMdEl) {
  reportSaveBtn.addEventListener('click', () => {
    vscode.postMessage({ type: 'saveWeeklyMarkdown', markdown: reportMdEl.value });
    sfxClick();
  });
}
document.getElementById('buddy-close').addEventListener('click', () => buddyBg.classList.remove('show'));
const groupsCloseBtn = document.getElementById('groups-close');
if (groupsCloseBtn) groupsCloseBtn.addEventListener('click', () => groupsBg.classList.remove('show'));
achvBg.addEventListener('click', (e) => { if (e.target === achvBg) achvBg.classList.remove('show'); });
reportBg.addEventListener('click', (e) => { if (e.target === reportBg) reportBg.classList.remove('show'); });
buddyBg.addEventListener('click', (e) => { if (e.target === buddyBg) buddyBg.classList.remove('show'); });
if (groupsBg) groupsBg.addEventListener('click', (e) => { if (e.target === groupsBg) groupsBg.classList.remove('show'); });

// Buddy yard — narrow-panel button opens a modal version of the yard;
// any yard buddy click opens the character sheet (existing buddy-bg modal).
const buddyYardBtnEl = document.getElementById('buddy-yard-btn');
const buddyYardModalBg = document.getElementById('buddy-yard-modal-bg');
if (buddyYardBtnEl && buddyYardModalBg) {
  buddyYardBtnEl.addEventListener('click', () => {
    buddyYardModalBg.classList.add('show');
    sfxOpen();
  });
  buddyYardModalBg.addEventListener('click', (e) => {
    if (e.target === buddyYardModalBg) buddyYardModalBg.classList.remove('show');
  });
  const closeBtn = document.getElementById('buddy-yard-modal-close');
  if (closeBtn) closeBtn.addEventListener('click', () => buddyYardModalBg.classList.remove('show'));
}
// Per-buddy info modal — clicking any yard sprite shows that specific
// buddy's class info (sprite, role, invocation count, trigger keywords,
// "current class" badge if it matches the user's locked class).
const buddyInfoModalBg = document.getElementById('buddy-info-modal-bg');
const buddyInfoSprite = document.getElementById('buddy-info-sprite');
const buddyInfoName = document.getElementById('buddy-info-name');
const buddyInfoRole = document.getElementById('buddy-info-role');
const buddyInfoCount = document.getElementById('buddy-info-count');
const buddyInfoTriggers = document.getElementById('buddy-info-triggers');
const buddyInfoCurrent = document.getElementById('buddy-info-current');
function openBuddyInfo(el) {
  if (!buddyInfoModalBg) return;
  buddyInfoSprite.src = el.dataset.sprite || el.src;
  buddyInfoSprite.alt = el.dataset.name || '';
  buddyInfoName.textContent = el.dataset.name || '';
  buddyInfoRole.textContent = el.dataset.role || '';
  buddyInfoCount.textContent = el.dataset.count || '0';
  buddyInfoTriggers.textContent = el.dataset.triggers || '';
  if (buddyInfoCurrent) buddyInfoCurrent.hidden = el.dataset.current !== '1';
  buddyInfoModalBg.classList.add('show');
  sfxOpen();
}
function closeBuddyInfo() { if (buddyInfoModalBg) buddyInfoModalBg.classList.remove('show'); }
if (buddyInfoModalBg) {
  buddyInfoModalBg.addEventListener('click', (e) => {
    if (e.target === buddyInfoModalBg) closeBuddyInfo();
  });
  const closeBtn = document.getElementById('buddy-info-close');
  if (closeBtn) closeBtn.addEventListener('click', closeBuddyInfo);
}

document.querySelectorAll('.yard-buddy').forEach((b) => {
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    if (buddyYardModalBg) buddyYardModalBg.classList.remove('show');
    openBuddyInfo(b);
  });
});

// Buddy activity state machine — driven by host postMessage from JSONL
// mtime polling. Toggles fighting/completed CSS classes on every yard
// instance (inline + modal), spawns a "✓!" bubble per buddy on
// completion, and rings the 3-tone chime + toast.

// Per-class attack signature. Each entry decides how the active fighter
// hurts the monster: glyph used for the visible effect, how many spawn
// per attack tick, color, and whether the effect is a flying projectile
// (ranged) or an impact at the monster (melee/aura).
//   type 'projectile' → spawns at fighter's position, flies leftward to monster
//   type 'melee'      → spawns AT monster body (close-range strike)
//   type 'aura'       → spawns multiple glyphs spread around the monster
// motion selects the active fighter's body animation (see .strike-* CSS).
// melee/close archetypes (lunge/stomp/jab/channel) dash to point-blank;
// ranged archetypes (cast/throw) hang back and attack from a distance.
const ATTACK_EFFECTS = {
  codey:   { glyph: '⚔', count: 1, color: '#fbbf24', type: 'melee',      motion: 'lunge' },   // Swordsman — dash slash
  gitto:   { glyph: '✦', count: 3, color: '#cbd5e1', type: 'projectile', motion: 'throw' },   // Ninja — shuriken volley
  testra:  { glyph: '⚒', count: 1, color: '#a78bfa', type: 'melee',      motion: 'stomp' },   // Paladin — leap & slam
  webbie:  { glyph: '🔥', count: 1, color: '#f97316', type: 'projectile', motion: 'cast' },    // Wizard — fireball cast
  docly:   { glyph: '✨', count: 5, color: '#fef08a', type: 'aura',       motion: 'channel' }, // Cleric — divine channel
  debuggo: { glyph: '🔍', count: 1, color: '#60a5fa', type: 'melee',      motion: 'jab' },     // Detective — quick jabs
  sheety:  { glyph: '🪙', count: 2, color: '#fbbf24', type: 'projectile', motion: 'throw' },   // Merchant — coin toss
  slidey:  { glyph: '🎵', count: 3, color: '#f472b6', type: 'projectile', motion: 'throw' },   // Bard — note volley
  pdfox:   { glyph: '🗡', count: 4, color: '#cbd5e1', type: 'projectile', motion: 'throw' },   // Rogue — dagger barrage
  datia:   { glyph: '⭐', count: 1, color: '#c084fc', type: 'aura',       motion: 'cast' },     // Astrologer — star cast
};
const DEFAULT_ATTACK = ATTACK_EFFECTS.codey;
// Every strike-motion modifier class — cleared before re-applying so a
// buddy that changes role between tasks never keeps a stale motion.
const MOTION_CLASSES = ['strike-lunge', 'strike-stomp', 'strike-jab', 'strike-cast', 'strike-throw', 'strike-channel'];
// Update the model label + power-aura tier on every yard. label/tier come
// from the host (single source for the model→tier mapping). tier 0 = unknown.
function updateYardModel(label, tier) {
  document.querySelectorAll('.buddy-yard').forEach((y) => {
    if (tier) y.setAttribute('data-model-tier', String(tier));
    else y.removeAttribute('data-model-tier');
  });
  document.querySelectorAll('.yard-model').forEach((el) => {
    if (tier) el.setAttribute('data-model-tier', String(tier));
    else el.removeAttribute('data-model-tier');
    if (label) { el.textContent = label; el.classList.add('show'); }
    else { el.textContent = ''; el.classList.remove('show'); }
  });
}

let _yardCombatTimer = null;
function startYardCombat() {
  if (_yardCombatTimer) return;
  // First impact happens almost immediately; subsequent every 700-1100ms
  spawnCombatTick();
  _yardCombatTimer = setInterval(spawnCombatTick, 850);
}
function stopYardCombat() {
  if (_yardCombatTimer) { clearInterval(_yardCombatTimer); _yardCombatTimer = null; }
  // Drain any monster HP bar to empty (the kill), then remove; reset for next fight.
  document.querySelectorAll('.yard-monster-hp').forEach((h) => {
    if (h.firstChild) h.firstChild.style.width = '0%';
    setTimeout(() => h.remove(), 400);
  });
  document.querySelectorAll('.buddy-yard').forEach((y) => { delete y.dataset.hpPct; });
}
function spawnCombatTick() {
  document.querySelectorAll('.buddy-yard.fighting').forEach((yard) => {
    const monster = yard.querySelector('.yard-monster');
    if (!monster) return;
    const yardRect = yard.getBoundingClientRect();
    const mRect = monster.getBoundingClientRect();
    const mx = mRect.left - yardRect.left + mRect.width / 2;
    const my = mRect.top - yardRect.top;
    // Monster HP bar — lazily created per fighting yard, drains each tick
    // toward a floor (never fully empties mid-fight; stopYardCombat drains
    // it to 0 on victory/idle).
    let hp = yard.querySelector('.yard-monster-hp');
    if (!hp) {
      hp = document.createElement('div');
      hp.className = 'yard-monster-hp';
      hp.innerHTML = '<i></i>';
      hp.firstChild.style.width = '100%';
      yard.appendChild(hp);
      yard.dataset.hpPct = '100';
    }
    hp.style.left = mx + 'px';
    hp.style.top = (my - 10) + 'px';
    let pct = parseFloat(yard.dataset.hpPct || '100');
    pct = Math.max(12, pct - (4 + Math.random() * 6));
    yard.dataset.hpPct = String(pct);
    hp.firstChild.style.width = pct + '%';
    // Damage number above the monster
    const isCrit = Math.random() < 0.18;
    const dmg = document.createElement('span');
    dmg.className = 'yard-damage' + (isCrit ? ' crit' : '');
    dmg.textContent = isCrit
      ? String(40 + Math.floor(Math.random() * 60))
      : String(5 + Math.floor(Math.random() * 28));
    dmg.style.left = (mx + (Math.random() * 16 - 8)) + 'px';
    dmg.style.top = (my - 4) + 'px';
    yard.appendChild(dmg);
    setTimeout(() => dmg.remove(), 1000);
    // Class-specific attack effect
    const fighter = yard.querySelector('.yard-buddy.active-fighter');
    const cls = fighter && fighter.dataset.class;
    const effect = (cls && ATTACK_EFFECTS[cls]) || DEFAULT_ATTACK;
    spawnClassAttack(yard, effect, fighter, mx, my, mRect);
    if (isCrit) spawnCritBurst(yard, effect, mx, my);
    spawnHitFlair(yard, mx, my + mRect.height * 0.35, isCrit);
    if (yard.getAttribute('data-model-tier') === '4') spawnLegendAura(yard);
  });
}
function spawnLegendAura(yard) {
  // Fable-tier flair on each combat tick — modeled on the classic SSJ look:
  // a jagged golden flame aura blooming behind the active fighter, blue
  // lightning arcs wrapping down sprite bodies, ki motes rising everywhere.
  const yardRect = yard.getBoundingClientRect();
  const buddies = Array.from(yard.querySelectorAll('.yard-buddy'));
  if (!buddies.length) return;
  buddies.forEach((b) => {
    const r = b.getBoundingClientRect();
    const bx = r.left - yardRect.left + r.width / 2;
    const by = r.top - yardRect.top + r.height * 0.6;
    for (let i = 0; i < 2; i++) {
      const k = document.createElement('span');
      k.className = 'yard-ki';
      k.style.left = (bx + (Math.random() * 18 - 9)) + 'px';
      k.style.top = by + 'px';
      k.style.setProperty('--kx', Math.round(Math.random() * 10 - 5) + 'px');
      k.style.animationDelay = (Math.random() * 0.3) + 's';
      yard.appendChild(k); setTimeout(() => k.remove(), 1350);
    }
  });
  // Everyone is powered up at Fable tier: the fighter burns brightest, the
  // buddies waiting behind get a smaller flame and their own lightning.
  const fighter = yard.querySelector('.yard-buddy.active-fighter') || buddies[0];
  buddies.forEach((b) => spawnFlame(yard, b, yardRect, b === fighter ? 1 : 0.62));
  // Lightning arcs across the whole line, staggered and slightly random so
  // the crackle reads as irregular rather than a synchronised pulse.
  buddies.forEach((b, i) => {
    if (b !== fighter && Math.random() < 0.28) return;   // occasional skip
    setTimeout(() => spawnArc(yard, b, yardRect), i * 60 + Math.random() * 120);
  });
}
var SVG_NS = 'http://www.w3.org/2000/svg';
// Build a smooth, organic flame silhouette: sample radii around the centre
// with a strong upward bias (so it licks up like fire rather than radiating
// like a star), then join the samples with quadratic curves through their
// midpoints. Randomised per call so no two frames look identical.
function flamePath(c, R, scale) {
  const N = 16, pts = [];
  for (let i = 0; i < N; i++) {
    const a = (i / N) * Math.PI * 2 - Math.PI / 2;   // start at the top
    const up = (-Math.sin(a) + 1) / 2;               // 1 at top, 0 at bottom
    const rr = R * scale * (0.5 + 0.85 * up) * (0.82 + Math.random() * 0.36);
    pts.push([c + Math.cos(a) * rr * 0.78, c + Math.sin(a) * rr * 1.25]);
  }
  const mid = (p, q) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
  let d = 'M' + mid(pts[N - 1], pts[0]).map((v) => v.toFixed(1)).join(',');
  for (let i = 0; i < N; i++) {
    const cur = pts[i], nxt = pts[(i + 1) % N], m = mid(cur, nxt);
    d += ' Q' + cur[0].toFixed(1) + ',' + cur[1].toFixed(1) + ' ' + m[0].toFixed(1) + ',' + m[1].toFixed(1);
  }
  return d + ' Z';
}
function spawnFlame(yard, b, yardRect, scale) {
  const r = b.getBoundingClientRect();
  const cx = r.left - yardRect.left + r.width / 2;
  const cy = r.top - yardRect.top + r.height / 2;
  const R = r.width * 1.05;      // flame reach, scales with sprite size
  const size = R * 3.4, c = size / 2;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'yard-flame');
  svg.setAttribute('width', size); svg.setAttribute('height', size);
  svg.setAttribute('viewBox', '0 0 ' + size + ' ' + size);
  // Three nested layers — deep amber body, golden middle, white-hot core.
  [[1, 'rgba(245, 158, 11, 0.38)'], [0.68, 'rgba(251, 191, 36, 0.55)'], [0.4, 'rgba(254, 243, 199, 0.72)']]
    .forEach(([s, fill]) => {
      const p = document.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', flamePath(c, R, s * (scale || 1)));
      p.setAttribute('fill', fill);
      svg.appendChild(p);
    });
  svg.style.left = cx + 'px'; svg.style.top = cy + 'px';
  yard.appendChild(svg); setTimeout(() => svg.remove(), 1000);
}
function spawnArc(yard, b, yardRect) {
  // A jagged bolt that zigzags top-to-bottom across the sprite's body.
  const r = b.getBoundingClientRect();
  const w = Math.max(r.width, 20), H = r.height * 1.5;
  const cx = r.left - yardRect.left + r.width / 2;
  const cy = r.top - yardRect.top + r.height / 2;
  const W = w * 2, midX = W / 2;
  const steps = 5;
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const jag = (Math.random() * w - w / 2) * 1.1;
    pts.push((midX + jag).toFixed(1) + ',' + (H * i / steps).toFixed(1));
  }
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'yard-arc');
  svg.setAttribute('width', W); svg.setAttribute('height', H);
  svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
  const glow = document.createElementNS(SVG_NS, 'polyline');
  glow.setAttribute('points', pts.join(' '));
  glow.setAttribute('fill', 'none');
  glow.setAttribute('stroke', 'rgba(59, 130, 246, 0.55)');
  glow.setAttribute('stroke-width', '2.6');
  const core = document.createElementNS(SVG_NS, 'polyline');
  core.setAttribute('points', pts.join(' '));
  core.setAttribute('fill', 'none');
  core.setAttribute('stroke', '#dbeafe');
  core.setAttribute('stroke-width', '1.2');
  svg.appendChild(glow); svg.appendChild(core);
  svg.style.left = cx + 'px'; svg.style.top = cy + 'px';
  yard.appendChild(svg); setTimeout(() => svg.remove(), 300);
}
function spawnHitFlair(yard, x, y, isCrit) {
  // Shockwave ring + white flash pop at the impact point.
  const ring = document.createElement('span');
  ring.className = 'yard-shock';
  ring.style.left = x + 'px'; ring.style.top = y + 'px';
  yard.appendChild(ring); setTimeout(() => ring.remove(), 420);
  const flash = document.createElement('span');
  flash.className = 'yard-flash';
  flash.style.left = x + 'px'; flash.style.top = y + 'px';
  yard.appendChild(flash); setTimeout(() => flash.remove(), 240);
  // Spark particles flying out from the hit.
  const n = isCrit ? 8 : 4;
  for (let i = 0; i < n; i++) {
    const s = document.createElement('span');
    s.className = 'yard-spark';
    s.style.left = x + 'px'; s.style.top = y + 'px';
    const a = (i / n) * Math.PI * 2 + Math.random() * 0.5;
    const d = 10 + Math.random() * (isCrit ? 24 : 12);
    s.style.setProperty('--sx', Math.round(Math.cos(a) * d) + 'px');
    s.style.setProperty('--sy', Math.round(Math.sin(a) * d) + 'px');
    yard.appendChild(s); setTimeout(() => s.remove(), 440);
  }
  // Crit: brief screen shake + a "CRIT!" flourish.
  if (isCrit) {
    yard.classList.add('crit-shake');
    setTimeout(() => yard.classList.remove('crit-shake'), 320);
    const lbl = document.createElement('span');
    lbl.className = 'yard-crit-label';
    lbl.textContent = 'CRIT!';
    lbl.style.left = x + 'px'; lbl.style.top = (y - 16) + 'px';
    yard.appendChild(lbl); setTimeout(() => lbl.remove(), 720);
  }
}
function spawnVictoryFlourish(yard) {
  const r = yard.getBoundingClientRect();
  const cx = r.width / 2, cy = r.height / 2;
  const glyphs = ['⭐', '✨', '🎉', '💥', '⚡'];
  for (let i = 0; i < 12; i++) {
    const c = document.createElement('span');
    c.className = 'yard-confetti';
    c.textContent = glyphs[i % glyphs.length];
    c.style.left = cx + 'px'; c.style.top = cy + 'px';
    const a = (i / 12) * Math.PI * 2;
    const d = 30 + Math.random() * 42;
    c.style.setProperty('--cx', Math.round(Math.cos(a) * d) + 'px');
    c.style.setProperty('--cy', Math.round(Math.sin(a) * d - 10) + 'px');
    c.style.setProperty('--cr', (Math.random() * 360 | 0) + 'deg');
    yard.appendChild(c); setTimeout(() => c.remove(), 950);
  }
}
function spawnCritBurst(yard, effect, mx, my) {
  // A ring of the class glyph erupts from the monster on a crit tick.
  for (let i = 0; i < 6; i++) {
    const el = document.createElement('span');
    el.className = 'yard-attack burst';
    el.textContent = effect.glyph;
    el.style.color = effect.color;
    const angle = (i / 6) * Math.PI * 2;
    el.style.left = mx + 'px';
    el.style.top = (my + 8) + 'px';
    el.style.setProperty('--bx', Math.round(Math.cos(angle) * 28) + 'px');
    el.style.setProperty('--by', Math.round(Math.sin(angle) * 28) + 'px');
    yard.appendChild(el);
    setTimeout(() => el.remove(), 580);
  }
}
function spawnClassAttack(yard, effect, fighter, mx, my, mRect) {
  const yardRect = yard.getBoundingClientRect();
  let fx = mx, fy = my;
  if (fighter) {
    const fRect = fighter.getBoundingClientRect();
    fx = fRect.left - yardRect.left + fRect.width / 2;
    fy = fRect.top - yardRect.top + fRect.height / 2;
  }
  for (let i = 0; i < effect.count; i++) {
    setTimeout(() => {
      const el = document.createElement('span');
      el.className = 'yard-attack ' + effect.type;
      el.textContent = effect.glyph;
      el.style.color = effect.color;
      if (effect.type === 'projectile') {
        // Start at the fighter, animate to the monster via CSS variables
        el.style.left = fx + 'px';
        el.style.top = fy + 'px';
        const dx = mx - fx;
        const dy = my + mRect.height * 0.4 - fy;
        el.style.setProperty('--dx', dx + 'px');
        el.style.setProperty('--dy', dy + 'px');
        yard.appendChild(el);
        setTimeout(() => el.remove(), 520);
      } else if (effect.type === 'aura') {
        // Spread glyphs in a small ring around the monster
        const angle = (i / effect.count) * Math.PI * 2 + Math.random() * 0.4;
        const rad = 18 + Math.random() * 8;
        el.style.left = (mx + Math.cos(angle) * rad) + 'px';
        el.style.top = (my + Math.sin(angle) * rad) + 'px';
        yard.appendChild(el);
        setTimeout(() => el.remove(), 520);
      } else {
        // melee — strike right at the monster body
        el.style.left = (mx + (Math.random() * 14 - 7)) + 'px';
        el.style.top = (my + mRect.height * 0.3) + 'px';
        yard.appendChild(el);
        setTimeout(() => el.remove(), 360);
      }
    }, i * 110);
  }
}
function handleBuddyActivity(state, activeClass, modelLabel, modelTier) {
  updateYardModel(modelLabel, modelTier);
  const yards = [
    document.getElementById('buddy-yard'),
    document.querySelector('.buddy-yard-modal-inner'),
  ].filter(Boolean);
  for (const y of yards) {
    y.dataset.buddyState = state;
    y.classList.remove('fighting', 'completed');
    if (state === 'busy') y.classList.add('fighting');
    if (state === 'completed') y.classList.add('completed');
  }
  // Active fighter — only the buddy whose class matches the current task
  // gets the .active-fighter decoration (the one that actually dashes to
  // the monster). Everyone else cheers in place.
  document.querySelectorAll('.yard-buddy').forEach((b) => {
    const isActive = state === 'busy' && activeClass && b.dataset.class === activeClass;
    b.classList.toggle('active-fighter', !!isActive);
    // Clear any stale motion, then apply this class's strike archetype.
    b.classList.remove(...MOTION_CLASSES);
    if (isActive) {
      const eff = ATTACK_EFFECTS[b.dataset.class] || DEFAULT_ATTACK;
      if (eff.motion) b.classList.add('strike-' + eff.motion);
    }
  });
  if (state === 'busy') startYardCombat();
  else stopYardCombat();
  if (state === 'completed') {
    sfxComplete();
    showToast(t('toast.taskComplete'));
    spawnVictoryBubbles();
    yards.forEach(spawnVictoryFlourish);
    // Auto-clear the "completed" decoration after the bubble has bloomed
    setTimeout(() => {
      yards.forEach((y) => y.classList.remove('completed'));
    }, 1400);
  }
}
function spawnVictoryBubbles() {
  document.querySelectorAll('.yard-buddy').forEach((b, i) => {
    const bubble = document.createElement('span');
    bubble.className = 'victory-bubble';
    bubble.textContent = '✓!';
    bubble.style.animationDelay = (i * 60) + 'ms';
    b.parentNode.appendChild(bubble);
    // Position the bubble above this buddy
    const left = b.style.left || '50%';
    bubble.style.left = left;
    setTimeout(() => bubble.remove(), 1400);
  });
}

// Group management interactions
(function wireGroups() {
  const list = document.getElementById('groups-list');
  if (!list) return;
  // Edit button on group section header opens the modal
  document.querySelectorAll('.group-edit-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      groupsBg.classList.add('show');
      sfxOpen();
    });
  });
  // Add new group
  const addBtn = document.getElementById('group-add-btn');
  const addName = document.getElementById('group-add-name');
  const addEmoji = document.getElementById('group-add-emoji');
  function doAdd() {
    const name = (addName.value || '').trim();
    if (!name) return;
    vscode.postMessage({ type: 'addGroup', name, emoji: (addEmoji.value || '📁').trim() });
  }
  if (addBtn) addBtn.addEventListener('click', doAdd);
  if (addName) addName.addEventListener('keydown', (e) => { if (e.key === 'Enter') doAdd(); });
  // Per-row interactions (rename on blur, delete, reorder)
  list.querySelectorAll('.group-row').forEach((row) => {
    const id = row.dataset.id;
    const nameInput = row.querySelector('.group-name');
    const emojiInput = row.querySelector('.group-emoji');
    function persistRename() {
      vscode.postMessage({
        type: 'renameGroup',
        id,
        name: nameInput.value.trim(),
        emoji: (emojiInput.value || '📁').trim(),
      });
    }
    nameInput.addEventListener('blur', persistRename);
    emojiInput.addEventListener('blur', persistRename);
    nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') persistRename(); });
    row.querySelector('.group-del').addEventListener('click', () => {
      showConfirm(
        nameInput.value || (STR['modal.groups.delete'] || 'Delete'),
        STR['modal.groups.confirmDel'],
        STR['modal.groups.delete'] || 'Delete',
        () => { vscode.postMessage({ type: 'removeGroup', id }); }
      );
    });
    const upBtn = row.querySelector('.group-up');
    const downBtn = row.querySelector('.group-down');
    function reorder(delta) {
      const ids = [...list.querySelectorAll('.group-row')].map((r) => r.dataset.id);
      const idx = ids.indexOf(id);
      if (idx < 0) return;
      const target = idx + delta;
      if (target < 0 || target >= ids.length) return;
      [ids[idx], ids[target]] = [ids[target], ids[idx]];
      vscode.postMessage({ type: 'reorderGroups', ids });
    }
    if (upBtn) upBtn.addEventListener('click', () => reorder(-1));
    if (downBtn) downBtn.addEventListener('click', () => reorder(1));
  });
})();

// ---- Free-roaming pet wander ----
document.getElementById('buddy-save-name').addEventListener('click', () => {
  const name = document.getElementById('buddy-name-input').value.trim();
  vscode.postMessage({ type: 'setBuddyName', name });
  showToast(t('toast.buddyName', { name }));
  sfxClick();
});
const reincarnateBtn = document.getElementById('buddy-reincarnate');
if (reincarnateBtn) reincarnateBtn.addEventListener('click', () => {
  showConfirm(
    t('modal.buddy.reincarnate'),
    t('modal.buddy.reincarnateConfirm'),
    t('modal.buddy.reincarnate'),
    () => { vscode.postMessage({ type: 'reincarnate' }); sfxClick(); }
  );
});
const modalBg = document.getElementById('modal-bg');
const mAlias = document.getElementById('m-alias');
const mNote = document.getElementById('m-note');
const mPromptTemplate = document.getElementById('m-prompt-template');
const mHidden = document.getElementById('m-hidden');
const mTitle = document.getElementById('modal-title');
const mGroup = document.getElementById('m-group');
let toastTimer;
let editingSkill = null;

// Visual flourishes — kept in JS so they only fire on real interactions
// (CSS-only :hover would re-fire too aggressively and clutter the screen).
function spawnRipple(el, evt) {
  const rect = el.getBoundingClientRect();
  // Anchor near the click point, fall back to center
  const x = evt && evt.clientX ? evt.clientX - rect.left : rect.width / 2;
  const y = evt && evt.clientY ? evt.clientY - rect.top : rect.height / 2;
  const r = document.createElement('span');
  r.className = 'ripple';
  r.style.left = x + 'px';
  r.style.top = y + 'px';
  el.appendChild(r);
  setTimeout(() => r.remove(), 520);
}
const PARTICLE_GLYPHS = ['✦', '✧', '⋆', '·', '◆'];
let particleCooldown = 0;
function spawnHoverParticles(el) {
  // Throttle so dragging across a grid doesn't cause hundreds of nodes
  const now = Date.now();
  if (now - particleCooldown < 220) return;
  particleCooldown = now;
  const rect = el.getBoundingClientRect();
  const count = 4 + Math.floor(Math.random() * 2);
  for (let i = 0; i < count; i++) {
    const p = document.createElement('span');
    p.className = 'particle';
    p.textContent = PARTICLE_GLYPHS[Math.floor(Math.random() * PARTICLE_GLYPHS.length)];
    const startX = Math.random() * rect.width;
    const startY = Math.random() * rect.height;
    const dx = (Math.random() - 0.5) * 30;
    const dy = -10 - Math.random() * 18;
    p.style.left = startX + 'px';
    p.style.top = startY + 'px';
    p.style.setProperty('--dx', dx + 'px');
    p.style.setProperty('--dy', dy + 'px');
    el.appendChild(p);
    setTimeout(() => p.remove(), 600);
  }
}
function pulseSlot(slot) {
  if (!slot) return;
  slot.classList.remove('pulsed');
  // Force reflow so the same class re-triggers the animation
  void slot.offsetWidth;
  slot.classList.add('pulsed');
  setTimeout(() => slot.classList.remove('pulsed'), 600);
}
function flashAchievement() {
  const f = document.createElement('div');
  f.className = 'achv-flash';
  document.body.appendChild(f);
  setTimeout(() => f.remove(), 720);
}

function showToast(msg) {
  toast.textContent = msg;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 1400);
}

let pendingIconClear = false;
let pendingSparkIcon = null;
const iconSizeEl = document.getElementById('m-icon-size');
const sparkGrid = document.getElementById('m-spark-grid');
const sparkSearch = document.getElementById('m-spark-search');

// Build spark preset grid
(function() {
  let presets = [];
  try { presets = JSON.parse(sparkGrid.dataset.presets || '[]'); } catch {}
  sparkGrid.innerHTML = presets.map(p =>
    '<button class="spark-preset-btn" data-name="' + p.name + '" title="' + p.name + '" type="button">' +
    '<img src="' + p.uri + '" alt="' + p.name + '" /></button>'
  ).join('');
  sparkGrid.querySelectorAll('.spark-preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      sparkGrid.querySelectorAll('.spark-preset-btn').forEach(b => b.classList.remove('selected'));
      btn.classList.add('selected');
      pendingSparkIcon = btn.dataset.name;
      pendingIconClear = false;
      setIconPreview(btn.querySelector('img').src, '36×36');
    });
  });
  if (sparkSearch) {
    sparkSearch.addEventListener('input', () => {
      const q = sparkSearch.value.trim().toLowerCase();
      sparkGrid.querySelectorAll('.spark-preset-btn').forEach(btn => {
        const match = !q || btn.dataset.name.toLowerCase().includes(q);
        btn.style.display = match ? '' : 'none';
      });
    });
  }
})();
function setIconPreview(uri, sizeText) {
  const preview = document.getElementById('m-icon-preview');
  if (uri) {
    preview.innerHTML = '<img id="m-preview-img" src="' + uri + '" />' +
      '<div class="preview-size" id="m-icon-size">' + (sizeText || '') + '</div>';
    if (!sizeText) {
      // Read dimensions from the loaded image
      const img = preview.querySelector('img');
      img.onload = () => {
        const sz = img.naturalWidth + '×' + img.naturalHeight;
        const labelEl = preview.querySelector('.preview-size');
        if (labelEl) labelEl.textContent = sz;
      };
    }
  } else {
    preview.innerHTML = '<div class="preview-empty">' + t('modal.edit.iconNone') + '</div><div class="preview-size"></div>';
  }
}
function openEditModal(el) {
  editingSkill = el.dataset.name;
  mTitle.textContent = t('modal.edit.titleFormat', { name: editingSkill });
  mAlias.value = el.dataset.alias && el.dataset.alias !== editingSkill ? el.dataset.alias : '';
  mNote.value = el.dataset.note || '';
  if (mPromptTemplate) mPromptTemplate.value = el.dataset.promptTemplate || '';
  mHidden.checked = el.dataset.hidden === '1';
  if (mGroup) mGroup.value = el.dataset.group || '';
  pendingIconClear = false;
  pendingSparkIcon = null;
  setIconPreview(el.dataset.iconUri || '');
  // Highlight currently selected spark preset if any
  const currentSpark = el.dataset.sparkIcon || '';
  sparkGrid.querySelectorAll('.spark-preset-btn').forEach(b => {
    b.classList.toggle('selected', b.dataset.name === currentSpark);
    b.style.display = '';
  });
  if (sparkSearch) sparkSearch.value = '';
  const mQuickslot = document.getElementById('m-quickslot');
  if (mQuickslot) mQuickslot.value = '';
  modalBg.classList.add('show');
  setTimeout(() => mAlias.focus(), 50);
}
function closeModal() { modalBg.classList.remove('show'); editingSkill = null; }
modalBg.addEventListener('click', (e) => { if (e.target === modalBg) closeModal(); });
document.getElementById('m-cancel').addEventListener('click', closeModal);
{
  const mExport = document.getElementById('m-export');
  if (mExport) mExport.addEventListener('click', () => {
    if (editingSkill) vscode.postMessage({ type: 'exportSkill', name: editingSkill });
    sfxClick();
  });
}

// Prompt modal — opens when a skill has a saved promptTemplate, lets user
// edit the final text before it's sent through the active execution mode.
const promptModalBg = document.getElementById('prompt-modal-bg');
const promptModalText = document.getElementById('prompt-modal-text');
const promptModalTitle = document.getElementById('prompt-modal-title');
let pendingPrompt = null; // { name, element, event }
function openPromptModal(name, template, element, evt) {
  pendingPrompt = { name, element, event: evt };
  promptModalTitle.textContent = t('modal.prompt.titleFormat', { name });
  // Substitution rules:
  //   - "{cmd}" present → replace in place ("review {cmd} for X" → "review /name for X")
  //   - "{cmd}" absent  → append " /name" at the end ("review this file" → "review this file /name")
  // The second rule lets users skip the {cmd} concept and just type a prefix.
  const tpl = (template || '');
  const prefilled = /\{cmd\}/.test(tpl)
    ? tpl.replace(/\{cmd\}/g, '/' + name)
    : (tpl.trimEnd() + ' /' + name).trimStart();
  promptModalText.value = prefilled;
  promptModalBg.classList.add('show');
  setTimeout(() => {
    promptModalText.focus();
    // Place caret at end so the user can immediately keep typing
    const len = promptModalText.value.length;
    promptModalText.setSelectionRange(len, len);
  }, 50);
}
function closePromptModal() { promptModalBg.classList.remove('show'); pendingPrompt = null; }
promptModalBg.addEventListener('click', (e) => { if (e.target === promptModalBg) closePromptModal(); });
document.getElementById('prompt-modal-cancel').addEventListener('click', closePromptModal);
document.getElementById('prompt-modal-send').addEventListener('click', () => {
  if (!pendingPrompt) return;
  const text = promptModalText.value;
  const { name, element, event: evt } = pendingPrompt;
  vscode.postMessage({ type: 'copyWithPrompt', name, text, execMode: STATE.execMode || 'off' });
  sfxCopy();
  if (element) {
    element.classList.add('copied');
    setTimeout(() => element.classList.remove('copied'), 600);
    spawnRipple(element, evt);
  }
  const prefix = ({ paste: t('exec.prefixPaste'), auto: t('exec.prefixAuto'), terminal: t('exec.prefixTerminal') })[STATE.execMode] || t('exec.prefixPaste');
  showToast('▶ ' + prefix + ': /' + name);
  closePromptModal();
});
// Cmd/Ctrl+Enter shortcut to send from textarea
promptModalText.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    e.preventDefault();
    document.getElementById('prompt-modal-send').click();
  } else if (e.key === 'Escape') {
    closePromptModal();
  }
});

// Generic confirm modal — replaces window.confirm() which is silently
// blocked in VS Code/Cursor webviews. Used by Reincarnate, group delete,
// settings import — anywhere that needs a yes/no gate.
const confirmModalBg = document.getElementById('confirm-modal-bg');
const confirmModalTitle = document.getElementById('confirm-modal-title');
const confirmModalBody = document.getElementById('confirm-modal-body');
const confirmModalOk = document.getElementById('confirm-modal-ok');
let pendingConfirm = null;
function showConfirm(title, body, okLabel, onOk) {
  confirmModalTitle.textContent = title;
  confirmModalBody.textContent = body;
  confirmModalOk.textContent = okLabel;
  pendingConfirm = onOk;
  confirmModalBg.classList.add('show');
  setTimeout(() => confirmModalOk.focus(), 50);
}
function closeConfirm() { confirmModalBg.classList.remove('show'); pendingConfirm = null; }
document.getElementById('confirm-modal-cancel').addEventListener('click', closeConfirm);
confirmModalOk.addEventListener('click', () => {
  const cb = pendingConfirm;
  closeConfirm();
  if (cb) cb();
});
confirmModalBg.addEventListener('click', (e) => { if (e.target === confirmModalBg) closeConfirm(); });
confirmModalOk.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeConfirm(); });

document.getElementById('m-save').addEventListener('click', () => {
  if (!editingSkill) return;
  vscode.postMessage({
    type: 'saveConfig',
    name: editingSkill,
    alias: mAlias.value.trim(),
    note: mNote.value.trim(),
    promptTemplate: mPromptTemplate ? mPromptTemplate.value.trim() : '',
    hidden: mHidden.checked,
    clearIcon: pendingIconClear,
    sparkIcon: pendingSparkIcon,
    group: mGroup ? (mGroup.value || null) : undefined,
  });
  // Optional Quick Bar registration — a click/keyboard path to slots that
  // previously required drag-and-drop.
  const mQuickslot = document.getElementById('m-quickslot');
  if (mQuickslot && mQuickslot.value !== '') {
    vscode.postMessage({ type: 'setQuickbar', slot: parseInt(mQuickslot.value, 10), name: editingSkill });
  }
  closeModal();
});
document.getElementById('m-reset').addEventListener('click', () => {
  if (!editingSkill) return;
  vscode.postMessage({ type: 'saveConfig', name: editingSkill, alias: '', note: '', promptTemplate: '', hidden: false, clearIcon: true });
  closeModal();
});
document.getElementById('m-icon-upload').addEventListener('click', () => {
  if (!editingSkill) return;
  vscode.postMessage({ type: 'pickIcon', name: editingSkill });
});
document.getElementById('m-icon-clear').addEventListener('click', () => {
  pendingIconClear = true;
  setIconPreview('');
  showToast(t('toast.iconRemoveOnSave'));
});
window.addEventListener('message', (e) => {
  const m = e.data;
  if (m && m.type === 'iconPicked' && m.uri && editingSkill === m.name) {
    pendingIconClear = false;
    setIconPreview(m.uri, m.size);
  }
  if (m && m.type === 'showAchievements') achvBg.classList.add('show');
  if (m && m.type === 'showWeeklyReport') reportBg.classList.add('show');
  if (m && m.type === 'toast' && m.key) showToast(t(m.key, m.vars));
  if (m && m.type === 'buddyActivity' && (m.state === 'idle' || m.state === 'busy' || m.state === 'completed')) {
    handleBuddyActivity(m.state, m.activeClass || null, m.modelLabel || null, m.modelTier || 0);
  }
  // Recording demo — stage a fight with tier-4 aura; each demoNext rotates
  // the active fighter through the classes actually present in the yard.
  if (m && m.type === 'demoNext') {
    const classes = Array.from(new Set(
      Array.from(document.querySelectorAll('.yard-buddy')).map((b) => b.dataset.class).filter(Boolean)
    ));
    if (classes.length) {
      window.__demoIdx = ((window.__demoIdx ?? -1) + 1) % classes.length;
      window.__demoCls = classes[window.__demoIdx];
      // Keep whatever tier the aura demo last selected (defaults to Fable).
      handleBuddyActivity('busy', window.__demoCls, window.__demoLabel || 'Fable 5', window.__demoTier || 4);
      showToast('🎬 ' + window.__demoCls);
    }
  }
  // Cycle the model power tier so every aura (Haiku → Sonnet → Opus →
  // Fable) can be compared back to back. Keeps the current demo fighter.
  if (m && m.type === 'demoTier') {
    const TIERS = [
      { tier: 1, label: 'Haiku 4.5' },
      { tier: 2, label: 'Sonnet 5' },
      { tier: 3, label: 'Opus 4.8' },
      { tier: 4, label: 'Fable 5' },
    ];
    window.__demoTierIdx = ((window.__demoTierIdx ?? -1) + 1) % TIERS.length;
    const pick = TIERS[window.__demoTierIdx];
    window.__demoTier = pick.tier;
    window.__demoLabel = pick.label;
    if (!window.__demoCls) {
      const first = document.querySelector('.yard-buddy');
      window.__demoCls = first ? first.dataset.class : null;
    }
    handleBuddyActivity('busy', window.__demoCls, pick.label, pick.tier);
    showToast('🎬 ' + pick.label + ' (tier ' + pick.tier + ')');
  }
  if (m && m.type === 'demoStop') {
    handleBuddyActivity('completed', window.__demoCls || null, window.__demoLabel || 'Fable 5', window.__demoTier || 4);
    setTimeout(() => handleBuddyActivity('idle', null, null, 0), 2400);
  }
  if (m && m.type === 'marketplaceCatalog') {
    marketCatalog = m.catalog || { marketplaces: [], plugins: [] };
    // Populate category filter
    const cats = new Set(marketCatalog.plugins.map((p) => p.category).filter(Boolean));
    if (marketCatSel) {
      const opts = ['<option value="__all__">' + htmlEscape(STR['modal.market.allCats'] || 'All categories') + '</option>'];
      [...cats].sort().forEach((c) => {
        const e = htmlEscape(c);
        opts.push('<option value="' + e + '">' + e + '</option>');
      });
      marketCatSel.innerHTML = opts.join('');
    }
    renderMarketList();
  }
  if (m && m.type === 'usageRecorded') {
    // Update card data attrs + stars, no full refresh
    document.querySelectorAll('.skill[data-name="' + m.name.replace(/"/g, '\\\\"') + '"]').forEach((el) => {
      const newCount = parseInt(el.dataset.count || '0', 10) + 1;
      el.dataset.count = String(newCount);
      el.dataset.last = new Date().toISOString();
      const wasLevel = m.prevLevel;
      const newLevel = m.nextLevel;
      el.dataset.level = String(newLevel);
      // refresh stars
      const stars = el.querySelector('.stars');
      if (stars) {
        stars.className = 'stars lv' + newLevel;
        stars.textContent = '★'.repeat(newLevel) + '☆'.repeat(5 - newLevel);
      }
      // refresh LV badge
      let lvBadge = el.querySelector('.lv-badge');
      if (newLevel > 0) {
        if (!lvBadge) {
          lvBadge = document.createElement('span');
          lvBadge.className = 'lv-badge lv' + newLevel;
          el.appendChild(lvBadge);
        }
        lvBadge.className = 'lv-badge lv' + newLevel;
        lvBadge.textContent = 'LV.' + newLevel;
      }
      if (newLevel > wasLevel) {
        el.classList.add('leveled-up');
        setTimeout(() => el.classList.remove('leveled-up'), 700);
        showToast('★ LEVEL UP! /' + m.name + ' LV.' + newLevel);
        beep({ freq: 660, duration: 0.1, vol: 0.06 });
        setTimeout(() => beep({ freq: 880, duration: 0.1, vol: 0.06 }), 100);
        setTimeout(() => beep({ freq: 1100, duration: 0.15, vol: 0.06 }), 200);
      }
    });
    // update footer
    const streakEl = document.getElementById('footer-streak');
    const totalEl = document.getElementById('footer-total');
    if (streakEl) streakEl.textContent = '🔥 ' + t('footer.streakDays', { days: m.streak });
    if (totalEl) totalEl.textContent = '📊 ' + t('footer.totalCopies', { count: m.totalCopies });

    // Class lock (first action) — single celebratory toast.
    if (m.buddy && m.buddy.branchedTo) {
      setTimeout(() => {
        showToast(t('toast.classBranch', {
          name: m.buddy.character.name || 'Claude',
          class: t('class.' + m.buddy.branchedTo + '.name'),
          role: t('class.' + m.buddy.branchedTo + '.role'),
        }));
        beep({ freq: 523, duration: 0.12, vol: 0.08 });
        setTimeout(() => beep({ freq: 659, duration: 0.12, vol: 0.08 }), 130);
        setTimeout(() => beep({ freq: 784, duration: 0.12, vol: 0.08 }), 260);
        setTimeout(() => beep({ freq: 1047, duration: 0.2, vol: 0.08 }), 390);
      }, 400);
    } else if (m.buddy && m.buddy.nextStage > m.buddy.prevStage) {
      // Subsequent level-ups within the same class.
      const className = m.buddy.class ? t('class.' + m.buddy.class + '.name') : '';
      const stageName = t('stage.' + m.buddy.nextStage + '.name');
      setTimeout(() => {
        showToast(t('toast.evolution', {
          name: m.buddy.character.name || 'Claude',
          stage: stageName + ' ' + className,
        }));
        beep({ freq: 523, duration: 0.12, vol: 0.08 });
        setTimeout(() => beep({ freq: 659, duration: 0.12, vol: 0.08 }), 130);
        setTimeout(() => beep({ freq: 784, duration: 0.12, vol: 0.08 }), 260);
      }, 400);
    }
    // Update toolbar avatar tooltip on each tick (image refreshes on next render)
    const buddyBtn = document.getElementById('buddy-btn');
    if (buddyBtn && m.buddy && m.buddy.character) {
      const c = m.buddy.character;
      buddyBtn.title = c.name + ' — ' + (c.stageName || '');
    }
    // Achievement unlock toasts (chained, one per second)
    if (Array.isArray(m.newAchievements) && m.newAchievements.length) {
      m.newAchievements.forEach((a, i) => {
        setTimeout(() => {
          showAchvToast(a);
          // celebration chime
          beep({ freq: 660, duration: 0.1, vol: 0.08 });
          setTimeout(() => beep({ freq: 990, duration: 0.1, vol: 0.08 }), 100);
          setTimeout(() => beep({ freq: 1320, duration: 0.18, vol: 0.08 }), 220);
        }, 800 + i * 1500);
      });
    }
  }
});

function showAchvToast(a) {
  const el = document.getElementById('toast');
  el.classList.add('achv-unlock');
  el.textContent = t('toast.achievement', { icon: a.icon, name: t(a.nameKey) });
  el.classList.add('show');
  flashAchievement();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => el.classList.remove('achv-unlock'), 200);
  }, 2400);
}

// (Sort buttons removed in v0.43 — recent/usage/tokens columns lived
//  under a sort-group next to the search bar but were rarely used.
//  Search + scroll covers the remaining navigation needs.)

// ---- Quick Bar interactions ----
function triggerSkill(name, file, opts) {
  vscode.postMessage({ type: 'copy', name, execMode: STATE.execMode || 'off' });
  const prefix = ({ paste: t('exec.prefixPaste'), auto: t('exec.prefixAuto'), terminal: t('exec.prefixTerminal') })[STATE.execMode] || t('exec.prefixPaste');
  showToast('▶ ' + prefix + ': /' + name);
  sfxCopy();
  if (opts && opts.element) {
    opts.element.classList.add('copied');
    setTimeout(() => opts.element.classList.remove('copied'), 600);
    spawnRipple(opts.element, opts.event);
  }
}
// Track in-flight slot drag (DataTransfer.types is only readable in dragenter/over,
// so we mirror it here for click-to-clear UX).
let draggingSlotIdx = null;
const QUICK_MIME = 'application/x-quickbar-slot';

document.querySelectorAll('.qslot').forEach((slot) => {
  const isLocked = () => slot.classList.contains('locked');
  slot.addEventListener('mouseenter', () => { if (!isLocked()) sfxHover(); });
  slot.addEventListener('click', () => {
    if (isLocked()) {
      showToast(t('toast.locked'));
      return;
    }
    if (slot.classList.contains('filled')) {
      triggerSkill(slot.dataset.name, slot.dataset.file, { element: slot });
    } else {
      showToast(t('toast.dragHint', { key: slot.dataset.key }));
    }
  });
  slot.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (isLocked()) return;
    if (slot.classList.contains('filled')) {
      vscode.postMessage({ type: 'setQuickbar', slot: parseInt(slot.dataset.slot, 10), name: null });
      sfxClick();
      showToast(t('toast.slotEmpty', { key: slot.dataset.key }));
    }
  });

  // Filled slots are draggable: enables swap with another slot,
  // and drag-out-of-panel to clear.
  if (slot.classList.contains('filled')) {
    slot.addEventListener('dragstart', (e) => {
      const fromIdx = parseInt(slot.dataset.slot, 10);
      draggingSlotIdx = fromIdx;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData(QUICK_MIME, String(fromIdx));
      e.dataTransfer.setData('text/plain', slot.dataset.name);
      slot.classList.add('dragging');
    });
    slot.addEventListener('dragend', (e) => {
      slot.classList.remove('dragging');
      const idx = draggingSlotIdx;
      draggingSlotIdx = null;
      // dropEffect === 'none' means the drag was released over no valid drop
      // target (anywhere outside the Quick Bar). Treat that as "clear slot".
      if (e.dataTransfer.dropEffect === 'none' && idx !== null) {
        vscode.postMessage({ type: 'setQuickbar', slot: idx, name: null });
        sfxClick();
        showToast(t('toast.slotEmpty', { key: slot.dataset.key }));
      }
    });
  }

  slot.addEventListener('dragover', (e) => {
    if (isLocked()) return;
    const isSlotDrag = e.dataTransfer.types.includes(QUICK_MIME);
    e.preventDefault();
    e.dataTransfer.dropEffect = isSlotDrag ? 'move' : 'copy';
    // Don't highlight when hovering source slot during slot-to-slot drag
    if (!(isSlotDrag && draggingSlotIdx === parseInt(slot.dataset.slot, 10))) {
      slot.classList.add('dragover');
    }
  });
  slot.addEventListener('dragleave', () => slot.classList.remove('dragover'));
  slot.addEventListener('drop', (e) => {
    if (isLocked()) return;
    e.preventDefault();
    slot.classList.remove('dragover');
    const fromSlotRaw = e.dataTransfer.getData(QUICK_MIME);
    const toIdx = parseInt(slot.dataset.slot, 10);
    if (fromSlotRaw !== '') {
      const fromIdx = parseInt(fromSlotRaw, 10);
      if (fromIdx === toIdx) return;
      vscode.postMessage({ type: 'swapQuickbar', from: fromIdx, to: toIdx });
      sfxOpen();
      pulseSlot(slot);
      return;
    }
    const name = e.dataTransfer.getData('text/plain');
    if (!name) return;
    vscode.postMessage({ type: 'setQuickbar', slot: toIdx, name });
    sfxOpen();
    pulseSlot(slot);
    showToast(t('toast.slotRegistered', { key: slot.dataset.key, name }));
  });
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    // Close the top-most open modal — ANY modal (market, settings,
    // new-skill, buddy, …), not just the three that historically had
    // bespoke handling. Topmost = highest computed z-index.
    const open = Array.from(document.querySelectorAll('.modal-bg.show'));
    if (open.length) {
      const top = open.sort((a, b) =>
        (parseInt(getComputedStyle(a).zIndex, 10) || 0) - (parseInt(getComputedStyle(b).zIndex, 10) || 0)
      ).pop();
      if (top === modalBg) closeModal();
      else top.classList.remove('show');
      return;
    }
  }
  if (e.key === 'Escape' && modalBg.classList.contains('show')) return;
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && modalBg.classList.contains('show')) {
    document.getElementById('m-save').click();
  }
  // Number 1-6 → quick slot trigger
  const tag = (e.target && e.target.tagName) || '';
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  if (modalBg.classList.contains('show')) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const n = parseInt(e.key, 10);
  if (n >= 1 && n <= 6) {
    const slot = document.querySelector('.qslot[data-slot="' + (n - 1) + '"]');
    if (slot && slot.classList.contains('filled') && !slot.classList.contains('locked')) {
      e.preventDefault();
      triggerSkill(slot.dataset.name, slot.dataset.file, { element: slot });
    }
  }
});

document.querySelectorAll('.skill').forEach((el) => {
  el.draggable = true;
  el.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData('text/plain', el.dataset.name);
    e.dataTransfer.effectAllowed = 'copy';
    el.classList.add('dragging');
  });
  el.addEventListener('dragend', () => el.classList.remove('dragging'));
  el.addEventListener('mouseenter', () => { sfxHover(); spawnHoverParticles(el); });
  el.addEventListener('click', (e) => {
    if (e.target.classList.contains('edit-btn')) {
      e.stopPropagation();
      sfxOpen();
      openEditModal(el);
      return;
    }
    if (e.target.classList.contains('prompt-btn')) {
      e.stopPropagation();
      sfxOpen();
      const name = el.dataset.name;
      const promptTemplate = el.dataset.promptTemplate || '';
      openPromptModal(name, promptTemplate, el, e);
      return;
    }
    // Main card click: always immediate fire through current exec mode.
    // (Modal for editing is reached via the dedicated 💬 button above.)
    const name = el.dataset.name;
    vscode.postMessage({ type: 'copy', name, execMode: STATE.execMode || 'off' });
    el.classList.add('copied');
    sfxCopy();
    spawnRipple(el, e);
    setTimeout(() => el.classList.remove('copied'), 600);
    const prefix = ({ paste: t('exec.prefixPaste'), auto: t('exec.prefixAuto'), terminal: t('exec.prefixTerminal') })[STATE.execMode] || t('exec.prefixPaste');
    showToast('▶ ' + prefix + ': /' + name);
  });
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    sfxClick();
    vscode.postMessage({ type: 'open', file: el.dataset.file });
  });
});

// Onboarding install button
const onbInstall = document.getElementById('onb-install');
if (onbInstall) {
  onbInstall.addEventListener('click', () => {
    sfxClick();
    vscode.postMessage({
      type: 'runRawCommand',
      command: '/plugin install superpowers@claude-plugins-official',
    });
    showToast(t('toast.onbInstallTriggered'));
  });
}

// ---- Search: fuzzy scoring + keyboard navigation ----
function fuzzyScore(q, hay) {
  if (!q) return 0;
  if (!hay) return 0;
  q = q.toLowerCase();
  hay = hay.toLowerCase();
  if (hay === q) return 1000;
  if (hay.startsWith(q)) return 500 + (1 - hay.length / 100);
  const idx = hay.indexOf(q);
  if (idx >= 0) return 200 - idx; // earlier match = higher score
  // Subsequence match: every char in q appears in hay in order
  let i = 0;
  for (let j = 0; j < hay.length && i < q.length; j++) {
    if (hay[j] === q[i]) i++;
  }
  if (i === q.length) return 50;
  return 0;
}

function applySearch() {
  const raw = search.value.trim();
  // Slash-prefix mode: leading /name treats input as a literal command,
  // even if no skill matches. Enter triggers the raw command directly.
  search.dataset.rawSlash = raw.startsWith('/') ? raw : '';
  const q = raw.replace(/^\\//, '').toLowerCase();
  const cards = [...document.querySelectorAll('.skill')];
  const scored = cards.map((el) => {
    const name = el.dataset.name || '';
    const alias = el.dataset.alias && el.dataset.alias !== name ? el.dataset.alias : '';
    const note = el.dataset.note || '';
    const score = q
      ? Math.max(
          fuzzyScore(q, alias) * 1.5,
          fuzzyScore(q, name),
          fuzzyScore(q, note) * 0.4
        )
      : 0;
    return { el, score };
  });
  // Hide non-matches when searching
  scored.forEach(({ el, score }) => {
    el.style.display = !q || score > 0 ? '' : 'none';
    el.dataset.score = String(score);
  });
  document.querySelectorAll('.group').forEach((g) => {
    const visible = [...g.querySelectorAll('.skill')].some((el) => el.style.display !== 'none');
    g.style.display = visible ? '' : 'none';
  });
  // Reorder visible cards within each grid by score (best first) when searching
  if (q) {
    document.querySelectorAll('.grid').forEach((grid) => {
      const visible = [...grid.querySelectorAll('.skill')].filter((el) => el.style.display !== 'none');
      visible.sort((a, b) => Number(b.dataset.score || 0) - Number(a.dataset.score || 0));
      visible.forEach((el) => grid.appendChild(el));
    });
  }
  // Reset focus index
  searchFocusIdx = -1;
  document.querySelectorAll('.skill.keyfocus').forEach((el) => el.classList.remove('keyfocus'));
}
search.addEventListener('input', applySearch);

let searchFocusIdx = -1;
function visibleCards() {
  return [...document.querySelectorAll('.skill')].filter((el) => el.style.display !== 'none' && !el.closest('.hidden-group'));
}
function setSearchFocus(idx) {
  const cards = visibleCards();
  if (!cards.length) { searchFocusIdx = -1; return; }
  if (idx < 0) idx = 0;
  if (idx >= cards.length) idx = cards.length - 1;
  searchFocusIdx = idx;
  document.querySelectorAll('.skill.keyfocus').forEach((el) => el.classList.remove('keyfocus'));
  cards[idx].classList.add('keyfocus');
  cards[idx].scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}
search.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    setSearchFocus(searchFocusIdx + 1);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    setSearchFocus(searchFocusIdx - 1);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const slash = search.dataset.rawSlash;
    if (slash) {
      const name = slash.replace(/^\\//, '');
      vscode.postMessage({ type: 'copy', name, execMode: STATE.execMode || 'off' });
      sfxCopy();
      const prefix = ({ paste: t('exec.prefixPaste'), auto: t('exec.prefixAuto'), terminal: t('exec.prefixTerminal') })[STATE.execMode] || t('exec.prefixPaste');
      showToast('▶ ' + prefix + ': /' + name);
      return;
    }
    const cards = visibleCards();
    const target = cards[searchFocusIdx >= 0 ? searchFocusIdx : 0];
    if (target) target.click();
  } else if (e.key === 'Escape') {
    if (search.value) {
      search.value = '';
      applySearch();
    } else {
      search.blur();
    }
  }
});

// Auto-focus the search bar when the panel mounts — but ONLY if the panel
// itself already holds keyboard focus. The host re-renders this webview
// ~1.2s after every card fire (usage-stat refresh), and an unconditional
// focus() here yanked the cursor away from the terminal/agent input right
// as the user was about to paste the copied /skill — the paste landed in
// this search box instead. document.hasFocus() is false during those
// background re-renders, so this now only fires when the user is actually
// in the panel.
setTimeout(() => { try { if (document.hasFocus()) search.focus(); } catch {} }, 100);

// ---- Refresh resilience ----
// The host replaces this webview's entire HTML on refresh() (usage stats,
// config changes, SKILL.md watcher). Two consequences fixed here:
//  (a) scroll position reset to top — persist it in webview state and
//      restore on every (re)mount;
//  (b) any open modal silently vanished — a MutationObserver reports
//      modal-open state to the host, which defers refresh until close.
window.addEventListener('scroll', () => {
  try { vscode.setState(Object.assign(vscode.getState() || {}, { scrollY: window.scrollY })); } catch {}
}, { passive: true });
try {
  const _st = vscode.getState();
  if (_st && _st.scrollY) window.scrollTo(0, _st.scrollY);
} catch {}
(function watchModalState() {
  let last = null;
  const report = () => {
    const open = !!document.querySelector('.modal-bg.show');
    if (open !== last) { last = open; vscode.postMessage({ type: 'uiModal', open }); }
  };
  const obs = new MutationObserver(report);
  document.querySelectorAll('.modal-bg').forEach((el) => {
    obs.observe(el, { attributes: true, attributeFilter: ['class'] });
  });
  report();
})();

// ---- Telemetry banner ----
const tlmBanner = document.getElementById('tlm-banner');
function setTelemetry(value) {
  vscode.postMessage({ type: 'setTelemetry', value });
  if (tlmBanner) tlmBanner.style.display = 'none';
}
const tlmOnBtn = document.getElementById('tlm-banner-on');
const tlmOffBtn = document.getElementById('tlm-banner-off');
if (tlmOnBtn) tlmOnBtn.addEventListener('click', () => setTelemetry('on'));
if (tlmOffBtn) tlmOffBtn.addEventListener('click', () => setTelemetry('off'));

// ---- Marketplace browser ----
const marketBg = document.getElementById('market-bg');
const marketBtn = document.getElementById('market-btn');
const marketCloseBtn = document.getElementById('market-close');
const marketList = document.getElementById('market-list');
const marketStatus = document.getElementById('market-status');
const marketSearchInput = document.getElementById('market-search');
const marketCatSel = document.getElementById('market-cat');
const marketInstalledOnly = document.getElementById('market-installed-only');
let marketCatalog = null;
function openMarketplace() {
  marketBg.classList.add('show');
  sfxOpen();
  if (!marketCatalog) {
    marketStatus.textContent = t('modal.market.loading');
    vscode.postMessage({ type: 'loadMarketplaceCatalog' });
  }
}
if (marketBtn) marketBtn.addEventListener('click', openMarketplace);
if (marketCloseBtn) marketCloseBtn.addEventListener('click', () => marketBg.classList.remove('show'));
if (marketBg) marketBg.addEventListener('click', (e) => { if (e.target === marketBg) marketBg.classList.remove('show'); });
function renderMarketList() {
  if (!marketCatalog) return;
  const q = (marketSearchInput.value || '').trim().toLowerCase();
  const cat = marketCatSel.value;
  const installedOnly = marketInstalledOnly.checked;
  const items = marketCatalog.plugins.filter((p) => {
    if (installedOnly && !p.installed) return false;
    if (cat && cat !== '__all__' && p.category !== cat) return false;
    if (q) {
      const hay = (p.name + ' ' + (p.description || '') + ' ' + (p.author || '') + ' ' + (p.category || '')).toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  // Installed first, then alphabetical
  items.sort((a, b) => {
    if (a.installed !== b.installed) return a.installed ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  marketStatus.textContent = t('modal.market.count', { shown: items.length, total: marketCatalog.plugins.length });
  marketList.innerHTML = items.slice(0, 200).map((p) => {
    // Catalog comes from third-party marketplace.json; treat every field as
    // untrusted and run through htmlEscape before innerHTML inject.
    const name = htmlEscape(p.name);
    const desc = htmlEscape((p.description || '').slice(0, 220));
    const cat = htmlEscape(p.category || '');
    const author = htmlEscape(p.author || '');
    const marketplace = htmlEscape(p.marketplace || '');
    const homepage = htmlEscape(p.homepage || '');
    // installCmd uses raw values inside a data-attr; htmlEscape handles
    // both the attribute-quote case and any embedded HTML metachars.
    const installCmd = htmlEscape('/plugin install ' + p.name + '@' + p.marketplace);
    return '<div class="market-card ' + (p.installed ? 'installed' : '') + '">' +
      '<div class="market-name">' + name + ' <span class="market-cat">' + cat + '</span></div>' +
      '<div class="market-desc">' + desc + '</div>' +
      '<div class="market-meta">' + (author ? '<span>' + author + '</span>' : '') +
        ' <code>' + marketplace + '</code></div>' +
      '<div class="market-actions">' +
        (p.installed
          ? '<span class="market-badge">✓ ' + htmlEscape(t('modal.market.installed')) + '</span>'
          : '<button class="btn btn-primary market-install-btn" data-cmd="' + installCmd + '" type="button">' + htmlEscape(t('modal.market.install')) + '</button>') +
        (homepage ? '<a class="market-link" data-url="' + homepage + '" href="#">' + htmlEscape(t('modal.market.home')) + '</a>' : '') +
      '</div>' +
    '</div>';
  }).join('');
  marketList.querySelectorAll('.market-install-btn').forEach((b) => {
    b.addEventListener('click', () => {
      vscode.postMessage({ type: 'runRawCommand', command: b.dataset.cmd });
      sfxClick();
      showToast(t('modal.market.installTriggered'));
    });
  });
  marketList.querySelectorAll('.market-link').forEach((a) => {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      vscode.postMessage({ type: 'openExternal', url: a.dataset.url });
    });
  });
}
if (marketSearchInput) marketSearchInput.addEventListener('input', renderMarketList);
if (marketCatSel) marketCatSel.addEventListener('change', renderMarketList);
if (marketInstalledOnly) marketInstalledOnly.addEventListener('change', renderMarketList);

// ---- New skill (create SKILL.md from a template) ----
const newSkillBg = document.getElementById('new-skill-bg');
const newSkillBtn = document.getElementById('new-skill-btn');
const newSkillName = document.getElementById('new-skill-name');
const newSkillDesc = document.getElementById('new-skill-desc');
const newSkillTemplate = document.getElementById('new-skill-template');
function closeNewSkill() { if (newSkillBg) newSkillBg.classList.remove('show'); }
if (newSkillBtn) newSkillBtn.addEventListener('click', () => {
  if (newSkillName) newSkillName.value = '';
  if (newSkillDesc) newSkillDesc.value = '';
  newSkillBg.classList.add('show');
  sfxOpen();
  setTimeout(() => { if (newSkillName) newSkillName.focus(); }, 30);
});
const newSkillCancel = document.getElementById('new-skill-cancel');
if (newSkillCancel) newSkillCancel.addEventListener('click', closeNewSkill);
if (newSkillBg) newSkillBg.addEventListener('click', (e) => { if (e.target === newSkillBg) closeNewSkill(); });
function submitNewSkill() {
  const name = (newSkillName && newSkillName.value || '').trim();
  const description = (newSkillDesc && newSkillDesc.value || '').trim();
  const template = (newSkillTemplate && newSkillTemplate.value) || 'blank';
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
    showToast(t('toast.skillNameInvalid'));
    if (newSkillName) newSkillName.focus();
    return;
  }
  vscode.postMessage({ type: 'createSkill', name, description, template });
  sfxClick();
  closeNewSkill();
}
const newSkillCreate = document.getElementById('new-skill-create');
if (newSkillCreate) newSkillCreate.addEventListener('click', submitNewSkill);
function submitDraftSkill() {
  const name = (newSkillName && newSkillName.value || '').trim();
  const description = (newSkillDesc && newSkillDesc.value || '').trim();
  const template = (newSkillTemplate && newSkillTemplate.value) || 'blank';
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
    showToast(t('toast.skillNameInvalid'));
    if (newSkillName) newSkillName.focus();
    return;
  }
  vscode.postMessage({ type: 'draftSkill', name, description, template });
  sfxClick();
  closeNewSkill();
}
const newSkillDraw = document.getElementById('new-skill-draw');
if (newSkillDraw) newSkillDraw.addEventListener('click', submitDraftSkill);
const newSkillImport = document.getElementById('new-skill-import');
if (newSkillImport) newSkillImport.addEventListener('click', () => {
  vscode.postMessage({ type: 'importSkill' });
  sfxClick();
  closeNewSkill();
});
// Onboarding empty-state "Create your first skill" card → open the modal.
const onbCreate = document.getElementById('onb-create');
if (onbCreate) onbCreate.addEventListener('click', () => {
  if (newSkillName) newSkillName.value = '';
  if (newSkillDesc) newSkillDesc.value = '';
  newSkillBg.classList.add('show');
  sfxOpen();
  setTimeout(() => { if (newSkillName) newSkillName.focus(); }, 30);
});
[newSkillName, newSkillDesc].forEach((el) => {
  if (el) el.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submitNewSkill(); } });
});

// ---- Settings (export/import + telemetry) ----
const settingsBg = document.getElementById('settings-bg');
const settingsBtn = document.getElementById('settings-btn');
if (settingsBtn) settingsBtn.addEventListener('click', () => { settingsBg.classList.add('show'); sfxOpen(); refreshTlmStatus(); });
const settingsCloseBtn = document.getElementById('settings-close');
if (settingsCloseBtn) settingsCloseBtn.addEventListener('click', () => settingsBg.classList.remove('show'));
if (settingsBg) settingsBg.addEventListener('click', (e) => { if (e.target === settingsBg) settingsBg.classList.remove('show'); });
const settingsExportBtn = document.getElementById('settings-export');
if (settingsExportBtn) settingsExportBtn.addEventListener('click', () => {
  vscode.postMessage({ type: 'exportSettings' });
  sfxClick();
});
const settingsImportBtn = document.getElementById('settings-import-btn');
const settingsImportText = document.getElementById('settings-import-text');
if (settingsImportBtn) settingsImportBtn.addEventListener('click', () => {
  const json = (settingsImportText.value || '').trim();
  if (!json) return;
  showConfirm(
    t('modal.settings.import'),
    t('modal.settings.importConfirm'),
    t('modal.settings.importBtn'),
    () => { vscode.postMessage({ type: 'importSettings', json }); sfxClick(); }
  );
});
function refreshTlmStatus() {
  const el = document.getElementById('tlm-status');
  if (el) el.textContent = t('modal.settings.telemetryCurrent', { value: STR['modal.settings.telemetry' + (window.__telemetry === 'on' ? 'On' : 'Off')] || (window.__telemetry || 'unset') });
}
// Toggle pairs — flip .active class instantly for snappy feedback while
// the host refresh roundtrips. Once the host re-renders the modal, the
// initial active state is reapplied from cfg, which will match.
function flipTogglePair(onEl, offEl, choseOn) {
  if (onEl) onEl.classList.toggle('active', choseOn);
  if (offEl) offEl.classList.toggle('active', !choseOn);
}
const tlmOn2 = document.getElementById('tlm-on');
const tlmOff2 = document.getElementById('tlm-off');
if (tlmOn2) tlmOn2.addEventListener('click', () => {
  setTelemetry('on'); window.__telemetry = 'on'; refreshTlmStatus();
  flipTogglePair(tlmOn2, tlmOff2, true);
});
if (tlmOff2) tlmOff2.addEventListener('click', () => {
  setTelemetry('off'); window.__telemetry = 'off'; refreshTlmStatus();
  flipTogglePair(tlmOn2, tlmOff2, false);
});

const tokOn = document.getElementById('tok-on');
const tokOff = document.getElementById('tok-off');
function setTokens(value) { vscode.postMessage({ type: 'setTokens', value }); sfxClick(); }
if (tokOn) tokOn.addEventListener('click', () => { setTokens('on'); flipTogglePair(tokOn, tokOff, true); });
if (tokOff) tokOff.addEventListener('click', () => { setTokens('off'); flipTogglePair(tokOn, tokOff, false); });

const bactOn = document.getElementById('bact-on');
const bactOff = document.getElementById('bact-off');
function setBuddyActions(value) { vscode.postMessage({ type: 'setBuddyActions', value }); sfxClick(); }
if (bactOn) bactOn.addEventListener('click', () => { setBuddyActions('on'); flipTogglePair(bactOn, bactOff, true); });
if (bactOff) bactOff.addEventListener('click', () => { setBuddyActions('off'); flipTogglePair(bactOn, bactOff, false); });

// Font and card layout (issues #2, #4). Switch the body attribute right away
// so the change shows before the host re-renders with the saved value.
const fontPixel = document.getElementById('font-pixel');
const fontClear = document.getElementById('font-clear');
function setFont(value) { document.body.dataset.font = value; vscode.postMessage({ type: 'setFont', value }); sfxClick(); }
if (fontPixel) fontPixel.addEventListener('click', () => { setFont('pixel'); flipTogglePair(fontPixel, fontClear, true); });
if (fontClear) fontClear.addEventListener('click', () => { setFont('clear'); flipTogglePair(fontPixel, fontClear, false); });

const layoutGrid = document.getElementById('layout-grid');
const layoutList = document.getElementById('layout-list');
function setLayout(value) { document.body.dataset.layout = value; vscode.postMessage({ type: 'setLayout', value }); sfxClick(); }
if (layoutGrid) layoutGrid.addEventListener('click', () => { setLayout('grid'); flipTogglePair(layoutGrid, layoutList, true); });
if (layoutList) layoutList.addEventListener('click', () => { setLayout('list'); flipTogglePair(layoutGrid, layoutList, false); });

// Footer external links (asWebviewUri/CSP can be picky; route through host)
const footerRate = document.getElementById('footer-rate');
const footerIssue = document.getElementById('footer-issue');
if (footerRate) footerRate.addEventListener('click', (e) => {
  e.preventDefault();
  vscode.postMessage({ type: 'openExternal', url: 'https://marketplace.visualstudio.com/items?itemName=parksubeom.claude-skills-panel&ssr=false#review-details' });
});
if (footerIssue) footerIssue.addEventListener('click', (e) => {
  e.preventDefault();
  vscode.postMessage({ type: 'openExternal', url: 'https://github.com/parksubeom/claude-skills-panel/issues/new' });
});
</script>
</body>
</html>`;
}

class SkillsViewProvider {
  constructor(context) {
    this.context = context;
    this.views = new Set();
  }
  resolveWebviewView(webviewView) {
    this.views.add(webviewView);
    webviewView.onDidDispose(() => this.views.delete(webviewView));
    fs.mkdirSync(userConfig.ICONS_DIR, { recursive: true });
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.file(path.join(this.context.extensionPath, 'assets')),
        vscode.Uri.file(userConfig.ICONS_DIR),
      ],
    };
    const skills = loadAllSkills();
    webviewView.webview.html = renderHtml(webviewView.webview, skills);
    webviewView.webview.onDidReceiveMessage(async (msg) => {
      if (msg.type === 'copy' && msg.name) {
        await vscode.env.clipboard.writeText('/' + msg.name);
        await dispatchExec(msg.name, msg.execMode || 'off');
        const result = userConfig.recordUsage(msg.name);
        vscode.window.setStatusBarMessage('Copied: /' + msg.name, 2000);
        for (const v of this.views) {
          v.webview.postMessage({ type: 'usageRecorded', name: msg.name, ...result });
        }
        clearTimeout(this._copyRefreshTimer);
        this._copyRefreshTimer = setTimeout(() => this.refresh(), 1200);
      } else if (msg.type === 'copyWithPrompt' && msg.name && typeof msg.text === 'string') {
        // User edited the final text in the prompt modal — send it as-is
        // (do NOT rebuild from `/name`, since the template may wrap or
        // reposition the slash command, e.g. "review {cmd} for X").
        const finalText = msg.text;
        const mode = msg.execMode || 'off';
        await vscode.env.clipboard.writeText(finalText);
        if (mode === 'terminal') {
          let term = vscode.window.activeTerminal;
          if (!term) {
            const named = vscode.window.terminals.find((tt) => /claude/i.test(tt.name));
            term = named || vscode.window.terminals[0];
          }
          if (!term) term = vscode.window.createTerminal('Claude');
          term.show(true);
          term.sendText(finalText, true);
        } else if (mode === 'auto') {
          await tryFocus();
          await new Promise((r) => setTimeout(r, 80));
          osKeystroke(true);
        }
        // Usage still attributes to the underlying skill name
        const result = userConfig.recordUsage(msg.name);
        vscode.window.setStatusBarMessage('Sent: /' + msg.name, 2000);
        for (const v of this.views) {
          v.webview.postMessage({ type: 'usageRecorded', name: msg.name, ...result });
        }
        clearTimeout(this._copyRefreshTimer);
        this._copyRefreshTimer = setTimeout(() => this.refresh(), 1200);
      } else if (msg.type === 'open' && msg.file) {
        const doc = await vscode.workspace.openTextDocument(msg.file);
        vscode.window.showTextDocument(doc);
      } else if (msg.type === 'setQuickbar' && typeof msg.slot === 'number') {
        userConfig.setQuickbar(msg.slot, msg.name || null);
        clearTimeout(this._quickRefreshTimer);
        this._quickRefreshTimer = setTimeout(() => this.refresh(), 150);
      } else if (msg.type === 'swapQuickbar' && typeof msg.from === 'number' && typeof msg.to === 'number') {
        userConfig.swapQuickbar(msg.from, msg.to);
        clearTimeout(this._quickRefreshTimer);
        this._quickRefreshTimer = setTimeout(() => this.refresh(), 150);
      } else if (msg.type === 'openExternal' && typeof msg.url === 'string') {
        vscode.env.openExternal(vscode.Uri.parse(msg.url));
      } else if (msg.type === 'loadMarketplaceCatalog') {
        const catalog = loadMarketplaceCatalog();
        for (const v of this.views) {
          v.webview.postMessage({ type: 'marketplaceCatalog', catalog });
        }
      } else if (msg.type === 'exportSettings') {
        const cfg = userConfig.read();
        const json = JSON.stringify(cfg, null, 2);
        await vscode.env.clipboard.writeText(json);
        for (const v of this.views) {
          v.webview.postMessage({ type: 'toast', key: 'toast.settingsExported' });
        }
      } else if (msg.type === 'importSettings' && typeof msg.json === 'string') {
        try {
          const incoming = JSON.parse(msg.json);
          if (!incoming || typeof incoming !== 'object') throw new Error('not object');
          // Sanity: refuse anything that doesn't look like our config
          if (!('skills' in incoming) && !('meta' in incoming)) throw new Error('not config');
          // Defense-in-depth: strip prototype-pollution keys recursively.
          // JSON.parse already places these as own properties (so they
          // can't pollute Object.prototype directly), but downstream
          // dynamic-key access elsewhere is safer if these never enter
          // memory at all.
          stripDangerousKeys(incoming);
          userConfig.write(incoming);
          this.refresh();
          for (const v of this.views) {
            v.webview.postMessage({ type: 'toast', key: 'toast.settingsImported' });
          }
        } catch (e) {
          for (const v of this.views) {
            v.webview.postMessage({ type: 'toast', key: 'toast.settingsImportFailed' });
          }
        }
      } else if (msg.type === 'setTelemetry' && (msg.value === 'on' || msg.value === 'off')) {
        const cfg = userConfig.read();
        if (!cfg.meta) cfg.meta = {};
        cfg.meta.telemetry = msg.value;
        userConfig.write(cfg);
        this.refresh();
      } else if (msg.type === 'setTokens' && (msg.value === 'on' || msg.value === 'off')) {
        const cfg = userConfig.read();
        if (!cfg.meta) cfg.meta = {};
        cfg.meta.trackTokens = msg.value === 'on';
        userConfig.write(cfg);
        if (msg.value === 'on') startTokenTracking();
        else stopTokenTracking();
        this.refresh();
        for (const v of this.views) {
          v.webview.postMessage({ type: 'toast', key: msg.value === 'on' ? 'toast.tokensEnabled' : 'toast.tokensDisabled' });
        }
      } else if (msg.type === 'setBuddyActions' && (msg.value === 'on' || msg.value === 'off')) {
        const cfg = userConfig.read();
        if (!cfg.meta) cfg.meta = {};
        cfg.meta.buddyActions = msg.value === 'on';
        userConfig.write(cfg);
        if (msg.value === 'on') startBuddyActions();
        else stopBuddyActions();
        this.refresh();
        for (const v of this.views) {
          v.webview.postMessage({ type: 'toast', key: msg.value === 'on' ? 'toast.buddyActionsEnabled' : 'toast.buddyActionsDisabled' });
        }
        // Demo fighting — when turning the feature on, immediately push
        // a 5s `busy` → `completed` cycle so the user can see what it
        // actually looks like. Without this, monsters only ever appear
        // mid-task and many users assume the toggle did nothing.
        if (msg.value === 'on') {
          // Pick a demo active fighter — most recent command if any,
          // else the locked class, else default to codey.
          const demoCfg = userConfig.read();
          const recent = tokenUsage.getMostRecentCommand && tokenUsage.getMostRecentCommand();
          let demoActive = recent ? userConfig.classifySkill(recent) : null;
          if (!demoActive) demoActive = (demoCfg.character && demoCfg.character.class) || 'codey';
          const demoM = modelInfo(tokenUsage.getMostRecentModel && tokenUsage.getMostRecentModel());
          setTimeout(() => {
            for (const v of this.views) {
              v.webview.postMessage({ type: 'buddyActivity', state: 'busy', activeClass: demoActive, modelLabel: demoM.label || null, modelTier: demoM.tier });
            }
          }, 600);
          setTimeout(() => {
            for (const v of this.views) {
              v.webview.postMessage({ type: 'buddyActivity', state: 'completed', activeClass: demoActive, modelLabel: demoM.label || null, modelTier: demoM.tier });
            }
          }, 5600);
        }
      } else if (msg.type === 'runRawCommand' && typeof msg.command === 'string') {
        // Dispatched by onboarding "install superpowers" button.
        // Routes the literal slash command to wherever the user's exec mode
        // says: clipboard, auto-paste, or active terminal.
        const text = msg.command;
        await vscode.env.clipboard.writeText(text);
        const cfg = userConfig.read();
        const mode = (cfg.meta && cfg.meta.execMode) || 'paste';
        if (mode === 'terminal') {
          let term = vscode.window.activeTerminal;
          if (!term) {
            const named = vscode.window.terminals.find((tt) => /claude/i.test(tt.name));
            term = named || vscode.window.terminals[0];
          }
          if (!term) term = vscode.window.createTerminal('Claude');
          term.show(true);
          term.sendText(text, true);
        } else if (mode === 'auto') {
          await tryFocus();
          await new Promise((r) => setTimeout(r, 80));
          osKeystroke(true);
        }
        // For 'paste' mode, the clipboard write above is enough — user pastes manually.
      } else if (msg.type === 'copyWeeklyMarkdown' && typeof msg.markdown === 'string') {
        await vscode.env.clipboard.writeText(msg.markdown);
        for (const v of this.views) {
          v.webview.postMessage({ type: 'toast', key: 'toast.weeklyCopied' });
        }
      } else if (msg.type === 'saveWeeklyMarkdown' && typeof msg.markdown === 'string') {
        const today = new Date().toISOString().slice(0, 10);
        const ws = vscode.workspace.workspaceFolders;
        const defaultUri = vscode.Uri.file(
          path.join(ws && ws[0] ? ws[0].uri.fsPath : os.homedir(), `claude-skills-weekly-${today}.md`)
        );
        const target = await vscode.window.showSaveDialog({
          defaultUri,
          filters: { Markdown: ['md'] },
        });
        if (target) {
          fs.writeFileSync(target.fsPath, msg.markdown);
          for (const v of this.views) {
            v.webview.postMessage({ type: 'toast', key: 'toast.weeklySaved' });
          }
        }
      } else if (msg.type === 'reincarnate') {
        userConfig.reincarnate();
        this.refresh();
      } else if (msg.type === 'setBuddyName') {
        userConfig.setCharacterName(msg.name || '');
        clearTimeout(this._buddyRefreshTimer);
        this._buddyRefreshTimer = setTimeout(() => this.refresh(), 200);
      } else if (msg.type === 'saveConfig' && msg.name && !DANGEROUS_KEYS.has(msg.name)) {
        const cfg = userConfig.read();
        if (!cfg.skills[msg.name]) cfg.skills[msg.name] = {};
        if (msg.alias) cfg.skills[msg.name].alias = msg.alias; else delete cfg.skills[msg.name].alias;
        if (msg.note) cfg.skills[msg.name].note = msg.note; else delete cfg.skills[msg.name].note;
        if (msg.promptTemplate) cfg.skills[msg.name].promptTemplate = msg.promptTemplate; else delete cfg.skills[msg.name].promptTemplate;
        if (msg.hidden) cfg.skills[msg.name].hidden = true; else delete cfg.skills[msg.name].hidden;
        if (msg.group !== undefined) {
          if (msg.group) cfg.skills[msg.name].group = msg.group;
          else delete cfg.skills[msg.name].group;
        }
        if (msg.clearIcon) {
          const oldIcon = cfg.skills[msg.name].iconPath;
          if (oldIcon) {
            const abs = userConfig.resolveIconPath(oldIcon);
            if (abs && abs.startsWith(userConfig.ICONS_DIR)) {
              try { fs.unlinkSync(abs); } catch {}
            }
          }
          delete cfg.skills[msg.name].iconPath;
          delete cfg.skills[msg.name].sparkIcon;
        }
        if (msg.sparkIcon) {
          cfg.skills[msg.name].sparkIcon = msg.sparkIcon;
          delete cfg.skills[msg.name].iconPath; // spark overrides upload
        } else if (msg.sparkIcon === null && !msg.clearIcon) {
          // keep existing sparkIcon if not explicitly clearing
        }
        if (Object.keys(cfg.skills[msg.name]).length === 0) delete cfg.skills[msg.name];
        userConfig.write(cfg);
        this.refresh();
      } else if (msg.type === 'setLocale' && msg.locale) {
        userConfig.setLocale(msg.locale);
        this.refresh();
      } else if (msg.type === 'setTheme' && msg.theme) {
        userConfig.setTheme(msg.theme);
        this.refresh();
      } else if (msg.type === 'setFont' && userConfig.FONTS.includes(msg.value)) {
        userConfig.setFont(msg.value);
        this.refresh();
      } else if (msg.type === 'setLayout' && userConfig.LAYOUTS.includes(msg.value)) {
        userConfig.setLayout(msg.value);
        this.refresh();
      } else if (msg.type === 'addGroup' && msg.name) {
        userConfig.addGroup({ name: msg.name, emoji: msg.emoji });
        this.refresh();
      } else if (msg.type === 'renameGroup' && msg.id) {
        userConfig.renameGroup(msg.id, msg.name, msg.emoji);
        this.refresh();
      } else if (msg.type === 'removeGroup' && msg.id) {
        userConfig.removeGroup(msg.id);
        this.refresh();
      } else if (msg.type === 'reorderGroups' && Array.isArray(msg.ids)) {
        userConfig.reorderGroups(msg.ids);
        this.refresh();
      } else if (msg.type === 'setSkillGroup' && msg.name) {
        const cfg2 = userConfig.read();
        if (!cfg2.skills[msg.name]) cfg2.skills[msg.name] = {};
        if (msg.group) cfg2.skills[msg.name].group = msg.group;
        else delete cfg2.skills[msg.name].group;
        if (Object.keys(cfg2.skills[msg.name]).length === 0) delete cfg2.skills[msg.name];
        userConfig.write(cfg2);
        this.refresh();
      } else if (msg.type === 'pickIcon' && msg.name) {
        const picked = await vscode.window.showOpenDialog({
          canSelectMany: false,
          openLabel: i18n.tFor(i18n.resolveLocale(userConfig.getLocale(), vscode.env.language))('dialog.iconOpenLabel'),
          filters: { Images: ['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp'] },
        });
        if (!picked || !picked[0]) return;
        const src = picked[0].fsPath;
        const ext = path.extname(src).toLowerCase() || '.png';
        const safeName = msg.name.replace(/[^a-zA-Z0-9_-]/g, '_');
        const destFile = `${safeName}${ext}`;
        const dest = path.join(userConfig.ICONS_DIR, destFile);
        fs.mkdirSync(userConfig.ICONS_DIR, { recursive: true });
        fs.copyFileSync(src, dest);
        const cfg = userConfig.read();
        if (!cfg.skills[msg.name]) cfg.skills[msg.name] = {};
        // Clean up older icon file if extension differs
        const prev = cfg.skills[msg.name].iconPath;
        if (prev) {
          const prevAbs = userConfig.resolveIconPath(prev);
          if (prevAbs && prevAbs !== dest && prevAbs.startsWith(userConfig.ICONS_DIR)) {
            try { fs.unlinkSync(prevAbs); } catch {}
          }
        }
        cfg.skills[msg.name].iconPath = path.join('skills-panel-icons', destFile);
        userConfig.write(cfg);
        const uri = webviewView.webview.asWebviewUri(vscode.Uri.file(dest)).toString();
        // size left empty — webview JS reads naturalWidth/naturalHeight on load
        for (const v of this.views) {
          v.webview.postMessage({ type: 'iconPicked', name: msg.name, uri });
        }
        // Don't refresh() here — would wipe open modal
      } else if (msg.type === 'createSkill' && typeof msg.name === 'string') {
        const name = msg.name.trim();
        // Defense-in-depth: re-validate server-side. kebab-case only, which
        // also blocks path traversal (no dots, slashes, or separators).
        if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
          for (const v of this.views) v.webview.postMessage({ type: 'toast', key: 'toast.skillNameInvalid' });
          return;
        }
        const home = os.homedir();
        const dir = path.join(home, '.claude', 'skills', name);
        const file = path.join(dir, 'SKILL.md');
        if (fs.existsSync(file)) {
          for (const v of this.views) v.webview.postMessage({ type: 'toast', key: 'toast.skillExists' });
          return;
        }
        try {
          fs.mkdirSync(dir, { recursive: true });
          const body = buildSkillMarkdown(
            msg.template,
            name,
            typeof msg.description === 'string' ? msg.description : ''
          );
          fs.writeFileSync(file, body, 'utf8');
          const doc = await vscode.workspace.openTextDocument(file);
          await vscode.window.showTextDocument(doc);
          for (const v of this.views) v.webview.postMessage({ type: 'toast', key: 'toast.skillCreated' });
          // The **/SKILL.md watcher auto-refreshes; nudge as a fallback in
          // case the workspace watcher doesn't cover ~/.claude.
          clearTimeout(this._copyRefreshTimer);
          this._copyRefreshTimer = setTimeout(() => this.refresh(), 400);
        } catch (e) {
          vscode.window.showErrorMessage('Skill create failed: ' + (e && e.message ? e.message : String(e)));
        }
      } else if (msg.type === 'draftSkill' && typeof msg.name === 'string') {
        const name = msg.name.trim();
        if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
          for (const v of this.views) v.webview.postMessage({ type: 'toast', key: 'toast.skillNameInvalid' });
          return;
        }
        const prompt = buildDraftPrompt(
          name,
          typeof msg.description === 'string' ? msg.description : '',
          msg.template
        );
        // Always copy to clipboard as a reliable fallback, then best-effort
        // send to the active terminal so Claude Code drafts the file directly.
        await vscode.env.clipboard.writeText(prompt);
        let term = vscode.window.activeTerminal;
        if (!term) {
          const named = vscode.window.terminals.find((tt) => /claude/i.test(tt.name));
          term = named || vscode.window.terminals[0];
        }
        if (!term) term = vscode.window.createTerminal('Claude');
        term.show(true);
        term.sendText(prompt, true);
        for (const v of this.views) v.webview.postMessage({ type: 'toast', key: 'toast.skillDrafting' });
      } else if (msg.type === 'exportSkill' && typeof msg.name === 'string') {
        const skill = loadAllSkills().find((s) => s.name === msg.name);
        if (!skill || !skill.file) {
          vscode.window.showErrorMessage('Skill not found: ' + msg.name);
          return;
        }
        try {
          const raw = fs.readFileSync(skill.file, 'utf8');
          const fm = parseFrontmatter(raw);
          // Ensure the shared text carries a `name:` frontmatter so the
          // recipient's import can resolve it (commands may lack one).
          const out = fm.name
            ? raw
            : `---\nname: ${skill.name}\ndescription: ${JSON.stringify(skill.description || '')}\n---\n\n` +
              raw.replace(/^---\s*\n[\s\S]*?\n---\s*\n?/, '');
          await vscode.env.clipboard.writeText(out);
          for (const v of this.views) v.webview.postMessage({ type: 'toast', key: 'toast.skillExported' });
        } catch (e) {
          vscode.window.showErrorMessage('Skill export failed: ' + (e && e.message ? e.message : String(e)));
        }
      } else if (msg.type === 'importSkill') {
        let content = '';
        try { content = await vscode.env.clipboard.readText(); } catch { content = ''; }
        const fm = parseFrontmatter(content || '');
        // Derive a filesystem-safe directory name from the frontmatter name.
        // kebab-only also blocks path traversal.
        const dirName = String(fm.name || '')
          .trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
        if (!fm.name || !dirName) {
          for (const v of this.views) v.webview.postMessage({ type: 'toast', key: 'toast.skillImportInvalid' });
          return;
        }
        const home = os.homedir();
        const dir = path.join(home, '.claude', 'skills', dirName);
        const file = path.join(dir, 'SKILL.md');
        if (fs.existsSync(file)) {
          for (const v of this.views) v.webview.postMessage({ type: 'toast', key: 'toast.skillExists' });
          return;
        }
        try {
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(file, content, 'utf8');
          const doc = await vscode.workspace.openTextDocument(file);
          await vscode.window.showTextDocument(doc);
          for (const v of this.views) v.webview.postMessage({ type: 'toast', key: 'toast.skillImported' });
          clearTimeout(this._copyRefreshTimer);
          this._copyRefreshTimer = setTimeout(() => this.refresh(), 400);
        } catch (e) {
          vscode.window.showErrorMessage('Skill import failed: ' + (e && e.message ? e.message : String(e)));
        }
      } else if (msg.type === 'uiModal') {
        this._modalOpen = !!msg.open;
        if (!this._modalOpen && this._pendingRefresh) this.refresh();
      }
    });
  }
  refresh() {
    // A webview-side modal is open — replacing the HTML now would wipe it
    // mid-interaction. Defer until the modal closes (uiModal message).
    if (this._modalOpen) { this._pendingRefresh = true; return; }
    this._pendingRefresh = false;
    const skills = loadAllSkills();
    for (const v of this.views) {
      v.webview.html = renderHtml(v.webview, skills);
    }
  }
}

function activate(context) {
  loadPixelManifest(context.extensionPath);
  startTokenTracking();
  startBuddyActions();
  const provider = new SkillsViewProvider(context);
  // Wire activity ticks → broadcast to every webview as state changes.
  // Active fighter resolution: most recent <command-name> from JSONL →
  // mapped through CATEGORY_RULES → class id. Falls back to the user's
  // currently locked class. The webview uses this to decorate exactly
  // one buddy with .active-fighter while the rest cheer in place.
  let _lastBroadcastState = null;
  // Only treat the most-recent command as "the current task" if it was
  // invoked recently. _mostRecentCommand never clears, so without this a
  // command from an old session (e.g. /vdi:commit) would show forever even
  // while Claude is doing unrelated, non-slash-command work.
  const FRESH_CMD_MS = 5 * 60 * 1000;
  const freshRecentCmd = () => {
    const cmd = tokenUsage.getMostRecentCommand();
    const ts = tokenUsage.getMostRecentCommandTs ? tokenUsage.getMostRecentCommandTs() : null;
    const parsed = ts ? Date.parse(ts) : NaN;
    if (cmd && !Number.isNaN(parsed) && Date.now() - parsed < FRESH_CMD_MS) return cmd;
    return null;
  };
  const resolveActiveClass = () => {
    const cmd = freshRecentCmd();
    if (cmd) {
      try {
        const cls = userConfig.classifySkill(cmd);
        if (cls) return cls;
      } catch {}
    }
    const cfg = userConfig.read();
    return (cfg.character && cfg.character.class) || null;
  };
  // While the recording demo is running, real activity snapshots must not
  // stomp the staged fight (an idle poll would end the scene mid-capture).
  let _demoFight = false;
  _buddyActionsListeners.add((snap) => {
    if (_demoFight) return;
    if (snap.state === _lastBroadcastState && snap.state !== 'busy') return;
    _lastBroadcastState = snap.state;
    const activeClass = resolveActiveClass();
    const mInfo = modelInfo(tokenUsage.getMostRecentModel && tokenUsage.getMostRecentModel());
    for (const v of provider.views) {
      v.webview.postMessage({ type: 'buddyActivity', state: snap.state, activeClass, modelLabel: mInfo.label || null, modelTier: mInfo.tier });
    }
  });

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('claudeSkillsGridSidebar', provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.window.registerWebviewViewProvider('claudeSkillsGridPanel', provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('claudeSkills.refresh', () => provider.refresh()),
    vscode.commands.registerCommand('claudeSkills.show', () => {
      vscode.commands.executeCommand('workbench.view.extension.claudeSkillsPanel');
    }),
    vscode.commands.registerCommand('claudeSkills.openConfig', async () => {
      const doc = await vscode.workspace.openTextDocument(userConfig.CONFIG_PATH);
      vscode.window.showTextDocument(doc);
    }),
    vscode.commands.registerCommand('claudeSkills.showAchievements', async () => {
      await vscode.commands.executeCommand('workbench.view.extension.claudeSkillsPanel');
      for (const v of provider.views) v.webview.postMessage({ type: 'showAchievements' });
    }),
    vscode.commands.registerCommand('claudeSkills.showWeeklyReport', async () => {
      await vscode.commands.executeCommand('workbench.view.extension.claudeSkillsPanel');
      for (const v of provider.views) v.webview.postMessage({ type: 'showWeeklyReport' });
    }),
    // Recording helpers — stage the combat scene on demand so demo GIFs and
    // aura screenshots can be captured without waiting for a real task.
    // Repeat "demoFight" to rotate the active fighter through every class.
    vscode.commands.registerCommand('claudeSkills.demoFight', () => {
      _demoFight = true;
      for (const v of provider.views) v.webview.postMessage({ type: 'demoNext' });
      vscode.window.setStatusBarMessage('🎬 Demo fight — run again for next class, "Demo Fight Stop" to finish', 4000);
    }),
    // Cycle Haiku → Sonnet → Opus → Fable so every aura tier can be seen
    // (and captured) back to back without switching models for real.
    vscode.commands.registerCommand('claudeSkills.demoAura', () => {
      _demoFight = true;
      for (const v of provider.views) v.webview.postMessage({ type: 'demoTier' });
    }),
    vscode.commands.registerCommand('claudeSkills.demoFightStop', () => {
      _demoFight = false;
      _lastBroadcastState = null;
      for (const v of provider.views) v.webview.postMessage({ type: 'demoStop' });
    })
  );

  // Global quick-slot commands (user can bind to keybindings.json)
  for (let i = 0; i < 6; i++) {
    const slotIndex = i;
    context.subscriptions.push(
      vscode.commands.registerCommand(`claudeSkills.quickSlot${slotIndex + 1}`, async () => {
        const meta = userConfig.getMeta();
        const name = meta.quickbar && meta.quickbar[slotIndex];
        if (!name) {
          vscode.window.showInformationMessage(
            i18n.tFor(i18n.resolveLocale(userConfig.getLocale(), vscode.env.language))(
              'status.quickSlotEmpty',
              { n: slotIndex + 1 }
            )
          );
          return;
        }
        await vscode.env.clipboard.writeText('/' + name);
        const result = userConfig.recordUsage(name);
        vscode.window.setStatusBarMessage(`Copied: /${name}`, 2000);
        for (const v of provider.views) {
          v.webview.postMessage({ type: 'usageRecorded', name, ...result });
        }
        clearTimeout(provider._copyRefreshTimer);
        provider._copyRefreshTimer = setTimeout(() => provider.refresh(), 1200);
      })
    );
  }

  // Auto-refresh when SKILL.md changes
  const home = os.homedir();
  const skillWatcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(path.join(home, '.claude'), '**/SKILL.md')
  );
  skillWatcher.onDidChange(() => provider.refresh());
  skillWatcher.onDidCreate(() => provider.refresh());
  skillWatcher.onDidDelete(() => provider.refresh());
  context.subscriptions.push(skillWatcher);

  // (config file watcher intentionally omitted — would wipe open edit modals.
  //  Use the refresh command or panel toolbar refresh after manual edits.)
}

function deactivate() {
  stopTokenTracking();
  stopBuddyActions();
}

module.exports = { activate, deactivate };
