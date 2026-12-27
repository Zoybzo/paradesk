/* ==========================================================================
   Paradesk — static site interactions
   - Full EN / 简体中文 i18n switch with localStorage persistence
   - Interactive Channel Router (5 targets)
   - Quick Start tabs
   - Copy buttons (clipboard API + execCommand fallback)
   - Mobile navigation + smooth anchor scrolling
   Zero dependencies. No external requests.
   ========================================================================== */

(function () {
  'use strict';

  var STORAGE_KEY = 'paradesk-lang';

  var I18N = {
    en: {
      'meta.title': 'Paradesk — Run agents in parallel on one Mac',
      'meta.description':
        'Run agents in parallel on one Mac with no focus fights. Background Chrome CDP tabs, native macOS AX + ScreenCaptureKit, a 1.82 ms persistent Swift 6 helper, and guarded micro-slice delivery — verified 2.95× faster with 0 focus changes.',
      'meta.ogLocale': 'en_US',

      'a11y.skip': 'Skip to content',
      'nav.aria': 'Primary navigation',
      'nav.menu': 'Toggle navigation menu',
      'nav.home': 'Paradesk home',
      'nav.benchmarks': 'Benchmarks',
      'nav.router': 'Router',
      'nav.compatibility': 'Compatibility',
      'nav.lessons': 'Lessons',
      'nav.quickstart': 'Quick Start',
      'nav.github': 'GitHub',
      'nav.githubAria': 'Paradesk on GitHub',

      'hero.badge': 'v0.2 · macOS 14+ · MITNC-1.0',
      'hero.titleA': 'Run agents in parallel on one Mac.',
      'hero.titleB': 'No focus fights.',
      'hero.subtitle':
        'Paradesk gives every worker an isolated session over one local daemon: truly parallel Chrome tabs over CDP, background AX + ScreenCaptureKit for native macOS apps, and honest micro-slice delivery only where background input is impossible.',
      'hero.cta.quickstart': 'Quick Start',
      'hero.cta.github': 'View on GitHub',
      'hero.meta': 'Measured on macOS 26.6.2 arm64 · Swift 6.3.3 · Node v23.10.0 · Chrome 159',
      'hero.panelAria': 'Concurrent execution lanes',

      'panel.live': 'LIVE CONCURRENCY',
      'panel.count': '3 CDP TABS · 2.95×',
      'panel.lane1': 'CHROME CDP · TAB 1',
      'panel.lane1meta': 'BG · T+0 ms',
      'panel.lane2': 'CHROME CDP · TAB 2',
      'panel.lane2meta': 'BG · DOM/UPLOAD',
      'panel.lane3': 'CHROME CDP · TAB 3',
      'panel.lane3meta': 'BG · SCREENSHOT',
      'panel.lane4': 'SWIFT 6 · SERVE',
      'panel.lane4meta': '~1.82 ms / RPC',
      'panel.lane5': 'MICRO-SLICE · GUARDED',
      'panel.lane5meta': '~0.77 s slice',
      'panel.footer': 'BG MODES: 0 FOCUS CHANGES · CLIPBOARD RESTORED',

      'metrics.eyebrow': 'MEASURED, NOT ESTIMATED',
      'metrics.title': 'Real speedups on a real desktop.',
      'metrics.lead':
        'Every number below comes from repeated runs of the verification scripts in this repository on the same unlocked Mac. No synthetic timings, no estimated claims.',
      'metrics.chrome.label': 'Chrome 3-Tab',
      'metrics.chrome.sub': '1303.9 ms wall vs 3844.2 ms serial · 31 samples / 0 changes',
      'metrics.cross.label': 'Cross-App',
      'metrics.cross.sub': '791.1 ms wall vs 1693.8 ms serial · 22 samples / 0 changes',
      'metrics.e2e.label': 'Interactive E2E',
      'metrics.e2e.sub': '829.29 ms wall vs 2016.05 ms serial · 115 samples / 0 changes',
      'metrics.rpc.label': 'Persistent helper RPC',
      'metrics.rpc.sub': '38.11× faster than 69.36 ms oneshot spawn · 5 samples each',
      'metrics.focus.label': 'Focus changes in background modes',
      'metrics.focus.sub': 'Chrome · Gemini.app · Finder stayed behind the foreground window',

      'router.eyebrow': 'INTERACTIVE CHANNEL ROUTER',
      'router.title': 'Pick the target. See the exact route.',
      'router.lead':
        'Paradesk never pretends every app can run in the background. Choose a target to see the recommended engine, delivery mode, focus behavior, measured evidence, and copy-ready CLI.',
      'router.tab.chrome': 'Chrome Web',
      'router.tab.gemini': 'Gemini.app',
      'router.tab.finder': 'Finder',
      'router.tab.netdisk': 'BaiduNetdisk & Quark',
      'router.tab.paste': 'Real Paste',
      'router.kicker': 'CHANNEL ROUTE',
      'router.evidenceTitle': 'MEASURED EVIDENCE',
      'router.cliTitle': 'COPY-READY CLI',
      'router.probeLabel': 'PROBE FIRST',
      'table.scrollHint': 'Scroll horizontally to see the full table →',

      'why.eyebrow': 'WHY PARADESK',
      'why.title': 'Shared desktop. Parallel channels. No duplicate VMs.',
      'why.lead':
        'Most computer-use agents assume one active desktop: one foreground window, one pointer, one clipboard. VMs solve isolation by duplicating the machine — and every login with it. Paradesk keeps the real desktop and uses channels that do not require foreground ownership whenever the target supports them.',
      'why.h.capability': 'Capability',
      'why.h.cua': 'Traditional single-focus CUA',
      'why.h.vm': 'macOS VMs (Tart / Lume)',
      'why.h.p': 'Paradesk',
      'why.r1.cap': 'Same-app browser concurrency',
      'why.r1.cua': '<span class="mark">❌</span> Serialized on one foreground window',
      'why.r1.vm': '<span class="mark">✅</span> Separate VM, separate Chrome',
      'why.r1.p':
        '<span class="mark">✅</span> <strong>Parallel background CDP tabs in host Chrome</strong> — 3 tabs, 2.95×',
      'why.r2.cap': 'Native background reads',
      'why.r2.cua': '<span class="mark">⚠️</span> Often needs foreground or visible window',
      'why.r2.vm': '<span class="mark">✅</span> Inside each VM',
      'why.r2.p':
        '<span class="mark">✅</span> AX tree + ScreenCaptureKit on occluded windows, no activation',
      'why.r3.cap': 'Native background writes',
      'why.r3.cua': '<span class="mark">❌</span> Drives the foreground window',
      'why.r3.vm': '<span class="mark">✅</span> Inside each VM',
      'why.r3.p':
        '<span class="mark">⚠️</span> Real background AX on Electron (Gemini.app); ~0.8–1.1 s micro-slice on closed shells',
      'why.r4.cap': 'Existing logins',
      'why.r4.cua': '<span class="mark">✅</span> Host session',
      'why.r4.vm': '<span class="mark">❌</span> Fresh login per VM',
      'why.r4.p':
        '<span class="mark">✅</span> Host session: existing cookies, apps, and accounts',
      'why.r5.cap': 'Focus stealing',
      'why.r5.cua': '<span class="mark">❌</span> Owns the foreground',
      'why.r5.vm': '<span class="mark">✅</span> None on the host',
      'why.r5.p':
        '<span class="mark">✅</span> <strong>0 focus changes in all background runs</strong>; micro-slice briefly activates, then restores',
      'why.r6.cap': 'Host RAM & disk',
      'why.r6.cua': '<span class="mark">✅</span> Low',
      'why.r6.vm': '<span class="mark">❌</span> High — a full OS image per VM',
      'why.r6.p':
        '<span class="mark">✅</span> Low — one daemon + one persistent Swift helper',
      'why.r7.cap': 'Apple 2-VM cap',
      'why.r7.cua': '<span class="mark">—</span> Not applicable',
      'why.r7.vm': '<span class="mark">❌</span> Capped at 2 concurrent macOS VMs',
      'why.r7.p':
        '<span class="mark">✅</span> No VM cap; writes serialize only per pid:windowId',

      'bench.eyebrow': 'VERIFIED BENCHMARKS',
      'bench.title': 'Measured speedups, not synthetic numbers.',
      'bench.lead':
        'Every figure is copied from a repeated run of the scripts in this repository. The same machine, the same Chrome profile, the same unlocked desktop.',
      'bench.imgAlt':
        'Paradesk verified benchmarks: Chrome 3-Tab 2.95×, Cross-App 2.67×, Interactive E2E 2.43×, persistent helper RPC 38.11× faster than oneshot spawn.',
      'bench.note':
        'Measured on an unlocked desktop: macOS 26.6.2 (arm64) · Swift 6.3.3 · Node v23.10.0 · Chrome 159.0.8154.110. Every figure is copied from a repeated run of scripts/ in this repository.',
      'bench.h.scenario': 'Scenario',
      'bench.h.parallel': 'Parallel run',
      'bench.h.serial': 'Serial baseline',
      'bench.h.speedup': 'Speedup',
      'bench.h.focus': 'Focus samples / changes',
      'bench.r1.scenario': '<strong>Chrome 3-Tab</strong> <code>verify:chrome</code>',
      'bench.r1.parallel': '<strong>1303.9 ms</strong> wall',
      'bench.r1.serial': '3844.2 ms',
      'bench.r1.speedup': '<strong class="speed">2.95×</strong>',
      'bench.r1.focus': '31 / <strong>0</strong>',
      'bench.r2.scenario': '<strong>Cross-App</strong> <code>verify:cross-app</code>',
      'bench.r2.parallel': '<strong>791.1 ms</strong> wall',
      'bench.r2.serial': '1693.8 ms',
      'bench.r2.speedup': '<strong class="speed">2.67×</strong>',
      'bench.r2.focus': '22 / <strong>0</strong>',
      'bench.r3.scenario':
        '<strong>Interactive E2E</strong> <code>verify:e2e-interactive</code>',
      'bench.r3.parallel': '<strong>829.29 ms</strong> wall',
      'bench.r3.serial': '2016.05 ms',
      'bench.r3.speedup': '<strong class="speed">2.43×</strong>',
      'bench.r3.focus': '115 / <strong>0</strong>',
      'bench.r4.scenario': 'Persistent helper RPC vs oneshot spawn',
      'bench.r4.parallel': '<strong>1.82 ms</strong> median',
      'bench.r4.serial': '69.36 ms median',
      'bench.r4.speedup': '<strong class="speed">38.11×</strong>',
      'bench.r4.focus': '— (5 samples each)',
      'bench.footnote':
        'Verification artifacts land in the gitignored <code>.paradesk-test-artifacts/</code> directory. If the display sleeps or the screen is locked, capture fails with <code>SCStreamError -3811</code> and the cross-app script reports <code>PARTIAL PASS</code> + <code>screen_locked</code> instead of pretending success.',

      'compat.eyebrow': 'REAL-WORLD COMPATIBILITY',
      'compat.title': 'Honest per-app matrix, verified on real windows.',
      'compat.lead':
        'Every row was exercised on the reference machine with harmless, reversible actions. Paradesk is not a sandbox and does not make every app background-controllable — where a channel does not work, this matrix says so.',
      'compat.h.app': 'App',
      'compat.h.channel': 'Channel',
      'compat.h.bgRead': 'Background read',
      'compat.h.bgWrite': 'Background write',
      'compat.h.slice': 'Micro-slice write',
      'compat.h.evidence': 'Evidence & caveats',
      'compat.r1.app': 'Chrome <small>159.0.8154.110</small>',
      'compat.r1.channel': 'Engine A · CDP',
      'compat.r1.bgRead': '<span class="mark">✅</span>',
      'compat.r1.bgWrite': '<span class="mark">✅</span>',
      'compat.r1.slice': '—',
      'compat.r1.evidence':
        '<strong>2.95×</strong>; 3 owned background tabs, 31 focus samples / 0 changes; background upload-file via DOM.setFileInputFiles (no file dialog); press-key via Input.dispatchKeyEvent.',
      'compat.r2.app': 'Gemini.app <small>com.google.GeminiMacOS · Electron</small>',
      'compat.r2.channel': 'Engine B · native_ax',
      'compat.r2.bgRead': '<span class="mark">✅</span>',
      'compat.r2.bgWrite': '<span class="mark">✅</span>',
      'compat.r2.slice': '<span class="mark">✅</span>',
      'compat.r2.evidence':
        'AXWindow tree readable (181 nodes in probe). Background set-value: <strong>0.215%</strong> pixel diff; background type: <strong>0.118%</strong>; AXPress new chat: <strong>64.752%</strong> — frontmost unchanged. Background Cmd+V is swallowed (<strong>0%</strong> diff, clipboard restored ~141 ms). Micro-slice paste: AXValue confirmed in <strong>115–147 ms</strong>, slice ~771 ms, clipboard restored.',
      'compat.r3.app': 'Finder.app <small>AppKit</small>',
      'compat.r3.channel': 'Engine B · background AX + SCK',
      'compat.r3.bgRead': '<span class="mark">✅</span>',
      'compat.r3.bgWrite': '<span class="mark">✅</span> (AX)',
      'compat.r3.slice': '—',
      'compat.r3.evidence':
        '7 AX nodes; screenshot <strong>1840×872</strong>; atomic-paste --dry-run <strong>2.76 ms</strong> with clipboard and focus restored.',
      'compat.r4.app': 'BaiduNetdisk <small>BaiduNetdisk_mac</small>',
      'compat.r4.channel': 'Engine B · native_coords',
      'compat.r4.bgRead': '<span class="mark">⚠️</span> Capture only',
      'compat.r4.bgWrite': '<span class="mark">❌</span>',
      'compat.r4.slice': '<span class="mark">✅</span>',
      'compat.r4.evidence':
        'No AXWindow; manual AX unlock returns <strong>-25205</strong> / <strong>-25208</strong>; app-level 132 nodes, readable=false. Background scroll/click <strong>0%</strong> diff; focus-without-raise <strong>0%</strong>. Micro-slice scroll <strong>1.214%</strong> diff (~772 ms slice); navigation click <strong>35.605%</strong>; prior frontmost restored.',
      'compat.r5.app': 'Quark (夸克) <small>Closed UI shell</small>',
      'compat.r5.channel': 'Engine B · native_coords',
      'compat.r5.bgRead': '<span class="mark">⚠️</span> Capture only',
      'compat.r5.bgWrite': '<span class="mark">❌</span>',
      'compat.r5.slice': '<span class="mark">✅</span>',
      'compat.r5.evidence':
        'No AXWindow; app-level 320 nodes (capped), readable=false. Background scroll/click <strong>0%</strong>; micro-slice scroll <strong>50.623%</strong> diff; dialog-close click <strong>80.652%</strong>; navigation clicks <strong>18.501%</strong> / <strong>0.079%</strong>; ~0.9–1.1 s per action; prior frontmost restored.',
      'compat.c1':
        '<strong>Electron background paste ❌:</strong> Gemini.app ignores directed background Cmd+V — use set-value, type, or AXPress for background edits, and atomic-paste --delivery micro-slice when a real paste is required.',
      'compat.c2':
        '<strong>Closed UI shells ⚠️:</strong> apps with neither an AXWindow nor a CDP port still capture in the background, but writes need --delivery micro-slice, briefly switching foreground/Space for ~0.8–1.1 s before restoring. That is not zero-interruption.',
      'compat.c3':
        '<strong>Display sleep / lock screen ⚠️:</strong> ScreenCaptureKit fails while the display sleeps (SCStreamError -3811), and AX trees hide normal windows on a locked screen. Scripts run caffeinate and report PARTIAL PASS + screen_locked.',

      'lessons.eyebrow': 'ENGINEERING DEEP DIVE',
      'lessons.title': 'Four hard-won engineering lessons.',
      'lessons.lead':
        'Every fix below is in the shipped code and covered by the verification scripts. These are the problems that surfaced during live multi-app testing.',
      'lessons.l1.tag': 'MACOS 26 · SCREENCAPTUREKIT',
      'lessons.l1.title': 'Same-identity ScreenCaptureKit hang',
      'lessons.l1.body':
        'Multiple paradesk-native processes with the same binary identity calling SCScreenshotManager.captureImage on different windows at once could hang the capture path and trigger SWIFT TASK CONTINUATION MISUSE.',
      'lessons.l1.fix':
        '<strong>Fix:</strong> ScreenCapture.swift serializes only the critical capture section through a cross-process flock plus a timeout. AX reads, CDP calls, and dry-run operations still overlap — the cross-app run finished in 791.1 ms, still 2.67× faster than serial.',
      'lessons.l2.tag': 'ELECTRON · CLIPBOARD',
      'lessons.l2.title': 'Cmd+V swallowed; fixed delays race the clipboard',
      'lessons.l2.body':
        'Gemini.app ignored background directed Cmd+V and the field stayed empty. Early micro-slice defaults (settleMs=120, sliceMs=200) restored the clipboard before paste consumption, pasting stale text; longer fixed delays still failed with an image clipboard.',
      'lessons.l2.fix':
        '<strong>Fix:</strong> poll AXFocusedUIElement AXValue after paste (pasteConsumption=ax_focused_value, typically 115–147 ms) and snapshot/restore the full NSPasteboardItem set. Defaults are now settleMs=1000, sliceMs=1500; results report pasteConsumedConfirmed, pasteConsumeWaitMs, and clipboardContentMatchesOriginal.',
      'lessons.l3.tag': 'ACCESSIBILITY · AX TREE',
      'lessons.l3.title': 'Deep AX trees vs default index mismatch',
      'lessons.l3.body':
        'Gemini.app reply text sits at AX depth 9, so the default tree (maxDepth=8) never shows the leaf. Worse, click / set-value --index build indices from the default traversal, so indices taken from tree --max-depth 20 point at different nodes.',
      'lessons.l3.fix':
        '<strong>Rule:</strong> use tree --max-depth 20 --max-nodes 3000 for reading only, and take indices for index-based writes from the default tree output.',
      'lessons.l4.tag': 'CLOSED UI SHELLS · MICRO-SLICE',
      'lessons.l4.title': 'Closed shells ignore focus-without-raise',
      'lessons.l4.body':
        'BaiduNetdisk and Quark have no AXWindow; AX unlock returns -25205 (AXManualAccessibility unsupported) / -25208 (AXEnhancedUserInterface not implemented). Directed SLEventPostToPid / CGEventPostToPid input and SkyLight focus-without-raise reported success but changed 0 pixels.',
      'lessons.l4.fix':
        '<strong>Fix:</strong> micro-slice — activate, wait until the target is frontmost and on-screen (~120 ms settle; 40 ms was too short), send input via the global cghidEventTap, then restore and verify the prior frontmost app. Every result reports delivery, frontmostBefore/During/After, and focusSliceMs.',

      'qs.eyebrow': 'QUICK START',
      'qs.title': 'Clone, build, verify, connect.',
      'qs.lead':
        'One repository, one local daemon, one persistent Swift helper. Everything can be verified on your own Mac before you trust a single number.',
      'qs.req.macos': 'macOS 14+ (tested 26.6.2)',
      'qs.req.swift': 'Swift 6 toolchain (tested 6.3.3)',
      'qs.req.node': 'Node.js 20+ (tested v23.10.0)',
      'qs.req.chrome': 'Google Chrome (tested 159)',
      'qs.tab.build': 'Build & Verify',
      'qs.tab.mcp': 'MCP Config',
      'qs.tab.skill': 'Agent Skill',
      'qs.tab.cli': 'CLI Examples',
      'qs.build.caption':
        'Build the TypeScript CLI/daemon and the Swift 6 native helper, run the test suite, then verify the benchmark claims on your own Mac.',
      'qs.build.note':
        '<strong>macOS TCC permissions:</strong> grant your terminal and paradesk-native Accessibility (AX tree reads, AXPress, AXSetValue, directed input) and Screen Recording (ScreenCaptureKit capture) under System Settings → Privacy &amp; Security. Missing permissions return structured JSON with a non-zero exit code.',
      'qs.mcp.caption':
        'paradesk mcp is a dependency-free stdio JSON-RPC 2.0 server. Replace the path with your checkout — or use "command": "paradesk", "args": ["mcp"] after npm link.',
      'qs.mcp.toolsLabel': 'Exposed MCP tools:',
      'qs.skill.caption':
        'The repository ships a portable Agent Skill with channel routing, workflows, and a complete CLI/MCP reference. Install it into the shared local skills directory.',
      'qs.skill.note':
        'The skill lives at <code>skills/paradesk/SKILL.md</code>; <code>references/cli-and-mcp.md</code> has the full command and MCP reference.',
      'qs.cli.caption':
        'Daemon telemetry, channel probing, Engine A browser sessions, Engine B native actions, and guarded micro-slice delivery.',

      'code.build':
        '# Requirements: macOS 14+, Swift 6 toolchain, Node.js 20+, Google Chrome\n' +
        'npm install\n' +
        'npm run build:all        # tsc -> dist/ + Swift release helper\n' +
        'npm test                 # 25 Vitest specs across 5 files\n' +
        '\n' +
        '# Verify on your own machine (local pages/windows, isolated socket)\n' +
        'npm run verify:chrome           # 3 parallel background tabs -> ~2.95x, 0 focus changes\n' +
        'npm run verify:cross-app        # Chrome tab + Gemini + Finder -> ~2.67x\n' +
        'npm run verify:e2e-interactive  # 2 AppKit windows + 1 Chrome tab -> ~2.43x\n' +
        '\n' +
        '# Optional: Chrome CDP on 9222 with a dedicated profile\n' +
        'curl -s http://127.0.0.1:9222/json/version\n' +
        '"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \\\n' +
        '  --remote-debugging-port=9222 --user-data-dir="$HOME/.paradesk/chrome-profile"',
      'code.skill':
        'npm install && npm run build:all && npm link\n' +
        '\n' +
        'mkdir -p ~/.agents/skills\n' +
        'ln -s "$(pwd)/skills/paradesk" ~/.agents/skills/paradesk',
      'code.cli':
        '# Daemon telemetry and channel routing\n' +
        'paradesk status --json\n' +
        'paradesk probe-app --app Gemini --json\n' +
        '\n' +
        '# Engine A — owned background Chrome tabs\n' +
        'paradesk browser open https://example.com --worker worker-a --ttl 300000\n' +
        'paradesk browser act <sessionId> snapshot\n' +
        'paradesk browser act <sessionId> screenshot --out /tmp/shot.png --format png\n' +
        '\n' +
        '# Engine B — native AX + ScreenCaptureKit\n' +
        'paradesk native windows --app Gemini --json\n' +
        'paradesk native tree --pid <pid> --window-id <wid> --max-depth 6 --max-nodes 200\n' +
        'paradesk native screenshot --window-id <wid> --out /tmp/gemini.png --format png\n' +
        '\n' +
        '# Guarded micro-slice dry-run (clipboard + focus restored)\n' +
        "paradesk native atomic-paste --pid <pid> --window-id <wid> --text 'hello' --dry-run --human-idle-ms 0",

      'sec.eyebrow': 'SECURITY & LIMITATIONS',
      'sec.title': 'Explicit guarantees. Explicit boundaries.',
      'sec.lead':
        'Paradesk reports what actually happened — delivery mode, focus transitions, clipboard state, and structured errors. Nothing is hidden behind a success exit code.',
      'sec.security.title': 'Security model',
      'sec.limits.title': 'Known limitations',
      'sec.s1':
        '<strong>Strict tab ownership.</strong> Engine A only operates on targetIds created by Target.createTarget for its own session; any other target is refused with a structured error. Sessions clean up on close, TTL expiry, daemon shutdown, or signal.',
      'sec.s2':
        '<strong>Read-only by default.</strong> Verification scripts list apps/windows, read AX trees, capture screenshots, and run atomic-* --dry-run. Live writes ran only with explicit authorization on harmless reversible controls.',
      'sec.s3':
        '<strong>Human-first input yield.</strong> Atomic micro-slice actions check HID idle time via CGEventSource.secondsSinceLastEventType; if you are active they wait up to --human-idle-ms (default 1500 ms) and otherwise abort with human_active.',
      'sec.s4':
        '<strong>Clipboard &amp; focus restore.</strong> Micro-slice snapshots the frontmost app and full pasteboard, then reports clipboardRestored, clipboardContentMatchesOriginal, and focusRestored. --dry-run restores the clipboard without sending key events.',
      'sec.s5':
        '<strong>Safe error contract.</strong> Failures are structured (window_not_found, wait_timeout, human_active, screen_locked, permission_denied, …) with non-zero exit codes; private frameworks are dlsym-probed, never hard-linked.',
      'sec.l1':
        '<strong>ScreenCaptureKit concurrency.</strong> Same-identity captures serialize through flock and an in-process async gate; only the capture critical section blocks, so AX/CDP/dry-run overlap.',
      'sec.l2':
        '<strong>Display sleep &amp; locked screen.</strong> ScreenCaptureKit fails while the display sleeps (SCStreamError -3811) and AX hides normal windows when locked; scripts report PARTIAL PASS + screen_locked.',
      'sec.l3':
        '<strong>Closed UI shells.</strong> Apps without AXWindow or CDP (BaiduNetdisk, Quark) need --delivery micro-slice for writes, briefly changing foreground focus (~0.8–1.1 s) before restoring.',
      'sec.l4':
        '<strong>Electron background paste.</strong> Tested Electron apps ignore directed background Cmd+V; use set-value / type / AXPress, or atomic-paste --delivery micro-slice with AX consumption confirmation.',
      'sec.l5':
        '<strong>AX index stability.</strong> Indices from a deep tree traversal do not match the default traversal used by click / set-value --index — deep trees are read-only.',
      'sec.l6':
        '<strong>Persistent screenshot gate.</strong> paradesk-native serve serializes in-process captures with an async gate; other commands dispatch concurrently inside the persistent process.',

      'footer.tagline':
        'Parallel desktop execution for multi-agent workflows on macOS. Background Chrome tabs over CDP, a persistent Swift 6 native helper, per-window locks, and adaptive micro-timeslicing.',
      'footer.docsTitle': 'DOCS',
      'footer.readmeEn': 'README (English)',
      'footer.readmeZh': '简体中文 README',
      'footer.skill': 'Agent Skill',
      'footer.compat': 'Compatibility Matrix',
      'footer.projectTitle': 'PROJECT',
      'footer.issues': 'Issues & PRs',
      'footer.licenseLink': 'License (MITNC-1.0)',
      'footer.backTop': 'Back to top ↑',
      'footer.licenseLine': 'MIT + NO CLAUDE License (MITNC-1.0) · © 2026 Zoybzo',
      'footer.built': 'Zero-dependency static site · no CDN, no trackers.',

      'copy.copy': 'Copy',
      'copy.copied': 'Copied!',
      'copy.aria': 'Copy code'
    },

    zh: {
      'meta.title': 'Paradesk — 在一台 Mac 上并行运行多个 Agent',
      'meta.description':
        '在一台 Mac 上并行运行多个 Agent，不再抢焦点。后台 Chrome CDP 标签页、原生 macOS AX + ScreenCaptureKit、1.82 ms 常驻 Swift 6 助手与受保护的 micro-slice 投递——实测 2.95× 加速、0 次焦点切换。',
      'meta.ogLocale': 'zh_CN',

      'a11y.skip': '跳到正文',
      'nav.aria': '主导航',
      'nav.menu': '切换导航菜单',
      'nav.home': 'Paradesk 首页',
      'nav.benchmarks': '实测基准',
      'nav.router': '通道路由',
      'nav.compatibility': '兼容性',
      'nav.lessons': '工程经验',
      'nav.quickstart': '快速开始',
      'nav.github': 'GitHub',
      'nav.githubAria': '在 GitHub 上查看 Paradesk',

      'hero.badge': 'v0.2 · macOS 14+ · MITNC-1.0',
      'hero.titleA': '在一台 Mac 上并行<span class="nowrap">运行</span>多个 Agent。',
      'hero.titleB': '不抢焦点。',
      'hero.subtitle':
        'Paradesk 通过一个本地守护进程为每个 worker 提供独立会话：基于 CDP 的真正并行 Chrome 标签页、面向原生 macOS 应用的后台 AX + ScreenCaptureKit，以及只在后台输入确实不可行时才使用的、如实上报的 micro-slice 投递。',
      'hero.cta.quickstart': '快速开始',
      'hero.cta.github': '在 GitHub 查看',
      'hero.meta': '实测环境：macOS 26.6.2 arm64 · Swift 6.3.3 · Node v23.10.0 · Chrome 159',
      'hero.panelAria': '并发执行泳道示意',

      'panel.live': '实时并发',
      'panel.count': '3 个 CDP 标签 · 2.95×',
      'panel.lane1': 'CHROME CDP · 标签 1',
      'panel.lane1meta': '后台 · T+0 ms',
      'panel.lane2': 'CHROME CDP · 标签 2',
      'panel.lane2meta': '后台 · DOM/上传',
      'panel.lane3': 'CHROME CDP · 标签 3',
      'panel.lane3meta': '后台 · 截图',
      'panel.lane4': 'SWIFT 6 · SERVE',
      'panel.lane4meta': '~1.82 ms / RPC',
      'panel.lane5': 'MICRO-SLICE · 受保护',
      'panel.lane5meta': '~0.77 s 时间片',
      'panel.footer': '后台模式：0 次焦点切换 · 剪贴板已还原',

      'metrics.eyebrow': '实测数据，不是估算',
      'metrics.title': '真实桌面上的真实加速。',
      'metrics.lead':
        '以下每个数字都来自同一台未锁屏 Mac 上对仓库内验证脚本的多次真实运行。没有任何合成计时或估算值。',
      'metrics.chrome.label': 'Chrome 3 标签',
      'metrics.chrome.sub': '并行 1303.9 ms wall vs 串行 3844.2 ms · 31 次采样 / 0 次变化',
      'metrics.cross.label': '跨应用',
      'metrics.cross.sub': '并行 791.1 ms wall vs 串行 1693.8 ms · 22 次采样 / 0 次变化',
      'metrics.e2e.label': '交互式 E2E',
      'metrics.e2e.sub': '并行 829.29 ms wall vs 串行 2016.05 ms · 115 次采样 / 0 次变化',
      'metrics.rpc.label': '常驻助手 RPC',
      'metrics.rpc.sub': '比 69.36 ms 的 oneshot 启动快 38.11× · 各 5 次采样',
      'metrics.focus.label': '后台模式下的焦点切换',
      'metrics.focus.sub': 'Chrome · Gemini.app · Finder 全程留在前台窗口之后',

      'router.eyebrow': '交互式通道路由',
      'router.title': '选目标，看精确路径。',
      'router.lead':
        'Paradesk 不会假装所有应用都能后台运行。选择一个目标，查看推荐引擎、投递模式、焦点行为、实测证据与可直接复制的 CLI。',
      'router.tab.chrome': 'Chrome 网页',
      'router.tab.gemini': 'Gemini.app',
      'router.tab.finder': 'Finder',
      'router.tab.netdisk': '百度网盘 & 夸克',
      'router.tab.paste': '真实粘贴',
      'router.kicker': '通道路由',
      'router.evidenceTitle': '实测证据',
      'router.cliTitle': '可复制 CLI',
      'router.probeLabel': '先探测',
      'table.scrollHint': '左右滑动查看完整表格 →',

      'why.eyebrow': '为什么是 Paradesk',
      'why.title': '共享真实桌面，并行通道，不复制虚拟机。',
      'why.lead':
        '绝大多数 computer-use agent 默认整个桌面只有一个活动焦点：一个前台窗口、一个指针、一份剪贴板。虚拟机靠复制整台机器解决隔离，也复制了每一个登录态。Paradesk 保留真实桌面，并在目标支持时优先使用无需前台所有权的通道。',
      'why.h.capability': '能力',
      'why.h.cua': '传统单焦点 CUA',
      'why.h.vm': 'macOS 虚拟机（Tart / Lume）',
      'why.h.p': 'Paradesk',
      'why.r1.cap': '同应用浏览器并发',
      'why.r1.cua': '<span class="mark">❌</span> 在单个前台窗口上串行',
      'why.r1.vm': '<span class="mark">✅</span> 独立虚拟机、独立 Chrome',
      'why.r1.p':
        '<span class="mark">✅</span> <strong>宿主 Chrome 中并行后台 CDP 标签页</strong> — 3 个标签，2.95×',
      'why.r2.cap': '原生后台读取',
      'why.r2.cua': '<span class="mark">⚠️</span> 往往需要前台或可见窗口',
      'why.r2.vm': '<span class="mark">✅</span> 各自虚拟机内',
      'why.r2.p':
        '<span class="mark">✅</span> 对被遮挡窗口使用 AX 树 + ScreenCaptureKit，无需激活',
      'why.r3.cap': '原生后台写入',
      'why.r3.cua': '<span class="mark">❌</span> 只能驱动前台窗口',
      'why.r3.vm': '<span class="mark">✅</span> 各自虚拟机内',
      'why.r3.p':
        '<span class="mark">⚠️</span> Electron（Gemini.app）可真正后台 AX 写入；封闭外壳需要 ~0.8–1.1 s micro-slice',
      'why.r4.cap': '复用已有登录态',
      'why.r4.cua': '<span class="mark">✅</span> 宿主会话',
      'why.r4.vm': '<span class="mark">❌</span> 每台虚拟机需重新登录',
      'why.r4.p':
        '<span class="mark">✅</span> 宿主会话：已有 Cookie、应用与账号',
      'why.r5.cap': '焦点抢占',
      'why.r5.cua': '<span class="mark">❌</span> 独占前台',
      'why.r5.vm': '<span class="mark">✅</span> 不占宿主焦点',
      'why.r5.p':
        '<span class="mark">✅</span> <strong>所有后台实测 0 次焦点切换</strong>；micro-slice 仅短暂激活后还原',
      'why.r6.cap': '宿主内存与磁盘',
      'why.r6.cua': '<span class="mark">✅</span> 低',
      'why.r6.vm': '<span class="mark">❌</span> 高：每台虚拟机一整套系统镜像',
      'why.r6.p':
        '<span class="mark">✅</span> 低：一个守护进程 + 一个常驻 Swift 助手',
      'why.r7.cap': 'Apple 2 台虚拟机上限',
      'why.r7.cua': '<span class="mark">—</span> 不适用',
      'why.r7.vm': '<span class="mark">❌</span> 最多同时 2 台 macOS 虚拟机',
      'why.r7.p':
        '<span class="mark">✅</span> 无虚拟机数量上限；写入仅按 pid:windowId 串行',

      'bench.eyebrow': '实测基准',
      'bench.title': '真实测得的加速，不是合成数字。',
      'bench.lead':
        '每个数字都逐字取自仓库内脚本的多次真实运行：同一台机器、同一份 Chrome 配置、同一个未锁屏桌面。',
      'bench.imgAlt':
        'Paradesk 实测基准：Chrome 3 标签 2.95×、跨应用 2.67×、交互式 E2E 2.43×，常驻助手 RPC 比 oneshot 启动快 38.11×。',
      'bench.note':
        '在未锁屏的桌面上实测：macOS 26.6.2（arm64）· Swift 6.3.3 · Node v23.10.0 · Chrome 159.0.8154.110。所有数字均逐字取自仓库 scripts/ 的多次真实运行。',
      'bench.h.scenario': '场景',
      'bench.h.parallel': '并行耗时',
      'bench.h.serial': '串行基线',
      'bench.h.speedup': '加速比',
      'bench.h.focus': '焦点采样 / 变化次数',
      'bench.r1.scenario': '<strong>Chrome 3 标签</strong> <code>verify:chrome</code>',
      'bench.r1.parallel': '<strong>1303.9 ms</strong> wall',
      'bench.r1.serial': '3844.2 ms',
      'bench.r1.speedup': '<strong class="speed">2.95×</strong>',
      'bench.r1.focus': '31 / <strong>0</strong>',
      'bench.r2.scenario': '<strong>跨应用</strong> <code>verify:cross-app</code>',
      'bench.r2.parallel': '<strong>791.1 ms</strong> wall',
      'bench.r2.serial': '1693.8 ms',
      'bench.r2.speedup': '<strong class="speed">2.67×</strong>',
      'bench.r2.focus': '22 / <strong>0</strong>',
      'bench.r3.scenario':
        '<strong>交互式 E2E</strong> <code>verify:e2e-interactive</code>',
      'bench.r3.parallel': '<strong>829.29 ms</strong> wall',
      'bench.r3.serial': '2016.05 ms',
      'bench.r3.speedup': '<strong class="speed">2.43×</strong>',
      'bench.r3.focus': '115 / <strong>0</strong>',
      'bench.r4.scenario': '常驻助手 RPC vs oneshot 启动',
      'bench.r4.parallel': '<strong>1.82 ms</strong> 中位数',
      'bench.r4.serial': '69.36 ms 中位数',
      'bench.r4.speedup': '<strong class="speed">38.11×</strong>',
      'bench.r4.focus': '—（各 5 次采样）',
      'bench.footnote':
        '验证产物写入被 .gitignore 忽略的 <code>.paradesk-test-artifacts/</code> 目录。若显示器休眠或锁屏，截图会以 <code>SCStreamError -3811</code> 失败，跨应用脚本会如实报告 <code>PARTIAL PASS</code> + <code>screen_locked</code>，而不是假装成功。',

      'compat.eyebrow': '真实应用兼容矩阵',
      'compat.title': '逐应用如实呈现，全部在真实窗口上验证。',
      'compat.lead':
        '每一行都在参考机器上用无害、可逆的操作实际跑过。Paradesk 不是沙箱，也不能让所有应用都变成后台可控——某个通道不行时，这张矩阵会直接写明。',
      'compat.h.app': '应用',
      'compat.h.channel': '通道',
      'compat.h.bgRead': '后台读取',
      'compat.h.bgWrite': '后台写入',
      'compat.h.slice': '微时间片写入',
      'compat.h.evidence': '证据与注意事项',
      'compat.r1.app': 'Chrome <small>159.0.8154.110</small>',
      'compat.r1.channel': 'Engine A · CDP',
      'compat.r1.bgRead': '<span class="mark">✅</span>',
      'compat.r1.bgWrite': '<span class="mark">✅</span>',
      'compat.r1.slice': '—',
      'compat.r1.evidence':
        '<strong>2.95×</strong>；3 个自有后台标签，31 次焦点采样 / 0 次变化；后台上传文件通过 DOM.setFileInputFiles（不弹文件框）；press-key 走 Input.dispatchKeyEvent。',
      'compat.r2.app': 'Gemini.app <small>com.google.GeminiMacOS · Electron</small>',
      'compat.r2.channel': 'Engine B · native_ax',
      'compat.r2.bgRead': '<span class="mark">✅</span>',
      'compat.r2.bgWrite': '<span class="mark">✅</span>',
      'compat.r2.slice': '<span class="mark">✅</span>',
      'compat.r2.evidence':
        'AXWindow 树可读（探测 181 个节点）。后台 set-value：<strong>0.215%</strong> 像素差异；后台 type：<strong>0.118%</strong>；AXPress 新对话：<strong>64.752%</strong>——前台未变。后台 Cmd+V 被吞（<strong>0%</strong> 差异，剪贴板约 141 ms 后还原）。Micro-slice 粘贴：AXValue 在 <strong>115–147 ms</strong> 内确认消费，时间片 ~771 ms，剪贴板已还原。',
      'compat.r3.app': 'Finder.app <small>AppKit</small>',
      'compat.r3.channel': 'Engine B · background AX + SCK',
      'compat.r3.bgRead': '<span class="mark">✅</span>',
      'compat.r3.bgWrite': '<span class="mark">✅</span> (AX)',
      'compat.r3.slice': '—',
      'compat.r3.evidence':
        '7 个 AX 节点；截图为 <strong>1840×872</strong>；atomic-paste --dry-run <strong>2.76 ms</strong>，剪贴板与焦点均已还原。',
      'compat.r4.app': 'BaiduNetdisk <small>BaiduNetdisk_mac</small>',
      'compat.r4.channel': 'Engine B · native_coords',
      'compat.r4.bgRead': '<span class="mark">⚠️</span> 仅截图',
      'compat.r4.bgWrite': '<span class="mark">❌</span>',
      'compat.r4.slice': '<span class="mark">✅</span>',
      'compat.r4.evidence':
        '无 AXWindow；手动 AX 解锁返回 <strong>-25205</strong> / <strong>-25208</strong>；应用级 132 个节点，readable=false。后台滚动/点击 <strong>0%</strong> 差异；focus-without-raise <strong>0%</strong>。Micro-slice 滚动 <strong>1.214%</strong> 差异（~772 ms 时间片）；导航点击 <strong>35.605%</strong>；原前台应用已还原。',
      'compat.r5.app': 'Quark（夸克） <small>封闭 UI 外壳</small>',
      'compat.r5.channel': 'Engine B · native_coords',
      'compat.r5.bgRead': '<span class="mark">⚠️</span> 仅截图',
      'compat.r5.bgWrite': '<span class="mark">❌</span>',
      'compat.r5.slice': '<span class="mark">✅</span>',
      'compat.r5.evidence':
        '无 AXWindow；应用级 320 个节点（已截断），readable=false。后台滚动/点击 <strong>0%</strong>；micro-slice 滚动 <strong>50.623%</strong> 差异；关闭对话框点击 <strong>80.652%</strong>；导航点击 <strong>18.501%</strong> / <strong>0.079%</strong>；每个动作约 0.9–1.1 s；原前台应用已还原。',
      'compat.c1':
        '<strong>Electron 后台粘贴 ❌：</strong>Gemini.app 会忽略定向的后台 Cmd+V——后台编辑请用 set-value、type 或 AXPress；必须真实粘贴时用 atomic-paste --delivery micro-slice。',
      'compat.c2':
        '<strong>封闭 UI 外壳 ⚠️：</strong>既无 AXWindow 也无 CDP 端口的应用仍可后台截图，但写入需要 --delivery micro-slice，会短暂切换前台/Space 约 0.8–1.1 s 后还原。这不是零打断。',
      'compat.c3':
        '<strong>显示器休眠 / 锁屏 ⚠️：</strong>显示器休眠时 ScreenCaptureKit 会失败（SCStreamError -3811），锁屏时 AX 树也不会暴露普通窗口。脚本会运行 caffeinate，并如实报告 PARTIAL PASS + screen_locked。',

      'lessons.eyebrow': '工程深入',
      'lessons.title': '四条踩坑换来的工程经验。',
      'lessons.lead':
        '下面的每个修复都已进入正式代码，并由验证脚本覆盖。它们都是真实多应用测试中暴露出来的问题。',
      'lessons.l1.tag': 'MACOS 26 · SCREENCAPTUREKIT',
      'lessons.l1.title': '同二进制身份的 ScreenCaptureKit 卡死',
      'lessons.l1.body':
        '多个同二进制身份的 paradesk-native 进程同时对不同窗口调用 SCScreenshotManager.captureImage 时，截图路径可能卡死并触发 SWIFT TASK CONTINUATION MISUSE。',
      'lessons.l1.fix':
        '<strong>修复：</strong>ScreenCapture.swift 只通过跨进程 flock + 超时串行化最关键的截图临界区。AX 读取、CDP 调用与 dry-run 仍然并行——跨应用测试仍以 791.1 ms 完成，比串行快 2.67×。',
      'lessons.l2.tag': 'ELECTRON · CLIPBOARD',
      'lessons.l2.title': 'Cmd+V 被吞；固定延迟与剪贴板赛跑',
      'lessons.l2.body':
        'Gemini.app 会忽略后台定向 Cmd+V，输入框始终为空。早期 micro-slice 默认值（settleMs=120，sliceMs=200）会在粘贴被消费前就还原剪贴板，导致粘贴出旧文本；加大固定延迟对纯文本有效，但遇到图片剪贴板又会失败。',
      'lessons.l2.fix':
        '<strong>修复：</strong>粘贴后轮询 AXFocusedUIElement 的 AXValue（pasteConsumption=ax_focused_value，通常 115–147 ms），并对完整 NSPasteboardItem 集合做快照/还原，保留图片与富文本。默认值改为 settleMs=1000、sliceMs=1500；结果上报 pasteConsumedConfirmed、pasteConsumeWaitMs 与 clipboardContentMatchesOriginal。',
      'lessons.l3.tag': 'ACCESSIBILITY · AX TREE',
      'lessons.l3.title': '深层 AX 树与默认索引不匹配',
      'lessons.l3.body':
        'Gemini.app 的回复文本位于 AX 深度 9，默认树（maxDepth=8）根本看不到叶子节点。更麻烦的是，click / set-value --index 按默认遍历建立索引，因此取自 tree --max-depth 20 的索引会指向不同节点。',
      'lessons.l3.fix':
        '<strong>规则：</strong>tree --max-depth 20 --max-nodes 3000 只用于读取；基于索引的写入必须使用默认 tree 输出的索引。',
      'lessons.l4.tag': 'CLOSED UI SHELLS · MICRO-SLICE',
      'lessons.l4.title': '封闭外壳无视 focus-without-raise',
      'lessons.l4.body':
        'BaiduNetdisk 与 Quark 没有 AXWindow；AX 解锁返回 -25205（不支持 AXManualAccessibility）/ -25208（未实现 AXEnhancedUserInterface）。定向的 SLEventPostToPid / CGEventPostToPid 点击与滚动，以及 SkyLight focus-without-raise 都报告成功，实际却 0 像素变化。',
      'lessons.l4.fix':
        '<strong>修复：</strong>micro-slice——激活窗口，等待目标成为前台且窗口在屏（~120 ms settle，40 ms 太短），通过全局 cghidEventTap 发送输入，然后还原并校验原前台应用。每个结果都上报 delivery、frontmostBefore/During/After 与 focusSliceMs。',

      'qs.eyebrow': '快速开始',
      'qs.title': '克隆、构建、验证、接入。',
      'qs.lead':
        '一个仓库、一个本地守护进程、一个常驻 Swift 助手。在相信任何数字之前，都可以先在自己的 Mac 上完整验证。',
      'qs.req.macos': 'macOS 14+（实测 26.6.2）',
      'qs.req.swift': 'Swift 6 工具链（实测 6.3.3）',
      'qs.req.node': 'Node.js 20+（实测 v23.10.0）',
      'qs.req.chrome': 'Google Chrome（实测 159）',
      'qs.tab.build': '构建与验证',
      'qs.tab.mcp': 'MCP 配置',
      'qs.tab.skill': 'Agent Skill',
      'qs.tab.cli': 'CLI 示例',
      'qs.build.caption':
        '构建 TypeScript CLI/守护进程与 Swift 6 原生助手，运行测试套件，然后在你自己的 Mac 上验证基准结论。',
      'qs.build.note':
        '<strong>macOS TCC 权限：</strong>在「系统设置 → 隐私与安全性」中为终端与 paradesk-native 授予「辅助功能」（AX 树读取、AXPress、AXSetValue、定向输入）和「屏幕录制」（ScreenCaptureKit 截图）。缺少权限时会返回结构化 JSON 与非零退出码。',
      'qs.mcp.caption':
        'paradesk mcp 是零依赖的 stdio JSON-RPC 2.0 服务器。把路径替换成你的检出目录——或者在 npm link 后使用 "command": "paradesk", "args": ["mcp"]。',
      'qs.mcp.toolsLabel': '已暴露的 MCP 工具：',
      'qs.skill.caption':
        '仓库自带可移植 Agent Skill，包含通道路由、核心工作流与完整 CLI/MCP 参考。安装到共享的本地 skills 目录即可。',
      'qs.skill.note':
        'Skill 位于 <code>skills/paradesk/SKILL.md</code>；完整的命令与 MCP 参考在 <code>references/cli-and-mcp.md</code>。',
      'qs.cli.caption':
        '守护进程遥测、通道探测、Engine A 浏览器会话、Engine B 原生操作，以及受保护的 micro-slice 投递。',

      'code.build':
        '# 环境要求：macOS 14+、Swift 6 工具链、Node.js 20+、Google Chrome\n' +
        'npm install\n' +
        'npm run build:all        # tsc -> dist/ + 编译 Swift 助手\n' +
        'npm test                 # Vitest：5 个文件共 25 个用例\n' +
        '\n' +
        '# 在自己的机器上验证（仅使用本地页面/窗口与隔离 socket）\n' +
        'npm run verify:chrome           # 3 个并行后台标签 -> ~2.95x，0 次焦点切换\n' +
        'npm run verify:cross-app        # Chrome 标签 + Gemini + Finder -> ~2.67x\n' +
        'npm run verify:e2e-interactive  # 2 个 AppKit 窗口 + 1 个 Chrome 标签 -> ~2.43x\n' +
        '\n' +
        '# 可选：用独立 profile 在 9222 端口开启 Chrome CDP\n' +
        'curl -s http://127.0.0.1:9222/json/version\n' +
        '"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \\\n' +
        '  --remote-debugging-port=9222 --user-data-dir="$HOME/.paradesk/chrome-profile"',
      'code.skill':
        'npm install && npm run build:all && npm link\n' +
        '\n' +
        'mkdir -p ~/.agents/skills\n' +
        'ln -s "$(pwd)/skills/paradesk" ~/.agents/skills/paradesk',
      'code.cli':
        '# 守护进程遥测与通道路由\n' +
        'paradesk status --json\n' +
        'paradesk probe-app --app Gemini --json\n' +
        '\n' +
        '# Engine A — 自有后台 Chrome 标签页\n' +
        'paradesk browser open https://example.com --worker worker-a --ttl 300000\n' +
        'paradesk browser act <sessionId> snapshot\n' +
        'paradesk browser act <sessionId> screenshot --out /tmp/shot.png --format png\n' +
        '\n' +
        '# Engine B — 原生 AX + ScreenCaptureKit\n' +
        'paradesk native windows --app Gemini --json\n' +
        'paradesk native tree --pid <pid> --window-id <wid> --max-depth 6 --max-nodes 200\n' +
        'paradesk native screenshot --window-id <wid> --out /tmp/gemini.png --format png\n' +
        '\n' +
        '# 受保护的 micro-slice dry-run（剪贴板与焦点均还原）\n' +
        "paradesk native atomic-paste --pid <pid> --window-id <wid> --text 'hello' --dry-run --human-idle-ms 0",

      'sec.eyebrow': '安全与局限',
      'sec.title': '明确的保证，明确的边界。',
      'sec.lead':
        'Paradesk 如实报告实际发生的事——投递模式、焦点切换、剪贴板状态与结构化错误。不会用退出码 0 掩盖问题。',
      'sec.security.title': '安全模型',
      'sec.limits.title': '已知局限',
      'sec.s1':
        '<strong>严格的标签归属。</strong>Engine A 只操作由本会话通过 Target.createTarget 创建的 targetId；其他任何标签都会被结构化错误拒绝。会话在关闭、TTL 过期、守护进程退出或收到信号时清理。',
      'sec.s2':
        '<strong>默认只读。</strong>验证脚本只列出应用/窗口、读取 AX 树、截图并运行 atomic-* --dry-run。真实写入仅在明确授权下、针对无害可逆控件执行。',
      'sec.s3':
        '<strong>人类优先让路。</strong>micro-slice 原子操作通过 CGEventSource.secondsSinceLastEventType 检查 HID 空闲时间；如果用户正在操作，会最多等待 --human-idle-ms（默认 1500 ms），否则以 human_active 中止。',
      'sec.s4':
        '<strong>剪贴板与焦点还原。</strong>micro-slice 会快照前台应用与完整剪贴板，并上报 clipboardRestored、clipboardContentMatchesOriginal 与 focusRestored。--dry-run 只写入并还原剪贴板，不发送按键事件。',
      'sec.s5':
        '<strong>安全的错误契约。</strong>失败均为结构化错误（window_not_found、wait_timeout、human_active、screen_locked、permission_denied 等）并伴随非零退出码；私有框架通过 dlsym 运行时探测，不做硬链接。',
      'sec.l1':
        '<strong>ScreenCaptureKit 并发。</strong>同二进制身份的截图通过 flock 与进程内异步门串行化；只有截图临界区被串行，AX/CDP/dry-run 仍可重叠。',
      'sec.l2':
        '<strong>显示器休眠与锁屏。</strong>显示器休眠时 ScreenCaptureKit 失败（SCStreamError -3811），锁屏时 AX 不暴露普通窗口；脚本如实报告 PARTIAL PASS + screen_locked。',
      'sec.l3':
        '<strong>封闭 UI 外壳。</strong>没有 AXWindow 或 CDP 的应用（BaiduNetdisk、Quark）写入必须使用 --delivery micro-slice，会短暂改变前台焦点（约 0.8–1.1 s）后还原。',
      'sec.l4':
        '<strong>Electron 后台粘贴。</strong>实测 Electron 应用会忽略定向后台 Cmd+V；请使用 set-value / type / AXPress，或带 AX 消费确认的 atomic-paste --delivery micro-slice。',
      'sec.l5':
        '<strong>AX 索引稳定性。</strong>深层 tree 遍历的索引与 click / set-value --index 使用的默认遍历不一致——深层树只用于读取。',
      'sec.l6':
        '<strong>常驻截图门。</strong>paradesk-native serve 在进程内用异步门串行化截图；其他命令在常驻进程内并发派发。',

      'footer.tagline':
        '面向 macOS 多智能体工作流的并行桌面执行引擎。CDP 后台 Chrome 标签页、常驻 Swift 6 原生助手、按窗口锁与自适应微时间片。',
      'footer.docsTitle': '文档',
      'footer.readmeEn': 'README（English）',
      'footer.readmeZh': '简体中文 README',
      'footer.skill': 'Agent Skill',
      'footer.compat': '兼容性矩阵',
      'footer.projectTitle': '项目',
      'footer.issues': 'Issue 与 PR',
      'footer.licenseLink': '许可证（MITNC-1.0）',
      'footer.backTop': '返回顶部 ↑',
      'footer.licenseLine': 'MIT + NO CLAUDE License（MITNC-1.0）· © 2026 Zoybzo',
      'footer.built': '零依赖静态站点 · 无 CDN、无跟踪器。',

      'copy.copy': '复制',
      'copy.copied': '已复制',
      'copy.aria': '复制代码'
    }
  };

  var CHANNELS = {
    chrome: {
      en: {
        name: 'Chrome Web',
        summary:
          'Owned background tabs over the DevTools Protocol. The highest-concurrency route for logged-in web apps, including web Gemini and web netdisk clients.',
        engine: 'Engine A · CDP',
        engineClass: 'blue',
        delivery: 'background',
        deliveryClass: 'green',
        focus: '0 focus changes',
        focusClass: 'green',
        evidence: [
          '<strong>2.95×</strong> — 3 owned background tabs finished in 1303.9 ms wall vs 3844.2 ms serial; 31 focus samples, 0 changes.',
          '<strong>Background DOM input</strong> — upload-file uses DOM.setFileInputFiles with no file dialog; press-key dispatches Input.dispatchKeyEvent.',
          '<strong>Zero focus theft</strong> — original tab count and IDs stayed unchanged (2 before, 2 after); all 3 owned tabs closed.'
        ],
        note: 'Prefer the web version over closed desktop clients whenever an equivalent exists.',
        probe: 'paradesk probe-app --app "Google Chrome" --json',
        cli:
          "paradesk browser open \\\n" +
          "  https://example.com --worker worker-a \\\n" +
          "  --ttl 300000\n" +
          "paradesk browser act <sessionId> type \\\n" +
          "  --selector '#input' --text 'hello'\n" +
          "paradesk browser act <sessionId> \\\n" +
          "  upload-file --selector '#uploader' \\\n" +
          "  --file /abs/path/file.txt\n" +
          "paradesk browser act <sessionId> \\\n" +
          "  press-key --key cmd+a\n" +
          "paradesk browser close <sessionId>"
      },
      zh: {
        name: 'Chrome 网页',
        summary:
          '基于 DevTools Protocol 的专属后台标签页。并发能力最强的通道，适用于已登录的网页应用（包括网页版 Gemini 与网盘客户端）。',
        engine: '引擎 A · CDP',
        engineClass: 'blue',
        delivery: '后台 background',
        deliveryClass: 'green',
        focus: '0 次焦点切换',
        focusClass: 'green',
        evidence: [
          '<strong>2.95×</strong> — 3 个自有后台标签页并行 wall 1303.9 ms，串行基线 3844.2 ms；31 次焦点采样，0 次变化。',
          '<strong>后台 DOM 输入</strong> — upload-file 通过 DOM.setFileInputFiles 完成，不弹文件框；press-key 派发 Input.dispatchKeyEvent。',
          '<strong>零焦点抢占</strong> — 原有标签页数量与 ID 前后一致（操作前 2 个，操作后 2 个）；3 个自有标签页全部关闭。'
        ],
        note: '只要网页版能完成同等任务，优先选它而不是封闭的桌面客户端。',
        probe: 'paradesk probe-app --app "Google Chrome" --json',
        cli:
          "paradesk browser open \\\n" +
          "  https://example.com --worker worker-a \\\n" +
          "  --ttl 300000\n" +
          "paradesk browser act <sessionId> type \\\n" +
          "  --selector '#input' --text 'hello'\n" +
          "paradesk browser act <sessionId> \\\n" +
          "  upload-file --selector '#uploader' \\\n" +
          "  --file /abs/path/file.txt\n" +
          "paradesk browser act <sessionId> \\\n" +
          "  press-key --key cmd+a\n" +
          "paradesk browser close <sessionId>"
      }
    },

    gemini: {
      en: {
        name: 'Gemini.app',
        summary:
          'Electron app with a readable AX tree. True background reads and writes via native_ax — no focus change. Never rely on background Cmd+V.',
        engine: 'Engine B · native_ax',
        engineClass: 'blue',
        delivery: 'background',
        deliveryClass: 'green',
        focus: '0 focus changes',
        focusClass: 'green',
        evidence: [
          '<strong>0.215% pixel diff</strong> — background set-value, 0.118% for background type; AXPress on new chat (64.752%) left the frontmost app unchanged.',
          '<strong>181 AX nodes</strong> in probe; reply text sits at AX depth 9, so read with tree --max-depth 20 --max-nodes 3000.',
          '<strong>Cmd+V is swallowed</strong> — background paste changed 0% (clipboard restored in ~141 ms). Use set-value / type / AXPress, or atomic-paste micro-slice.',
          '<strong>Guarded paste</strong> — micro-slice paste confirmed consumption via AXValue in 115–147 ms, ~771 ms slice, clipboard restored.'
        ],
        note: 'Use default tree indices for click / set-value --index; deep trees are for reading only.',
        probe: 'paradesk probe-app --app Gemini --json',
        cli:
          "paradesk native windows --app Gemini \\\n" +
          "  --json\n" +
          "paradesk native tree --pid <pid> \\\n" +
          "  --window-id <wid> --json\n" +
          "paradesk native tree --pid <pid> \\\n" +
          "  --window-id <wid> --max-depth 20 \\\n" +
          "  --max-nodes 3000\n" +
          "paradesk native set-value --pid <pid> \\\n" +
          "  --window-id <wid> --index <idx> \\\n" +
          "  --value 'hello'\n" +
          "paradesk native click --pid <pid> \\\n" +
          "  --window-id <wid> --index <idx>"
      },
      zh: {
        name: 'Gemini.app',
        summary:
          'Electron 应用，AX 树可读。通过 native_ax 实现真正的后台读写，不切换焦点；切勿依赖后台 Cmd+V。',
        engine: '引擎 B · native_ax',
        engineClass: 'blue',
        delivery: '后台 background',
        deliveryClass: 'green',
        focus: '0 次焦点切换',
        focusClass: 'green',
        evidence: [
          '<strong>0.215% 像素差异</strong> — 后台 set-value；后台 type 为 0.118%；AXPress 新对话（64.752%）后前台应用未变。',
          '<strong>探测到 181 个 AX 节点</strong>；回复文本位于 AX 深度 9，读取时使用 tree --max-depth 20 --max-nodes 3000。',
          '<strong>Cmd+V 被吞</strong> — 后台粘贴 0% 差异（剪贴板约 141 ms 后还原）。请使用 set-value / type / AXPress，或 atomic-paste micro-slice。',
          '<strong>受保护的粘贴</strong> — micro-slice 粘贴通过 AXValue 在 115–147 ms 内确认消费，时间片 ~771 ms，剪贴板已还原。'
        ],
        note: 'click / set-value --index 请使用默认 tree 的索引；深层树只用于读取。',
        probe: 'paradesk probe-app --app Gemini --json',
        cli:
          "paradesk native windows --app Gemini \\\n" +
          "  --json\n" +
          "paradesk native tree --pid <pid> \\\n" +
          "  --window-id <wid> --json\n" +
          "paradesk native tree --pid <pid> \\\n" +
          "  --window-id <wid> --max-depth 20 \\\n" +
          "  --max-nodes 3000\n" +
          "paradesk native set-value --pid <pid> \\\n" +
          "  --window-id <wid> --index <idx> \\\n" +
          "  --value 'hello'\n" +
          "paradesk native click --pid <pid> \\\n" +
          "  --window-id <wid> --index <idx>"
      }
    },

    finder: {
      en: {
        name: 'Finder',
        summary:
          'Standard AppKit target. Background AX reads and actions plus occluded ScreenCaptureKit screenshots, with zero focus changes.',
        engine: 'Engine B · AX + SCK',
        engineClass: 'blue',
        delivery: 'background',
        deliveryClass: 'green',
        focus: '0 focus changes',
        focusClass: 'green',
        evidence: [
          '<strong>7 AX nodes</strong> readable; window screenshot captured at 1840×872 without activating Finder.',
          '<strong>2.76 ms</strong> for atomic-paste --dry-run with clipboard and focus restored.',
          '<strong>0 focus changes</strong> across the Cross-App run (Chrome tab + Gemini.app + Finder.app, 791.1 ms wall, limitations=[]).'
        ],
        note: 'Run atomic-* with --dry-run to validate clipboard restoration before any live action.',
        probe: 'paradesk probe-app --app Finder --json',
        cli:
          "paradesk native windows --app Finder \\\n" +
          "  --json\n" +
          "paradesk native tree --pid <pid> \\\n" +
          "  --window-id <wid>\n" +
          "paradesk native screenshot \\\n" +
          "  --window-id <wid> \\\n" +
          "  --out /tmp/finder.png --format png\n" +
          "paradesk native atomic-paste \\\n" +
          "  --pid <pid> --window-id <wid> \\\n" +
          "  --text 'hello' --dry-run \\\n" +
          "  --human-idle-ms 0"
      },
      zh: {
        name: 'Finder',
        summary:
          '标准 AppKit 目标。后台 AX 读取与操作，配合被遮挡窗口的 ScreenCaptureKit 截图，全程不切换焦点。',
        engine: '引擎 B · AX + SCK',
        engineClass: 'blue',
        delivery: '后台 background',
        deliveryClass: 'green',
        focus: '0 次焦点切换',
        focusClass: 'green',
        evidence: [
          '<strong>7 个 AX 节点</strong>可读；未激活 Finder 即截取窗口图 1840×872。',
          '<strong>2.76 ms</strong> 完成 atomic-paste --dry-run，剪贴板与焦点均已还原。',
          '<strong>0 次焦点切换</strong> — 跨应用测试（Chrome 标签 + Gemini.app + Finder.app）wall 791.1 ms，limitations=[]。'
        ],
        note: '在真实动作前，先用 --dry-run 运行 atomic-* 校验剪贴板还原。',
        probe: 'paradesk probe-app --app Finder --json',
        cli:
          "paradesk native windows --app Finder \\\n" +
          "  --json\n" +
          "paradesk native tree --pid <pid> \\\n" +
          "  --window-id <wid>\n" +
          "paradesk native screenshot \\\n" +
          "  --window-id <wid> \\\n" +
          "  --out /tmp/finder.png --format png\n" +
          "paradesk native atomic-paste \\\n" +
          "  --pid <pid> --window-id <wid> \\\n" +
          "  --text 'hello' --dry-run \\\n" +
          "  --human-idle-ms 0"
      }
    },

    netdisk: {
      en: {
        name: 'BaiduNetdisk & Quark',
        summary:
          'Closed custom UI shells with no AXWindow. Captures stay pure background; writes require the guarded micro-slice path — reported honestly, never disguised as background.',
        engine: 'Engine B · native_coords',
        engineClass: 'amber',
        delivery: 'micro-slice (writes)',
        deliveryClass: 'orange',
        focus: 'brief focus · restored',
        focusClass: 'amber',
        evidence: [
          '<strong>No readability</strong> — manual AX unlock returns -25205 / -25208; app-level trees have 132 nodes (BaiduNetdisk) and 320 capped nodes (Quark), readable=false.',
          '<strong>Background writes fail</strong> — scroll/click and SkyLight focus-without-raise changed 0% in both apps.',
          '<strong>Micro-slice works</strong> — BaiduNetdisk scroll 1.214% diff (~772 ms), nav click 35.605%; Quark scroll 50.623%, dialog close 80.652%, nav clicks 18.501% / 0.079%, ~0.9–1.1 s per action; prior frontmost restored.'
        ],
        note: 'Screenshots remain background; only input borrows the foreground briefly (~0.8–1.1 s).',
        probe: 'paradesk probe-app --app BaiduNetdisk_mac --json',
        cli:
          "paradesk probe-app \\\n" +
          "  --app BaiduNetdisk_mac --json\n" +
          "paradesk native screenshot \\\n" +
          "  --window-id <wid> \\\n" +
          "  --out /tmp/netdisk.png --format png\n" +
          "paradesk native scroll --pid <pid> \\\n" +
          "  --window-id <wid> --x 200 --y 300 \\\n" +
          "  --dy 120 --delivery micro-slice\n" +
          "paradesk native click --pid <pid> \\\n" +
          "  --window-id <wid> --x 120 --y 80 \\\n" +
          "  --delivery micro-slice"
      },
      zh: {
        name: '百度网盘 & 夸克',
        summary:
          '没有 AXWindow 的封闭自定义 UI 外壳。截图仍是纯后台；写入必须走受保护的 micro-slice 路径——如实上报，绝不伪装成后台操作。',
        engine: '引擎 B · native_coords',
        engineClass: 'amber',
        delivery: '微时间片（写入）',
        deliveryClass: 'orange',
        focus: '短暂前台 · 自动还原',
        focusClass: 'amber',
        evidence: [
          '<strong>不可读</strong> — 手动 AX 解锁返回 -25205 / -25208；应用级节点数：BaiduNetdisk 132 个，Quark 320 个（已截断），readable=false。',
          '<strong>后台写入无效</strong> — 两个应用的后台滚动/点击以及 SkyLight focus-without-raise 均为 0% 差异。',
          '<strong>Micro-slice 有效</strong> — BaiduNetdisk 滚动 1.214% 差异（~772 ms）、导航点击 35.605%；Quark 滚动 50.623%、关闭对话框 80.652%、导航点击 18.501% / 0.079%，每个动作约 0.9–1.1 s；原前台应用已还原。'
        ],
        note: '截图仍然完全后台；只有输入会短暂借用前台（约 0.8–1.1 s）。',
        probe: 'paradesk probe-app --app BaiduNetdisk_mac --json',
        cli:
          "paradesk probe-app \\\n" +
          "  --app BaiduNetdisk_mac --json\n" +
          "paradesk native screenshot \\\n" +
          "  --window-id <wid> \\\n" +
          "  --out /tmp/netdisk.png --format png\n" +
          "paradesk native scroll --pid <pid> \\\n" +
          "  --window-id <wid> --x 200 --y 300 \\\n" +
          "  --dy 120 --delivery micro-slice\n" +
          "paradesk native click --pid <pid> \\\n" +
          "  --window-id <wid> --x 120 --y 80 \\\n" +
          "  --delivery micro-slice"
      }
    },

    paste: {
      en: {
        name: 'Real Paste',
        summary:
          'Clipboard-faithful paste via atomic-paste. Snapshots the full NSPasteboardItem set, waits for AXValue consumption, then restores clipboard and focus.',
        engine: 'Engine B · atomic-paste',
        engineClass: 'blue',
        delivery: 'micro-slice',
        deliveryClass: 'orange',
        focus: 'brief focus · restored',
        focusClass: 'amber',
        evidence: [
          '<strong>115–147 ms</strong> — paste consumption confirmed via AXFocusedUIElement AXValue; micro-slice duration ~771 ms; clipboard restored.',
          '<strong>Rich clipboard preserved</strong> — full NSPasteboardItem snapshot/restore keeps images and rich content, not just plain text.',
          '<strong>1.82 ms RPC</strong> — persistent Swift 6 serve vs 69.36 ms per oneshot spawn (38.11× faster, ~67.5 ms saved per call).',
          '<strong>Verified result fields</strong> — pasteConsumedConfirmed, pasteConsumeWaitMs, clipboardRestored, clipboardContentMatchesOriginal, focusRestored.'
        ],
        note: 'Defaults: settleMs=1000, sliceMs=1500; dry-run keeps a 50 ms budget; waits for human idle up to --human-idle-ms 1500.',
        probe: 'paradesk probe-app --app Gemini --json',
        cli:
          "paradesk native atomic-paste \\\n" +
          "  --pid <pid> --window-id <wid> \\\n" +
          "  --text 'hello' --human-idle-ms 1500\n" +
          "paradesk native atomic-paste \\\n" +
          "  --pid <pid> --window-id <wid> \\\n" +
          "  --text 'hello' --dry-run \\\n" +
          "  --human-idle-ms 0"
      },
      zh: {
        name: '真实粘贴',
        summary:
          '通过 atomic-paste 完成保真的剪贴板粘贴。快照完整的 NSPasteboardItem 集合，等待 AXValue 确认消费后，再还原剪贴板与焦点。',
        engine: '引擎 B · atomic-paste',
        engineClass: 'blue',
        delivery: '微时间片',
        deliveryClass: 'orange',
        focus: '短暂前台 · 自动还原',
        focusClass: 'amber',
        evidence: [
          '<strong>115–147 ms</strong> — 通过 AXFocusedUIElement 的 AXValue 确认粘贴已消费；micro-slice 时长 ~771 ms；剪贴板已还原。',
          '<strong>保留富剪贴板</strong> — 完整快照/还原 NSPasteboardItem 集合，图片与富文本都不会丢，不只是纯文本。',
          '<strong>1.82 ms RPC</strong> — 常驻 Swift 6 serve 对比每次 oneshot 启动 69.36 ms（快 38.11×，每次调用约省 67.5 ms）。',
          '<strong>可校验的结果字段</strong> — pasteConsumedConfirmed、pasteConsumeWaitMs、clipboardRestored、clipboardContentMatchesOriginal、focusRestored。'
        ],
        note: '默认值：settleMs=1000，sliceMs=1500；dry-run 保留 50 ms 预算；最多等待人类空闲 --human-idle-ms 1500。',
        probe: 'paradesk probe-app --app Gemini --json',
        cli:
          "paradesk native atomic-paste \\\n" +
          "  --pid <pid> --window-id <wid> \\\n" +
          "  --text 'hello' --human-idle-ms 1500\n" +
          "paradesk native atomic-paste \\\n" +
          "  --pid <pid> --window-id <wid> \\\n" +
          "  --text 'hello' --dry-run \\\n" +
          "  --human-idle-ms 0"
      }
    }
  };

  var currentLang = 'en';
  var currentChannel = 'chrome';
  var copyTimers = new WeakMap();
  var copyButtons = [];

  function storageGet() {
    try {
      return window.localStorage.getItem(STORAGE_KEY);
    } catch (err) {
      return null;
    }
  }

  function storageSet(value) {
    try {
      window.localStorage.setItem(STORAGE_KEY, value);
    } catch (err) {
      /* storage may be unavailable (private mode); language still switches */
    }
  }

  function getInitialLang() {
    var stored = storageGet();
    if (stored === 'en' || stored === 'zh') {
      return stored;
    }
    var navLang = (navigator.languages && navigator.languages[0]) || navigator.language || 'en';
    return /^zh/i.test(navLang) ? 'zh' : 'en';
  }

  function setMetaContent(id, value) {
    var el = document.getElementById(id);
    if (el) {
      el.setAttribute('content', value);
    }
  }

  function renderChannel() {
    var channel = CHANNELS[currentChannel] || CHANNELS.chrome;
    var data = channel[currentLang] || channel.en;
    if (!data) {
      return;
    }

    var nameEl = document.getElementById('channel-name');
    var summaryEl = document.getElementById('channel-summary');
    var engineEl = document.getElementById('channel-engine');
    var deliveryEl = document.getElementById('channel-delivery');
    var focusEl = document.getElementById('channel-focus');
    var evidenceEl = document.getElementById('channel-evidence');
    var noteEl = document.getElementById('channel-note');
    var probeEl = document.getElementById('channel-probe');
    var codeEl = document.getElementById('channel-code');
    var panelEl = document.getElementById('channel-panel');

    if (nameEl) nameEl.textContent = data.name;
    if (summaryEl) summaryEl.textContent = data.summary;

    if (engineEl) {
      engineEl.textContent = data.engine;
      engineEl.className = 'badge badge-' + data.engineClass;
    }
    if (deliveryEl) {
      deliveryEl.textContent = data.delivery;
      deliveryEl.className = 'badge badge-' + data.deliveryClass;
    }
    if (focusEl) {
      focusEl.textContent = data.focus;
      focusEl.className = 'badge badge-' + data.focusClass;
    }

    if (evidenceEl) {
      evidenceEl.innerHTML = '';
      data.evidence.forEach(function (item) {
        var li = document.createElement('li');
        li.innerHTML = item;
        evidenceEl.appendChild(li);
      });
    }
    if (noteEl) noteEl.textContent = data.note;
    if (probeEl) probeEl.textContent = data.probe;
    if (codeEl) codeEl.textContent = data.cli;
    if (panelEl) panelEl.setAttribute('aria-labelledby', 'tab-' + currentChannel);
  }

  function resetCopyLabels() {
    var dict = I18N[currentLang] || I18N.en;
    copyButtons.forEach(function (btn) {
      var timer = copyTimers.get(btn);
      if (timer) {
        clearTimeout(timer);
        copyTimers.delete(btn);
      }
      btn.classList.remove('copied');
      var label = btn.querySelector('[data-copy-label]');
      if (label) label.textContent = dict['copy.copy'];
      btn.setAttribute('aria-label', dict['copy.aria']);
    });
  }

  function applyLanguage(lang, persist) {
    if (lang !== 'en' && lang !== 'zh') {
      lang = 'en';
    }
    currentLang = lang;
    var dict = I18N[lang];

    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    document.documentElement.setAttribute('data-lang', lang);

    var textNodes = document.querySelectorAll('[data-i18n]');
    for (var i = 0; i < textNodes.length; i++) {
      var key = textNodes[i].getAttribute('data-i18n');
      if (key && Object.prototype.hasOwnProperty.call(dict, key)) {
        textNodes[i].textContent = dict[key];
      }
    }

    var htmlNodes = document.querySelectorAll('[data-i18n-html]');
    for (var j = 0; j < htmlNodes.length; j++) {
      var htmlKey = htmlNodes[j].getAttribute('data-i18n-html');
      if (htmlKey && Object.prototype.hasOwnProperty.call(dict, htmlKey)) {
        htmlNodes[j].innerHTML = dict[htmlKey];
      }
    }

    var ariaNodes = document.querySelectorAll('[data-i18n-aria]');
    for (var k = 0; k < ariaNodes.length; k++) {
      var ariaKey = ariaNodes[k].getAttribute('data-i18n-aria');
      if (ariaKey && Object.prototype.hasOwnProperty.call(dict, ariaKey)) {
        ariaNodes[k].setAttribute('aria-label', dict[ariaKey]);
      }
    }

    var altNodes = document.querySelectorAll('[data-i18n-alt]');
    for (var m = 0; m < altNodes.length; m++) {
      var altKey = altNodes[m].getAttribute('data-i18n-alt');
      if (altKey && Object.prototype.hasOwnProperty.call(dict, altKey)) {
        altNodes[m].setAttribute('alt', dict[altKey]);
      }
    }

    var codeNodes = document.querySelectorAll('[data-code-key]');
    for (var n = 0; n < codeNodes.length; n++) {
      var codeKey = codeNodes[n].getAttribute('data-code-key');
      var codeVal = dict[codeKey] || I18N.en[codeKey];
      if (codeVal) {
        codeNodes[n].textContent = codeVal;
      }
    }

    document.title = dict['meta.title'];
    setMetaContent('meta-description', dict['meta.description']);
    setMetaContent('og-title', dict['meta.title']);
    setMetaContent('og-description', dict['meta.description']);
    setMetaContent('twitter-title', dict['meta.title']);
    setMetaContent('twitter-description', dict['meta.description']);
    setMetaContent('og-locale', dict['meta.ogLocale']);

    var langButtons = document.querySelectorAll('.lang-btn');
    for (var p = 0; p < langButtons.length; p++) {
      var isActive = langButtons[p].getAttribute('data-lang') === lang;
      langButtons[p].setAttribute('aria-pressed', isActive ? 'true' : 'false');
    }

    resetCopyLabels();
    renderChannel();

    if (persist) {
      storageSet(lang);
    }
  }

  function fallbackCopy(text) {
    var textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-1000px';
    textarea.style.left = '-1000px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    var ok = false;
    try {
      ok = document.execCommand('copy');
    } catch (err) {
      ok = false;
    }
    document.body.removeChild(textarea);
    return ok;
  }

  function showCopied(btn) {
    var dict = I18N[currentLang] || I18N.en;
    var label = btn.querySelector('[data-copy-label]');
    if (label) label.textContent = dict['copy.copied'];
    btn.classList.add('copied');
    var prev = copyTimers.get(btn);
    if (prev) clearTimeout(prev);
    var timer = setTimeout(function () {
      btn.classList.remove('copied');
      if (label) label.textContent = (I18N[currentLang] || I18N.en)['copy.copy'];
      copyTimers.delete(btn);
    }, 1600);
    copyTimers.set(btn, timer);
  }

  function handleCopyClick(btn) {
    var selector = btn.getAttribute('data-copy');
    if (!selector) return;
    var target = document.querySelector(selector);
    if (!target) return;
    var text = target.textContent || '';

    function finish(ok) {
      if (ok) {
        showCopied(btn);
      }
    }

    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(text).then(
        function () {
          finish(true);
        },
        function () {
          finish(fallbackCopy(text));
        }
      );
    } else {
      finish(fallbackCopy(text));
    }
  }

  function setupTablist(tablist, tabSelector, onActivate) {
    if (!tablist) return;
    var tabs = Array.prototype.slice.call(tablist.querySelectorAll(tabSelector));
    if (!tabs.length) return;

    function activate(tab, focus) {
      tabs.forEach(function (t) {
        var active = t === tab;
        t.classList.toggle('active', active);
        t.setAttribute('aria-selected', active ? 'true' : 'false');
        t.tabIndex = active ? 0 : -1;
      });
      if (focus) tab.focus();
      onActivate(tab);
    }

    tabs.forEach(function (tab) {
      tab.addEventListener('click', function () {
        activate(tab, false);
      });
      tab.addEventListener('keydown', function (event) {
        var idx = tabs.indexOf(tab);
        var next = null;
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
          next = tabs[(idx + 1) % tabs.length];
        } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
          next = tabs[(idx - 1 + tabs.length) % tabs.length];
        } else if (event.key === 'Home') {
          next = tabs[0];
        } else if (event.key === 'End') {
          next = tabs[tabs.length - 1];
        }
        if (next) {
          event.preventDefault();
          activate(next, true);
        }
      });
    });
  }

  function init() {
    currentLang = getInitialLang();

    copyButtons = Array.prototype.slice.call(document.querySelectorAll('.copy-btn'));
    copyButtons.forEach(function (btn) {
      btn.addEventListener('click', function () {
        handleCopyClick(btn);
      });
    });

    var langButtons = document.querySelectorAll('.lang-btn');
    for (var i = 0; i < langButtons.length; i++) {
      langButtons[i].addEventListener('click', function () {
        var lang = this.getAttribute('data-lang');
        applyLanguage(lang, true);
      });
    }

    // Channel Router tabs
    var routerTabs = document.querySelector('.router-tabs');
    setupTablist(routerTabs, '[data-channel]', function (tab) {
      currentChannel = tab.getAttribute('data-channel') || 'chrome';
      renderChannel();
    });

    // Quick Start tabs
    var qsTabs = document.querySelector('.qs-tabs');
    setupTablist(qsTabs, '[data-qs]', function (tab) {
      var panelId = tab.getAttribute('aria-controls');
      var panels = document.querySelectorAll('.qs-panel');
      for (var p = 0; p < panels.length; p++) {
        panels[p].classList.toggle('active', panels[p].id === panelId);
      }
    });

    // Mobile navigation
    var header = document.getElementById('site-header');
    var navLinks = document.getElementById('nav-links');
    var navToggle = document.getElementById('nav-toggle');

    function setMenu(open) {
      if (!header || !navLinks || !navToggle) return;
      navLinks.classList.toggle('open', open);
      header.classList.toggle('menu-open', open);
      navToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    }

    if (navToggle) {
      navToggle.addEventListener('click', function () {
        var isOpen = navLinks && navLinks.classList.contains('open');
        setMenu(!isOpen);
      });
    }

    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') {
        setMenu(false);
      }
    });

    document.addEventListener('click', function (event) {
      if (!header || !navLinks) return;
      if (!navLinks.classList.contains('open')) return;
      var target = event.target;
      if (navLinks.contains(target) || (navToggle && navToggle.contains(target))) return;
      setMenu(false);
    });

    window.addEventListener('resize', function () {
      if (window.innerWidth > 900) {
        setMenu(false);
      }
    });

    // Smooth anchor scrolling + close mobile menu
    document.addEventListener('click', function (event) {
      var link = event.target.closest ? event.target.closest('a[href^="#"]') : null;
      if (!link) return;
      var href = link.getAttribute('href');
      if (!href || href === '#') return;
      var targetEl = null;
      try {
        targetEl = document.querySelector(href);
      } catch (err) {
        targetEl = null;
      }
      if (!targetEl) return;
      event.preventDefault();
      setMenu(false);
      var reduceMotion =
        window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      targetEl.scrollIntoView({
        behavior: reduceMotion ? 'auto' : 'smooth',
        block: 'start'
      });
      try {
        window.history.pushState(null, '', href);
      } catch (err) {
        /* history API can be unavailable on file:// */
      }
    });

    applyLanguage(currentLang, false);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
