/*
 * Troth — browser half.
 *
 * Registers a sidebar panel icon and the main panel it addresses. The panel shows what the
 * agent is holding: what needs you, how often it interrupted, what it remembers.
 *
 * Why it exists: "visible" is the first of the four conditions for handing work to an agent
 * (docs/PHILOSOPHY.md). A layer that only surfaces when it blocks you is not perceivable,
 * and an invisible layer does not earn consequential work.
 *
 * Data comes from the Host routes in src/panel/index.js over plain fetch — the same carrier
 * the rest of the app uses. Styles use host theme tokens with fallbacks, so the panel
 * follows light and dark.
 *
 * Source: written for Troth. No third-party code adapted.
 */
window.__ModuleLoader__.load({
  id: '@troth/plugin',
  factory: (require) => {
    const react = require('react');
    const { useState, useEffect, useCallback, useRef } = react;
    const h = react.createElement;

    const PANEL_ID = 'troth';
    const BASE = '/api/troth';
    const POLL_MS = 15 * 1000;

    const C = {
      bg: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,.08))',
      border: 'var(--dsw-alias-border-l1, rgba(127,127,127,.35))',
      borderSoft: 'var(--dsw-alias-border-l3, rgba(127,127,127,.2))',
      label: 'var(--dsw-alias-label-primary, #111)',
      sub: 'var(--dsw-alias-label-secondary, rgba(0,0,0,.55))',
      muted: 'var(--dsw-alias-label-tertiary, rgba(0,0,0,.4))',
      err: 'var(--dsw-alias-state-error-primary, rgb(200,40,40))',
      warn: 'var(--dsw-alias-state-warn-primary, rgb(230,120,0))',
      ok: 'var(--dsw-alias-state-success-primary, rgb(34,160,80))',
    };

    const DICT = {
      zh: {
        'panel.label': 'Troth',
        'panel.title': 'Troth',
        'panel.subtitle': '你的 Agent 正在替你拿着什么',
        'queue.title': '需要你',
        'queue.empty': '没有等待你决定的事。',
        'queue.approve': '批准',
        'queue.deny': '拒绝',
        'queue.expired': '已过期',
        'stats.title': '打断',
        'stats.interruptions': '打断次数',
        'stats.queued': '排队',
        'stats.handbacks': '交还',
        'stats.auto': '自动放行',
        'stats.hint': '打断是预算。数字高说明它问得太多。',
        'memory.title': '记忆',
        'memory.records': '条',
        'memory.pending': '待审',
        'memory.empty': '还没有记忆。',
        'memory.delete': '删除',
        'memory.personal': '个人',
        'memory.org': '组织',
        'state.loading': '读取中…',
        'state.error': '读取失败',
        'state.retry': '重试',
        'state.gateMissing': '审批闸门未加载。',
        'state.memoryMissing': '记忆未加载。',
      },
      en: {
        'panel.label': 'Troth',
        'panel.title': 'Troth',
        'panel.subtitle': 'What your agent is holding for you',
        'queue.title': 'Needs you',
        'queue.empty': 'Nothing is waiting on you.',
        'queue.approve': 'Approve',
        'queue.deny': 'Deny',
        'queue.expired': 'Expired',
        'stats.title': 'Interruptions',
        'stats.interruptions': 'Interruptions',
        'stats.queued': 'Queued',
        'stats.handbacks': 'Handed back',
        'stats.auto': 'Automatic',
        'stats.hint': 'Interruptions are a budget. A high number means it asks too much.',
        'memory.title': 'Memory',
        'memory.records': 'entries',
        'memory.pending': 'pending',
        'memory.empty': 'No memory yet.',
        'memory.delete': 'Delete',
        'memory.personal': 'personal',
        'memory.org': 'org',
        'state.loading': 'Loading…',
        'state.error': 'Could not read',
        'state.retry': 'Retry',
        'state.gateMissing': 'The approval gate is not loaded.',
        'state.memoryMissing': 'Memory is not loaded.',
      },
    };

    const NS = 'troth';

    /**
     * The snapshot returned when the locale service is absent.
     *
     * This MUST be one object for the module's lifetime. `useSyncExternalStore` decides
     * whether to re-render by comparing snapshots by reference, so a fallback built inside
     * the hook is a new object on every render: the store sees a change every time, re-renders,
     * and repeats until the stack runs out. That is not a subtle inefficiency — it blanks the
     * panel with a render crash.
     */
    const FALLBACK_LOCALE_SNAPSHOT = Object.freeze({ active: 'zh', locales: [], revision: 0 });

    function useT(ctx) {
      const locale = ctx && ctx.locale;
      const snap = react.useSyncExternalStore(
        (cb) => (locale && typeof locale.subscribe === 'function' ? locale.subscribe(cb) : () => {}),
        () => (locale && typeof locale.getSnapshot === 'function' ? locale.getSnapshot() : FALLBACK_LOCALE_SNAPSHOT),
      );
      const lang = snap && snap.active === 'en' ? 'en' : 'zh';
      const bound = locale && typeof locale.bind === 'function' ? locale.bind(NS) : null;
      return (key) => {
        try {
          if (bound) {
            const v = bound(key);
            if (typeof v === 'string' && v !== key) return v;
          }
        } catch {
          /* dictionary unavailable: fall back to the built-in one */
        }
        return DICT[lang][key] ?? key;
      };
    }

    /** Fetch JSON, treating a non-JSON or !ok body as a failure with a readable reason. */
    async function getJson(path) {
      const res = await fetch(BASE + path, { cache: 'no-store' });
      let body = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      if (!res.ok || body === null) {
        throw new Error((body && body.reason) || `HTTP ${res.status}`);
      }
      return body;
    }

    async function postJson(path, payload) {
      const res = await fetch(BASE + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      let body = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      if (body === null) throw new Error(`HTTP ${res.status}`);
      return body;
    }

    // ── shared pieces ────────────────────────────────────────────────
    const card = {
      boxSizing: 'border-box',
      border: '1px solid ' + C.border,
      borderRadius: 'var(--dsw-radius-md, 8px)',
      background: C.bg,
      padding: 12,
    };
    const h2 = { margin: '0 0 8px', fontSize: 13, fontWeight: 600, color: C.label };
    const hint = { margin: '6px 0 0', fontSize: 12, lineHeight: '17px', color: C.muted };
    const button = {
      boxSizing: 'border-box',
      border: '1px solid ' + C.border,
      borderRadius: 'var(--dsw-radius-sm, 6px)',
      background: 'transparent',
      color: 'inherit',
      font: 'inherit',
      fontSize: 12,
      height: 26,
      padding: '0 10px',
      cursor: 'pointer',
    };
    const tag = {
      borderRadius: 'var(--dsw-radius-xs, 4px)',
      border: '1px solid ' + C.borderSoft,
      color: C.sub,
      padding: '0 6px',
      fontSize: 11,
      lineHeight: '16px',
    };

    function Section({ title, children }) {
      return h('section', { style: card }, h('h3', { style: h2 }, title), children);
    }

    /** A number that is a real reading. Null means "not read", which must not render as 0. */
    function Stat({ label, value, tone }) {
      const shown = value === null || value === undefined ? '—' : String(value);
      return h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 8, padding: '3px 0' } },
        h('span', { style: { fontSize: 12, color: C.sub } }, label),
        h('span', { style: { marginLeft: 'auto', fontSize: 14, fontWeight: 600, fontVariantNumeric: 'tabular-nums', color: tone || C.label } }, shown));
    }

    // ── the panel ────────────────────────────────────────────────────
    function TrothPanel(props) {
      const ctx = props.ctx;
      const t = useT(ctx);
      const [state, setState] = useState(null);
      const [entries, setEntries] = useState(null);
      const [error, setError] = useState('');
      const [busy, setBusy] = useState('');
      const mounted = useRef(true);
      const seq = useRef(0);

      const load = useCallback(async () => {
        const mine = ++seq.current;
        try {
          const [s, m] = await Promise.all([
            getJson('/state'),
            getJson('/memory').catch(() => null),
          ]);
          // A slower earlier response must never overwrite a newer one.
          if (!mounted.current || mine !== seq.current) return;
          setState(s);
          setEntries(m && m.ok ? m.entries : null);
          setError('');
        } catch (e) {
          if (!mounted.current || mine !== seq.current) return;
          setError(e && e.message ? e.message : String(e));
        }
      }, []);

      useEffect(() => {
        mounted.current = true;
        load();
        const timer = setInterval(() => { load(); }, POLL_MS);
        return () => { mounted.current = false; clearInterval(timer); };
      }, [load]);

      const resolve = useCallback(async (op, decision) => {
        setBusy(op.operation_id);
        try {
          await postJson('/queue/resolve', { operation_id: op.operation_id, revision: op.revision, decision });
          await load();
        } catch (e) {
          setError(e && e.message ? e.message : String(e));
        } finally {
          setBusy('');
        }
      }, [load]);

      const remove = useCallback(async (id) => {
        setBusy(id);
        try {
          await postJson('/memory/delete', { id });
          await load();
        } catch (e) {
          setError(e && e.message ? e.message : String(e));
        } finally {
          setBusy('');
        }
      }, [load]);

      const gate = state && state.gate;
      const queue = gate ? gate.queue : [];
      const stats = gate ? gate.stats : null;
      const memStatus = state && state.memory ? state.memory.status : null;

      return h('div', {
        style: {
          boxSizing: 'border-box',
          height: '100%',
          overflow: 'auto',
          padding: 16,
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
          color: C.label,
        },
      },
        h('header', null,
          h('h1', { style: { margin: 0, fontSize: 16, fontWeight: 600 } }, t('panel.title')),
          h('p', { style: { margin: '4px 0 0', fontSize: 12, color: C.sub } }, t('panel.subtitle'))),

        error
          ? h('div', { style: { ...card, borderColor: C.err } },
              h('span', { style: { fontSize: 12, color: C.err } }, t('state.error') + ' — ' + error),
              h('button', { type: 'button', style: { ...button, marginLeft: 8 }, onClick: () => load() }, t('state.retry')))
          : null,

        // 「需要你」— the queue. This is the product's centre of gravity.
        h(Section, { title: t('queue.title') },
          !gate
            ? h('p', { style: hint }, t('state.gateMissing'))
            : queue.length === 0
              ? h('p', { style: { margin: 0, fontSize: 12, color: C.sub } }, t('queue.empty'))
              : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
                  queue.map((op) => h('div', {
                    key: op.operation_id,
                    style: { borderTop: '1px solid ' + C.borderSoft, paddingTop: 10 },
                  },
                    h('p', { style: { margin: '0 0 6px', fontSize: 12, lineHeight: '18px', color: C.label } }, op.summary),
                    h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
                      h('button', {
                        type: 'button',
                        style: button,
                        disabled: busy === op.operation_id,
                        onClick: () => resolve(op, 'approve'),
                      }, t('queue.approve')),
                      h('button', {
                        type: 'button',
                        style: button,
                        disabled: busy === op.operation_id,
                        onClick: () => resolve(op, 'deny'),
                      }, t('queue.deny')),
                      h('span', { style: { ...tag, marginLeft: 'auto' } }, op.route)))))),

        // Interruption budget — the number that tells you whether it asks too much.
        h(Section, { title: t('stats.title') },
          !stats
            ? h('p', { style: hint }, t('state.gateMissing'))
            : h('div', null,
                h(Stat, { label: t('stats.interruptions'), value: stats.interruptions, tone: stats.interruptions > 10 ? C.warn : undefined }),
                h(Stat, { label: t('stats.queued'), value: stats.queued }),
                h(Stat, { label: t('stats.handbacks'), value: stats.handbacks }),
                h(Stat, { label: t('stats.auto'), value: stats.auto }),
                h('p', { style: hint }, t('stats.hint')))),

        // Memory — every entry must be readable and deletable, or it is not yours.
        h(Section, { title: t('memory.title') },
          !memStatus
            ? h('p', { style: hint }, t('state.memoryMissing'))
            : h('div', null,
                h(Stat, { label: t('memory.records'), value: memStatus.records }),
                h(Stat, { label: t('memory.pending'), value: memStatus.pending }),
                entries && entries.length > 0
                  ? h('div', { style: { marginTop: 8, display: 'flex', flexDirection: 'column', gap: 8 } },
                      entries.map((e) => h('div', {
                        key: e.id,
                        style: { borderTop: '1px solid ' + C.borderSoft, paddingTop: 8 },
                      },
                        h('p', { style: { margin: '0 0 4px', fontSize: 12, lineHeight: '17px', color: C.label, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }, },
                          String(e.content ?? '').slice(0, 400)),
                        h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
                          h('span', { style: tag }, e.partition === 'personal' ? t('memory.personal') : t('memory.org')),
                          e.classification ? h('span', { style: tag }, e.classification) : null,
                          h('button', {
                            type: 'button',
                            style: { ...button, marginLeft: 'auto', height: 22, fontSize: 11 },
                            disabled: busy === e.id,
                            onClick: () => remove(e.id),
                          }, t('memory.delete'))))))
                  : h('p', { style: hint }, t('memory.empty')))),

        state === null && !error
          ? h('p', { style: { ...hint, textAlign: 'center' } }, t('state.loading'))
          : null);
    }

    /** Sidebar icon. Receives the edge size and whether this panel is selected. */
    function TrothIcon(props) {
      const size = props.size || 20;
      const active = !!props.active;
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: active ? 2.4 : 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        style: { display: 'block' },
      },
        // A seal: the mark of a commitment someone stands behind.
        h('rect', { x: 4, y: 4, width: 16, height: 16, rx: 3.5 }),
        h('path', { d: 'M8.5 9.5h7M12 9.5v6' }));
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        try {
          if (ctx.effect && ctx.locale && typeof ctx.locale.register === 'function') {
            ctx.effect(() => ctx.locale.register(NS, DICT), 'troth: dictionaries');
          }
        } catch {
          /* the built-in dictionary still works without the locale service */
        }

        // The icon is the entry point; its id addresses the main panel below.
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
          { name: 'sidebar.panellist', id: PANEL_ID, order: 50, label: 'Troth' },
          TrothIcon,
        ));

        ctx.slots.inject('main', () => ctx.slots.register(
          { name: 'main', key: PANEL_ID },
          () => h(TrothPanel, { ctx }),
        ));
      },
    };
  },
});
