/**
 * Strengthens approved menu-input-paste laws 3 and 4 (canonical C1–C5).
 * For every active surface and optional callback configuration, input reaches
 * exactly its eligible recipient, in precedence order, with unchanged identity
 * and action metadata. Paste bypasses action hooks. Setup, input and stop expose
 * ordered raw dependency calls and errors; real-app histories cover continuity.
 * Limits: immediate fake dependencies; real terminal frames and timers stay in
 * the integration property. No new behavioral promises or timing authority.
 */
import { oracleProperty, useOracleClock } from '@tanstack/oracles';
import fc from 'fast-check';
import { vi } from 'vitest';
import { AppInputLifecycleController, type AppInputLifecycleDeps } from '../src/app-input-lifecycle.js';
import type { HarsiKeyAction, KeyScope } from '../src/keymap/defaults.js';
import type { Component } from '../src/tui-adapter.js';

type Surface = 'editor' | 'replCard' | 'external-overlay' | 'overlay' | 'root' | 'dashboard' | 'default';
type Hook = 'absent' | 'pass' | 'consume';
type Scenario = {
  surface: Surface; key: string; action: HarsiKeyAction | null;
  actionHook: Hook; preHook: Hook; scopeHook: Hook; exitHook: boolean;
  escapeHook: Hook; inputHook: boolean; emptyEditor: boolean;
};
type Call = { name: string; args: unknown[] };
const keys = ['x', '?', '\r', '\n', '\x1b', '\x1b[109;5u', '\x12', '\x17', '\x01', '\x03', '\x1b[200~x\r\x03\x1b[201~'] as const;
const actions: readonly (HarsiKeyAction | null)[] = [null, 'palette.open', 'checkpoint.open', 'toggleTelemetryRail', 'overlay.dismiss', 'agent.retry'];
const surfaces: readonly Surface[] = ['editor', 'replCard', 'external-overlay', 'overlay', 'root', 'dashboard', 'default'];
const hookArb = fc.constantFrom<Hook>('absent', 'pass', 'consume');
const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  surface: fc.constantFrom(...surfaces), key: fc.constantFrom(...keys), action: fc.constantFrom(...actions),
  actionHook: hookArb, preHook: hookArb, scopeHook: hookArb, exitHook: fc.boolean(),
  escapeHook: hookArb, inputHook: fc.boolean(), emptyEditor: fc.boolean(),
});
const historyArb = fc.array(scenarioArb, { minLength: 1, maxLength: 4096 });
const witness: Scenario = { surface: 'editor', key: 'x', action: null, actionHook: 'pass', preHook: 'pass', scopeHook: 'pass', exitHook: true, escapeHook: 'pass', inputHook: true, emptyEditor: true };

// Obligations describe externally visible recipients, rather than a parser or
// controller state implementation. Each scenario starts with a fresh surface.
function expectedCalls(s: Scenario): Call[] {
  const calls: Call[] = [];
  const add = (name: string, ...args: unknown[]) => calls.push({ name, args });
  const alt = ['root', 'dashboard', 'default'].includes(s.surface);
  const scope: KeyScope = alt ? 'dashboard' : ['overlay', 'external-overlay'].includes(s.surface) ? 'overlay' : s.surface as 'editor' | 'replCard';
  const paste = s.key.startsWith('\x1b[200~');
  const targetInput = () => {
    if (alt) { if (s.surface !== 'default' && s.inputHook) add('target.input', s.key); add('render'); }
    else if (scope === 'overlay') { if (s.surface !== 'external-overlay' && s.inputHook) add('target.input', s.key); add('render'); }
    else if (scope === 'editor') { add('editor.input', s.key); add('editor.flush'); add('render'); }
  };
  if (paste) { targetInput(); return calls; }
  if (s.key === '\x03' && s.exitHook) { add('exit'); return calls; }
  add('resolve', s.key, scope);
  if ((alt || scope === 'overlay') && (s.key === '\x1b' || s.action === 'overlay.dismiss')) {
    if (!['default', 'external-overlay'].includes(s.surface) && s.escapeHook !== 'absent') add('target.escape');
    if (!['default', 'external-overlay'].includes(s.surface) && s.escapeHook === 'consume') add('render');
    else if (alt) { if (s.surface !== 'default') add('target.dispose'); add('alt.focus', null); add('alt.stop', { preserveScreen: true }); add('main.restore', 'saved'); add('main.start'); add('main.invalidate'); add('main.render'); }
    else { if (s.surface !== 'external-overlay') add('target.dispose'); add('main.hide'); add('main.render'); }
    return calls;
  }
  const hook = (name: string, behavior: Hook, ...args: unknown[]) => {
    if (behavior !== 'absent') add(name, ...args);
    return behavior === 'consume';
  };
  const onAction = () => !!s.action && hook('action', s.actionHook, { action: s.action, mode: alt ? 'alt' : 'main', scope, rawInput: s.key });
  const shortcut = () => {
    let name: string | undefined;
    if (s.action === 'palette.open') name = 'palette';
    else if (s.action === 'checkpoint.open') name = 'checkpoint';
    else if (scope !== 'overlay' && s.action === 'toggleTelemetryRail') name = 'telemetry';
    else name = ({ '\x1b[109;5u': 'model', '\x12': 'role', '\x17': 'workflow', '\x01': 'agents' } as Record<string, string>)[s.key];
    if (!name) return false;
    if (scope === 'overlay' && ['workflow', 'agents'].includes(name)) { if (s.surface !== 'external-overlay') add('target.dispose'); add('main.hide'); add('main.render'); }
    add(name); return true;
  };
  if (alt) {
    if (s.key === '\x17' || s.key === '\x01') add(s.key === '\x17' ? 'workflow' : 'agents');
    else if (!onAction()) targetInput();
  } else if (scope === 'overlay') {
    if (!onAction() && !shortcut()) targetInput();
  } else if (scope === 'editor' && s.key === '?' && s.emptyEditor) add('help');
  else if (!hook('pre', s.preHook, s.key, s.action)) {
    if (scope === 'replCard') {
      if (!onAction()) {
        if (s.key === '\x1b') add('focus.editor');
        else if (!hook('scope', s.scopeHook, s.key, s.action)) shortcut();
      }
    } else if (!hook('scope', s.scopeHook, s.key, s.action) && !onAction() && !shortcut()) targetInput();
  }
  return calls;
}

function expectedSetup(s: Scenario): Call[] {
  const calls: Call[] = [{ name: 'main.listen', args: ['main-listener'] }, { name: 'alt.listen', args: ['alt-listener'] }];
  if (s.surface === 'overlay') calls.push({ name: 'main.render', args: [] });
  if (['root', 'dashboard', 'default'].includes(s.surface)) {
    if (s.surface === 'default') calls.push({ name: 'default.configure', args: [{}] });
    calls.push(
      { name: 'alt.layout', args: [s.surface === 'default' ? 'default' : 'target'] },
      { name: 'alt.focus', args: [s.surface === 'default' ? null : 'target'] },
      { name: 'main.capture', args: [] },
      { name: 'main.stop', args: [{ preserveScreen: true }] },
      { name: 'alt.start', args: [] }, { name: 'alt.render', args: [true] },
    );
  }
  return calls;
}

function expectedStop(s: Scenario): Call[] {
  const input = expectedCalls(s);
  const hasCall = (name: string) => input.some(call => call.name === name);
  const calls: Call[] = [];
  if (s.surface === 'overlay' && !hasCall('target.dispose')) calls.push({ name: 'target.dispose', args: [] });
  if (['overlay', 'external-overlay'].includes(s.surface) && !hasCall('main.hide')) calls.push({ name: 'main.hide', args: [] });
  calls.push({ name: 'main.unsub', args: [] }, { name: 'alt.unsub', args: [] }, { name: 'editor.dispose', args: [] });
  if (['root', 'dashboard', 'default'].includes(s.surface) && !hasCall('main.restore')) {
    if (s.surface !== 'default') calls.push({ name: 'target.dispose', args: [] });
    calls.push({ name: 'alt.focus', args: [null] }, { name: 'alt.stop', args: [{ preserveScreen: true }] });
  } else calls.push({ name: 'main.stop', args: [{ preserveScreen: true }] });
  return calls;
}

export const appInputBoundaryProperty = oracleProperty({
  id: 'menu-input-paste:controller-boundary-observations',
  law: { statement: 'For every active surface and optional callback configuration, input and action metadata reach the eligible recipient in precedence order; paste bypasses key actions and escaping disposes the active target and restores its screen.', authority: 'Approved menu-input-paste laws 3 and 4; canonical C1–C5.', limits: 'Fresh fake dependency boundary per scenario; real app histories independently cover lifecycle continuity, timers and terminal frames.' },
  owns: ['src/app-input-lifecycle.ts'],
  histories: {
    arbitrary: historyArb, runs: 80, fixedSeeds: [20261209, 20261210], bases: 1,
    states: ['optional-routing', 'paste-recipient', 'escape-recipient'],
    constructed: [
      { name: 'optional-routing-matrix', enters: ['optional-routing', 'paste-recipient', 'escape-recipient'], build: (base) => [
        ...surfaces.flatMap(surface => keys.flatMap(key => actions.map(action => ({ ...witness, surface, key, action })))),
        ...surfaces.flatMap(surface => ['absent', 'consume'].flatMap(h => keys.map(key => ({ ...witness, surface, key, action: 'agent.retry' as const, actionHook: h as Hook, preHook: h as Hook, scopeHook: h as Hook, escapeHook: h as Hook, inputHook: false, exitHook: false, emptyEditor: false })))),
        ...base,
      ] },
    ],
  },
  model: history => history.map(s => ({ setup: expectedSetup(s), input: expectedCalls(s), stop: expectedStop(s) })),
  reached: (history, trace) => {
    const states = new Set<string>();
    for (const [i, scenario] of history.entries()) {
      const raw = trace.find(o => o.checkpoint === `input-${i}`)?.value as { calls: Call[]; errors: string[] } | undefined;
      if (!raw || raw.errors.length) continue;
      if (scenario.key === 'x' && raw.calls.some(c => ['resolve', 'action', 'pre', 'scope', 'target.input', 'editor.input'].includes(c.name))) states.add('optional-routing');
      if (raw.calls.some(c => ['target.input', 'editor.input'].includes(c.name) && typeof c.args[0] === 'string' && c.args[0].startsWith('\x1b[200~'))) states.add('paste-recipient');
      if (scenario.key === '\x1b' && raw.calls.some(c => ['target.escape', 'main.hide', 'main.restore', 'focus.editor'].includes(c.name))) states.add('escape-recipient');
    }
    return [...states];
  },
  driver: async (history, observe) => {
    const clock = useOracleClock();
    try {
      for (let i = 0; i < history.length; i++) {
        const s = history[i]!;
        const calls: Call[] = [];
        const identities = new Map<unknown, string>();
        const add = (name: string, ...args: unknown[]) => calls.push({ name, args: args.map(value => identities.get(value) ?? value) });
        let overlay = false;
        const listeners: Array<(data: string) => unknown> = [];
        const saved = {} as ReturnType<AppInputLifecycleDeps['mainScreen']['captureRenderState']>;
        const target: Component & { dispose: () => void; handleEscape?: () => boolean; capturesViewportInput?: boolean } = {
          render: () => [], invalidate: () => {}, dispose: () => { add('target.dispose'); },
          ...(s.inputHook ? { handleInput: (data: string) => { add('target.input', data); } } : {}),
          ...(s.escapeHook === 'absent' ? {} : { handleEscape: () => { add('target.escape'); return s.escapeHook === 'consume'; } }),
          ...(s.surface === 'dashboard' ? { capturesViewportInput: true } : {}),
        };
        const makeHook = (name: string, h: Hook) => h === 'absent' ? undefined : (...args: unknown[]) => { add(name, ...args); return h === 'consume'; };
        const deps: AppInputLifecycleDeps = {
          isRunning: () => true, getMainScope: () => s.surface === 'replCard' ? 'replCard' : 'editor',
          mainScreen: {
            hasOverlay: () => overlay, showOverlay: () => { overlay = true; return { hide() {} } as ReturnType<AppInputLifecycleDeps['mainScreen']['showOverlay']>; },
            hideOverlay: () => { overlay = false; add('main.hide'); },
            start: () => { add('main.start'); }, stop: options => { add('main.stop', options); },
            renderNow: (...args) => { add('main.render', ...args); }, captureRenderState: () => { add('main.capture'); return saved; },
            restoreRenderState: value => { add('main.restore', value); }, invalidate: () => { add('main.invalidate'); },
            addInputListener: listener => { identities.set(listener, 'main-listener'); add('main.listen', listener); listeners.push(listener); return () => { add('main.unsub'); }; },
          },
          altScreen: {
            setLayoutRoot: value => { add('alt.layout', value); }, setFocus: value => { add('alt.focus', value); },
            start: () => { add('alt.start'); }, stop: options => { add('alt.stop', options); },
            renderNow: (...args) => { add('alt.render', ...args); }, invalidate: () => { add('alt.invalidate'); },
            addInputListener: listener => { identities.set(listener, 'alt-listener'); add('alt.listen', listener); listeners.push(listener); return () => { add('alt.unsub'); }; },
          },
          altDashboard: { render: () => [], invalidate: () => {}, configure: options => { add('default.configure', options); } },
          editor: { handleInput: data => { add('editor.input', data); }, flushPendingInput: () => { add('editor.flush'); }, dispose: () => { add('editor.dispose'); }, getText: () => s.emptyEditor ? '' : 'text', isAutocompleteOpen: () => false },
          renderNow: () => { add('render'); }, resolveAction: (data, scope) => { add('resolve', data, scope); return s.action; },
          onExit: s.exitHook ? () => { add('exit'); } : undefined,
          onAction: makeHook('action', s.actionHook), onPreScopeKey: makeHook('pre', s.preHook),
          onReplCardKey: makeHook('scope', s.scopeHook), onEditorKey: makeHook('scope', s.scopeHook),
          toggleTelemetryRail: () => { add('telemetry'); }, focusEditor: () => { add('focus.editor'); },
          openHelp: () => { add('help'); }, openCommandPalette: () => { add('palette'); }, openCheckpointModal: () => { add('checkpoint'); },
          openModelSwitcher: () => { add('model'); }, openRoleSwitcher: () => { add('role'); }, openWorkflowDashboard: () => { add('workflow'); }, openAgentsDashboard: () => { add('agents'); },
        };
        identities.set(saved, 'saved');
        identities.set(target, 'target');
        identities.set(deps.altDashboard, 'default');
        const controller = new AppInputLifecycleController(deps);
        const setupErrors: string[] = [];
        try {
          controller.attachInputListeners();
          if (s.surface === 'overlay') controller.openManagedOverlay('custom', target);
          if (s.surface === 'external-overlay') deps.mainScreen.showOverlay(target);
          if (['root', 'dashboard', 'default'].includes(s.surface)) controller.enterAltScreen(s.surface === 'default' ? {} : { root: target });
        } catch (error) { setupErrors.push(String(error)); }
        observe(`setup-${i}`, { calls: calls.slice(), errors: setupErrors });
        calls.length = 0;
        const inputErrors: string[] = [];
        try {
          listeners[s.surface === 'root' || s.surface === 'dashboard' || s.surface === 'default' ? 1 : 0]!(s.key);
          await vi.advanceTimersByTimeAsync(20);
          controller.flushPendingInput();
        } catch (error) { inputErrors.push(String(error)); }
        finally {
          observe(`input-${i}`, { calls: calls.slice(), errors: inputErrors });
          calls.length = 0;
          const stopErrors: string[] = [];
          try { controller.stop(); } catch (error) { stopErrors.push(String(error)); }
          observe(`stop-${i}`, { calls: calls.slice(), errors: stopErrors });
        }
      }
    } finally { clock.release(); }
  },
  check: (history, observations, expected) => {
    for (let i = 0; i < history.length; i++) {
      for (const phase of ['setup', 'input', 'stop'] as const) {
        const raw = observations.find(o => o.checkpoint === `${phase}-${i}`)?.value as { calls: Call[]; errors: string[] } | undefined;
        if (!raw) return { kind: 'violation', law: 'menu-input-paste:controller-boundary-observations', checkpoint: `${phase}-${i}`, difference: `missing raw ${phase} boundary calls` };
        if (raw.errors.length) return { kind: 'violation', law: 'menu-input-paste:controller-boundary-observations', checkpoint: `${phase}-${i}`, difference: `unexpected ${phase} error ${JSON.stringify(raw.errors)}` };
        if (JSON.stringify(raw.calls) !== JSON.stringify(expected[i]![phase])) return { kind: 'violation', law: 'menu-input-paste:controller-boundary-observations', checkpoint: `${phase}-${i}`, difference: `${phase} ${JSON.stringify(raw.calls)} expected ${JSON.stringify(expected[i]![phase])}` };
      }
    }
    return { kind: 'pass' };
  },
  calibrations: [{
    name: 'raw-action-metadata-corrupted', law: 'menu-input-paste:controller-boundary-observations', difference: 'rawInput',
    history: { constructed: 'optional-routing-matrix' },
    corrupt: trace => trace.map(o => o.checkpoint === 'input-5' ? { ...o, value: { ...(o.value as object), calls: [{ name: 'action', args: [{ action: 'agent.retry', mode: 'main', scope: 'editor', rawInput: 'wrong' }] }] } } : o),
  }, {
    name: 'raw-default-configuration-missing', law: 'menu-input-paste:controller-boundary-observations', difference: 'default.configure',
    history: { constructed: 'optional-routing-matrix' },
    corrupt: trace => trace.map(o => o.checkpoint.startsWith('setup-') ? { ...o, value: { ...(o.value as { calls: Call[] }), calls: (o.value as { calls: Call[] }).calls.filter(c => c.name !== 'default.configure') } } : o),
  }, {
    name: 'raw-stop-render-added', law: 'menu-input-paste:controller-boundary-observations', difference: 'stop',
    history: { constructed: 'optional-routing-matrix' },
    corrupt: trace => trace.map(o => o.checkpoint === 'stop-0' ? { ...o, value: { ...(o.value as { calls: Call[] }), calls: [...(o.value as { calls: Call[] }).calls, { name: 'main.render', args: [] }] } } : o),
  }, {
    name: 'raw-input-error-recorded', law: 'menu-input-paste:controller-boundary-observations', difference: 'unexpected input error',
    history: { constructed: 'optional-routing-matrix' },
    corrupt: trace => trace.map(o => o.checkpoint === 'input-0' ? { ...o, value: { ...(o.value as object), errors: ['dummy boundary error'] } } : o),
  }],
});
