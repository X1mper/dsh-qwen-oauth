// Hand-authored loader bundle. No build step, runtime dependencies or core patches.
window.__ModuleLoader__.load({
  id: 'dsh-qwen-oauth',
  factory(require) {
    const React = require('react');
    const { Button, StateDot, DisclosureRow, Menu, Input } = require('@deepseek-ai/dsh-client-ui-primitives');
    const { useState, useEffect, useRef, useCallback, useSyncExternalStore, useId } = React;
    const h = React.createElement;
    const ENDPOINT = '/api/qwen-oauth';

    function pageCopy(language) {
      const ru = language.startsWith('ru');
      return ru ? {
        title: 'Qwen · OAuth',
        intro: 'Модели Qwen по подписке Plus/Pro. Вход и обновление токенов выполняет плагин; инструменты и разрешения остаются в Harness.',
        connected: 'Подключён', disconnected: 'Не подключён',
        login: 'Войти по коду устройства', waiting: 'Ожидание авторизации…',
        logout: 'Выйти', refresh: 'Обновить', cancel: 'Отменить вход',
        models: 'Доступные модели', noModels: 'Модели появятся после входа.',
        deviceHint: 'Откройте страницу и введите код:', verify: 'Подтвердить вход',
        copy: 'Копировать код', copied: 'Скопировано',
        timeout: 'Время ожидания истекло. Начните вход заново.',
        account: 'Аккаунт', choose: 'Выбрать', namePlaceholder: 'Личный / Рабочий',
        add: 'Добавить аккаунт', rename: 'Переименовать выбранный',
        pickerHint: 'В выборе модели выберите провайдер', independent: 'Аккаунты работают независимо; автоматического переключения нет.',
        statusUnavailable: 'Не удалось получить статус', connecting: 'Подключение…',
      } : {
        title: 'Qwen · OAuth',
        intro: 'Qwen models with a Plus/Pro subscription. The plugin owns sign-in and token refresh; tools and permissions stay in Harness.',
        connected: 'Connected', disconnected: 'Not connected',
        login: 'Sign in with device code', waiting: 'Waiting for authorization…',
        logout: 'Sign out', refresh: 'Refresh status', cancel: 'Cancel sign-in',
        models: 'Available models', noModels: 'Models available to your account appear after sign-in.',
        deviceHint: 'Open the verification page and enter this code:', verify: 'Verify sign-in',
        copy: 'Copy code', copied: 'Copied',
        timeout: 'Login timed out. Start sign-in again.',
        account: 'Account', choose: 'Choose', namePlaceholder: 'Personal / Work',
        add: 'Add account', rename: 'Rename selected',
        pickerHint: 'In the model picker, choose provider', independent: 'Accounts run independently; there is no automatic switching.',
        statusUnavailable: 'Status unavailable', connecting: 'Connecting…',
      };
    }

    async function request(path = '', method = 'GET', data) {
      const response = await fetch(`${ENDPOINT}${path}`, {
        method,
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: data === undefined ? undefined : JSON.stringify(data),
        credentials: 'same-origin',
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
      return body;
    }

    const accountPath = (id, tail = '') => `/accounts/${encodeURIComponent(id)}${tail}`;

    const styles = {
      section: { maxWidth: 720, padding: '4px 0 32px' },
      title: { fontSize: 20, margin: '0 0 8px' },
      intro: { color: 'var(--dsw-alias-label-secondary, currentColor)', lineHeight: 1.6, margin: '0 0 20px' },
      card: { border: '1px solid var(--dsw-alias-border-l2-darkmode-thin, #888)', borderRadius: 12, padding: 20 },
      row: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 },
      status: { display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600 },
      meta: { color: 'var(--dsw-alias-label-secondary, currentColor)', fontSize: 13, marginTop: 6 },
      actions: { display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 18 },
      error: { color: 'var(--dsw-alias-state-error-primary, #b42318)', marginTop: 12 },
      models: { marginTop: 24 },
      list: { margin: '10px 0 0', paddingLeft: 20, lineHeight: 1.8 },
    };

    function AccountCard({ account, language }) {
      const copy = pageCopy(language);
      const ru = language.startsWith('ru');
      const [status, setStatus] = useState(undefined);
      const [limits, setLimits] = useState(null);
      const [busy, setBusy] = useState(false);
      const [waiting, setWaiting] = useState(false);
      const [device, setDevice] = useState(undefined);
      const [copied, setCopied] = useState(false);
      const [modelsOpen, setModelsOpen] = useState(false);
      const [error, setError] = useState(undefined);
      const alive = useRef(true);
      const sequence = useRef(0);
      const refreshing = useRef(false);
      const loginId = useRef(undefined);

      useEffect(() => {
        alive.current = true;
        return () => {
          alive.current = false;
          sequence.current++;
          const id = loginId.current;
          loginId.current = undefined;
          if (id) void request(accountPath(account.id, '/login/cancel'), 'POST', { loginId: id }).catch(() => {});
        };
      }, [account.id]);

      const refresh = useCallback(async () => {
        if (refreshing.current) return undefined;
        refreshing.current = true;
        const ticket = ++sequence.current;
        try {
          const next = await request(accountPath(account.id));
          if (!alive.current || ticket !== sequence.current) return undefined;
          setStatus(next);
          setError(undefined);
          if (next.authenticated) {
            setWaiting(false);
            setDevice(undefined);
            loginId.current = undefined;
            void request(accountPath(account.id, '/limits')).then(result => {
              if (alive.current) setLimits(result);
            }).catch(() => {});
          }
          return next;
        } catch (reason) {
          if (alive.current && ticket === sequence.current) setError(reason instanceof Error ? reason.message : String(reason));
          return undefined;
        } finally {
          refreshing.current = false;
        }
      }, [account.id]);

      useEffect(() => { void refresh(); }, [refresh]);

      useEffect(() => {
        if (!waiting) return;
        const timer = window.setInterval(() => { void refresh(); }, 1200);
        const deadline = window.setTimeout(() => {
          sequence.current++;
          setWaiting(false);
          setDevice(undefined);
          setError(copy.timeout);
          const id = loginId.current;
          loginId.current = undefined;
          if (id) void request(accountPath(account.id, '/login/cancel'), 'POST', { loginId: id }).catch(() => {});
        }, 15 * 60 * 1000);
        return () => { window.clearInterval(timer); window.clearTimeout(deadline); };
      }, [refresh, waiting, account.id, copy.timeout]);

      const deviceLogin = async () => {
        setBusy(true); setError(undefined); setCopied(false);
        try {
          const result = await request(accountPath(account.id, '/login/device'), 'POST');
          if (!alive.current) {
            void request(accountPath(account.id, '/login/cancel'), 'POST', { loginId: result.loginId }).catch(() => {});
            return;
          }
          loginId.current = result.loginId;
          setDevice(result);
          setWaiting(true);
        } catch (reason) {
          if (alive.current) setError(reason instanceof Error ? reason.message : String(reason));
        } finally {
          if (alive.current) setBusy(false);
        }
      };

      const cancel = async () => {
        const id = loginId.current;
        sequence.current++;
        setBusy(true); setError(undefined);
        try {
          if (id) await request(accountPath(account.id, '/login/cancel'), 'POST', { loginId: id });
          if (alive.current) {
            setWaiting(false); setDevice(undefined); loginId.current = undefined;
          }
        } catch {
          if (alive.current) setError(ru ? 'Не удалось отменить вход.' : 'Could not cancel sign-in.');
        } finally {
          if (alive.current) setBusy(false);
        }
      };

      const logout = async () => {
        setBusy(true); setError(undefined);
        try {
          sequence.current++;
          setWaiting(false); setDevice(undefined);
          await request(accountPath(account.id, '/logout'), 'POST');
          await refresh();
        } catch (reason) {
          if (alive.current) setError(reason instanceof Error ? reason.message : String(reason));
        } finally {
          if (alive.current) setBusy(false);
        }
      };

      const connected = status?.authenticated === true;
      return h('section', { style: styles.section },
        h('h2', { style: styles.title }, copy.title),
        h('p', { style: styles.intro }, copy.intro),
        h('p', { style: styles.meta },
          copy.pickerHint + ': ', h('strong', null, account.name), ' · ', h('code', null, account.provider), '. ', copy.independent),
        h('div', { style: styles.card },
          h('div', { style: styles.row },
            h('div', null,
              h('div', { style: styles.status, role: 'status', 'aria-live': 'polite' },
                h(StateDot, { state: status === undefined ? 'ongoing' : connected ? 'done' : 'idle' }),
                status === undefined ? (error ? copy.statusUnavailable : copy.connecting) : connected ? copy.connected : copy.disconnected),
              connected && (status.email || status.plan)
                ? h('div', { style: styles.meta }, [status.email, status.plan].filter(Boolean).join(' · '))
                : null,
              connected && limits?.quota
                ? h('div', { style: styles.meta }, (ru ? 'Сброс кредитов: ' : 'Credits reset: ') + new Date(limits.quota.resetAt).toLocaleDateString())
                : null)),
          h('div', { style: styles.actions },
            connected
              ? h(Button, { variant: 'outline', type: 'button', disabled: busy, onClick: () => { void logout(); } }, copy.logout)
              : h(Button, { variant: 'primary', type: 'button', disabled: busy || waiting, onClick: () => { void deviceLogin(); } }, waiting ? copy.waiting : copy.login),
            waiting ? h(Button, { variant: 'outline', type: 'button', disabled: busy, onClick: () => { void cancel(); } }, copy.cancel) : null,
            h(Button, { variant: 'outline', type: 'button', disabled: busy, onClick: () => { void refresh(); } }, copy.refresh)),
          device ? h('div', null,
            h('p', null, copy.deviceHint + ' ', h('strong', null, h('code', null, device.userCode))),
            h('a', { href: device.verificationUrl, target: '_blank', rel: 'noopener noreferrer' }, copy.verify),
            typeof navigator.clipboard?.writeText === 'function'
              ? h(Button, { disabled: busy, onClick: () => {
                  void navigator.clipboard.writeText(device.userCode)
                    .then(() => { if (alive.current) setCopied(true); })
                    .catch(() => { if (alive.current) setError(ru ? 'Не удалось скопировать код.' : 'Could not copy code.'); });
                } }, copied ? copy.copied : copy.copy)
              : null) : null,
          error === undefined ? null : h('p', { style: styles.error, role: 'alert' }, error),
          h('div', { style: styles.models },
            h(DisclosureRow, {
              icon: null,
              title: `${copy.models}${status?.models?.length ? ` (${status.models.length})` : ''}`,
              open: modelsOpen, expandable: true, expandOnRowClick: true,
              onToggle: () => setModelsOpen(open => !open),
            }, status?.models?.length
              ? h('ul', { style: styles.list }, status.models.map(model =>
                  h('li', { key: model.id }, model.name + ' ', h('code', null, model.id))))
              : h('p', { style: styles.meta }, copy.noModels)))));
    }

    function QwenSection({ language }) {
      const copy = pageCopy(language);
      const [accounts, setAccounts] = useState([{ id: 'default', name: 'Default', provider: 'qwen-oauth', aliases: [] }]);
      const [selected, setSelected] = useState('default');
      const [menuOpen, setMenuOpen] = useState(false);
      const [name, setName] = useState('');
      const [error, setError] = useState('');
      const [busy, setBusy] = useState(false);

      useEffect(() => {
        let active = true;
        void request('/accounts').then(result => {
          if (active) setAccounts(result.accounts);
        }).catch(reason => { if (active) setError(String(reason)); });
        return () => { active = false; };
      }, []);

      const account = accounts.find(item => item.id === selected) ?? accounts[0];
      const save = async rename => {
        if (!name.trim() || !account) return;
        setBusy(true); setError('');
        try {
          const result = await request(
            rename ? accountPath(account.id) : '/accounts',
            rename ? 'PATCH' : 'POST',
            { name: name.trim() });
          const list = await request('/accounts');
          setAccounts(list.accounts);
          if (!rename) setSelected(result.account.id);
          setName('');
        } catch (reason) {
          setError(String(reason));
        } finally {
          setBusy(false);
        }
      };

      return h(React.Fragment, null,
        h('div', { style: { ...styles.card, maxWidth: 680, marginBottom: 16 } },
          h('div', { style: styles.row },
            h('span', null, copy.account),
            h(Menu, {
              open: menuOpen && !busy,
              selectedId: account?.id,
              items: accounts.map(item => ({ id: item.id, label: item.name })),
              onSelect: id => { setSelected(id); setName(''); setError(''); setMenuOpen(false); },
              onClose: () => setMenuOpen(false),
              anchor: h(Button, {
                disabled: busy,
                'aria-label': copy.account,
                'aria-haspopup': 'menu',
                'aria-expanded': menuOpen && !busy,
                onClick: () => setMenuOpen(value => !value),
              }, account?.name ?? copy.choose),
            })),
          h('div', { style: styles.actions },
            h(Input, {
              'aria-label': copy.account,
              placeholder: copy.namePlaceholder,
              value: name, maxLength: 80, disabled: busy,
              onChange: event => setName(event.target.value),
            }),
            h(Button, { disabled: busy || !name.trim(), onClick: () => { void save(false); } }, copy.add),
            h(Button, { disabled: busy || !name.trim(), onClick: () => { void save(true); } }, copy.rename)),
          error ? h('p', { role: 'alert', style: styles.error }, error) : null),
        account ? h(AccountCard, { key: account.id, account, language }) : null);
    }

    const NS = 'qwenContext';
    const dictionaries = {
      en: {
        label: 'Qwen context', estimate: 'estimate', sample: 'last request + estimated growth',
        unknown: 'not available', plan: 'Plan', creditsReset: 'Credits reset',
        details: 'Approximate occupied context, not billing or subscription quota. Hidden provider/image overhead and in-flight output may be missing.',
        loading: 'Qwen limits: loading…', unavailable: 'Qwen limits unavailable',
        empty: 'Qwen reports quota only when exhausted', refresh: 'Refresh',
        updated: 'Last fetched: {time}', reset: 'Resets: {time}', untilReset: 'Time until reset: {time}',
        days: '{count}d', hours: '{count}h', minutes: '{count}m', seconds: '{count}s',
        credits: 'Weekly credits',
        explanation: 'Qwen subscription quota, not a token counter. The reset appears after the first exhausted-quota response.',
      },
      ru: {
        label: 'Контекст Qwen', estimate: 'оценка', sample: 'последний запрос + оценка прироста',
        unknown: 'нет данных', plan: 'План', creditsReset: 'Сброс кредитов',
        details: 'Приблизительно занятый контекст, не billing и не квота подписки. Скрытые затраты провайдера/изображений и текущий незавершённый ответ могут не учитываться.',
        loading: 'Лимиты Qwen: загрузка…', unavailable: 'Лимиты Qwen недоступны',
        empty: 'Qwen сообщает квоту только при исчерпании', refresh: 'Обновить',
        updated: 'Последнее получение: {time}', reset: 'Сброс: {time}', untilReset: 'До сброса: {time}',
        days: '{count} д', hours: '{count} ч', minutes: '{count} мин', seconds: '{count} с',
        credits: 'Недельные кредиты',
        explanation: 'Квота подписки Qwen, а не счётчик токенов. Дата сброса появляется после первого ответа об исчерпании квоты.',
      },
    };
    const isQwenRoute = route => !!route && (route.provider === 'qwen-oauth' || route.provider.startsWith('qwen-oauth-'));

    function QwenContextIndicator({ t, useProjection }) {
      const selection = useProjection('modelSelection');
      const raw = useProjection('qwenContext');
      const route = selection?.next ?? selection?.lastUsed;
      if (!isQwenRoute(route)) return null;
      const view = raw && raw.provider === route.provider && raw.model === route.model ? raw : null;
      const total = view?.totalTokens;
      const capacity = view?.capacity;
      const percent = total != null && capacity != null ? Math.round(total / capacity * 100) : null;
      const amount = total == null ? t('unknown') : total.toLocaleString() + (capacity != null ? ' / ' + capacity.toLocaleString() : '');
      const source = view?.source === 'sample' ? t('sample') : t('estimate');
      return h('span', { title: t('details'), style: { display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 } },
        h('span', null, t('label')),
        h('span', null, (total != null ? '≈ ' : '') + amount + (percent === null ? '' : ' · ' + percent + '%')),
        total != null ? h('span', { style: { opacity: 0.75 } }, '(' + source + ')') : null,
        percent !== null ? h('span', {
          role: 'meter', 'aria-label': t('label'), 'aria-valuemin': 0, 'aria-valuemax': 100,
          'aria-valuenow': Math.min(100, Math.max(0, percent)), 'aria-valuetext': amount,
          style: { display: 'inline-block', width: 42, height: 4, background: 'var(--dsw-alias-interactive-bg-hover)', borderRadius: 3 },
        }, h('span', {
          style: { display: 'block', height: '100%', width: Math.min(100, Math.max(0, percent)) + '%', background: percent >= 90 ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-label-secondary)', borderRadius: 3 },
        })) : null);
    }

    // Presentation-only compatibility selectors for Harness 0.2.2-rc.5, copied
    // from the Codex limits widget: replace the native usage stat while mounted.
    // `.JObwrW_root` is the ContextMeter CSS-module root; the hash is unchanged
    // from 0.2.1-rc.5 (verified in dsh-client-ui-conversation/lib/client.js), and
    // `[data-composer-stat="usage"]` is still emitted by the chat usage pill.
    const QWEN_DOCK_CSS = `
      [data-composer-dock]:has([data-qwen-limits]) > .JObwrW_root,
      [data-composer-dock]:has([data-qwen-limits]) [data-composer-stat="usage"]{display:none}
      .qwen-quota-pill{box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;max-width:100%;border:0;border-radius:var(--dsw-radius-sm,6px);padding:1px 8px;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:12px;line-height:20px;font-variant-numeric:tabular-nums;cursor:pointer;white-space:nowrap}
      .qwen-quota-pill:hover,.qwen-quota-pill[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
      .qwen-quota-pill:focus-visible,.qwen-quota-refresh:focus-visible{outline:2px solid var(--dsw-alias-label-secondary);outline-offset:2px}
      .qwen-quota-panel{position:fixed;inset:auto;margin:0;box-sizing:border-box;width:360px;max-width:calc(100vw - 24px);max-height:calc(100dvh - 24px);overflow:auto;border:0;border-radius:var(--dsw-radius-lg,12px);padding:16px;background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}
      .qwen-quota-refresh{border:0;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-interactive-bg-hover);color:inherit;padding:4px 8px;font:inherit;cursor:pointer}
      .qwen-quota-refresh:disabled{opacity:.5;cursor:wait}
    `;
    const gaugeIcon = h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': true },
      h('path', { d: 'M4 16a9 9 0 1 1 16 0M12 12l4-4', strokeLinecap: 'round' }),
      h('circle', { cx: 12, cy: 12, r: 2 }));

    function QwenLimits({ t, useProjection }) {
      const selection = useProjection('modelSelection');
      const provider = (selection?.next ?? selection?.lastUsed)?.provider;
      const [accounts, setAccounts] = useState(undefined);
      useEffect(() => {
        if (!isQwenRoute({ provider })) return;
        const controller = new AbortController();
        const refresh = async () => {
          try {
            const response = await fetch(`${ENDPOINT}/accounts`, { credentials: 'same-origin', signal: controller.signal });
            if (!response.ok) throw new Error('Accounts unavailable');
            const data = await response.json();
            if (!controller.signal.aborted && Array.isArray(data.accounts)) setAccounts(data.accounts);
          } catch { /* Never infer a named account from a slug. */ }
        };
        void refresh();
        const timer = window.setInterval(() => { void refresh(); }, 30000);
        return () => { controller.abort(); window.clearInterval(timer); };
      }, [provider]);
      if (!isQwenRoute({ provider })) return null;
      const account = accounts?.find(item => item.provider === provider || (item.aliases ?? []).includes(provider));
      return account ? h(QwenLimitsPolling, { key: account.id, accountId: account.id, provider, t, useProjection }) : null;
    }

    function QwenLimitsPolling({ t, useProjection, accountId, provider }) {
      const [snapshot, setSnapshot] = useState(undefined);
      const [failed, setFailed] = useState(false);
      const [open, setOpen] = useState(false);
      const panelRef = useRef(null);
      const triggerRef = useRef(null);
      const panelId = useId();
      useEffect(() => {
        if (!open) return;
        const close = () => { panelRef.current?.hidePopover(); setOpen(false); };
        const panel = panelRef.current;
        const sync = () => setOpen(panel?.matches(':popover-open') ?? false);
        panel?.addEventListener('toggle', sync);
        window.addEventListener('resize', close);
        return () => { window.removeEventListener('resize', close); panel?.removeEventListener('toggle', sync); };
      }, [open]);
      const [updatedAt, setUpdatedAt] = useState(undefined);
      const [refreshKey, setRefreshKey] = useState(0);
      const [refreshing, setRefreshing] = useState(false);
      const [now, setNow] = useState(Date.now());
      useEffect(() => {
        const timer = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(timer);
      }, []);
      useEffect(() => {
        const controller = new AbortController();
        let busy = false;
        const refresh = async () => {
          if (busy || document.hidden) return;
          busy = true; setRefreshing(true);
          try {
            const response = await fetch(ENDPOINT + accountPath(accountId, '/limits'), { credentials: 'same-origin', headers: { accept: 'application/json' }, signal: controller.signal });
            if (!response.ok) throw new Error('Limits unavailable');
            const next = await response.json();
            if (!controller.signal.aborted) { setSnapshot(next); setFailed(false); setUpdatedAt(Date.now()); setNow(Date.now()); }
          } catch {
            if (!controller.signal.aborted) { setSnapshot(undefined); setFailed(true); }
          } finally { busy = false; if (!controller.signal.aborted) setRefreshing(false); }
        };
        void refresh();
        const timer = window.setInterval(() => { void refresh(); }, 30000);
        const visible = () => { if (!document.hidden) void refresh(); };
        document.addEventListener('visibilitychange', visible);
        return () => { controller.abort(); window.clearInterval(timer); document.removeEventListener('visibilitychange', visible); };
      }, [refreshKey]);

      const selection = useProjection('modelSelection');
      const route = selection?.next ?? selection?.lastUsed;
      const raw = useProjection('qwenContext');
      const view = raw && route && raw.provider === route.provider && raw.model === route.model ? raw : null;
      const percent = view && view.totalTokens != null && view.capacity != null
        ? Math.round(view.totalTokens / view.capacity * 100) : null;
      const status = t(failed ? 'unavailable' : snapshot === undefined ? 'loading' : 'empty');
      const quota = snapshot?.quota ?? null;
      const remainingTime = resetMs => {
        const seconds = Math.max(0, Math.ceil(resetMs / 1000 - now / 1000));
        return [t('days', { count: Math.floor(seconds / 86400) }), t('hours', { count: Math.floor(seconds / 3600) % 24 }), t('minutes', { count: Math.floor(seconds / 60) % 60 }), t('seconds', { count: seconds % 60 })].join(' ');
      };
      const toggle = () => {
        const panel = panelRef.current;
        const trigger = triggerRef.current;
        if (!panel || !trigger) return;
        if (open) { panel.hidePopover(); setOpen(false); return; }
        panel.showPopover();
        const anchor = trigger.getBoundingClientRect();
        const box = panel.getBoundingClientRect();
        panel.style.left = `${Math.max(12, Math.min(anchor.left, window.innerWidth - box.width - 12))}px`;
        panel.style.top = `${Math.max(12, anchor.top - box.height - 8)}px`;
        setOpen(true);
      };
      return h('span', { 'data-qwen-limits': quota ? 'quota' : 'status', style: { display: 'inline-flex', minWidth: 0 } },
        h('style', null, QWEN_DOCK_CSS),
        h('button', {
          ref: triggerRef, className: 'qwen-quota-pill', type: 'button',
          'aria-haspopup': 'dialog', 'aria-expanded': open, 'aria-controls': panelId,
          onClick: toggle, title: quota ? t('explanation') : status,
        },
          gaugeIcon,
          h('span', { title: provider }, 'Qwen' + (accountId === 'default' ? '' : ' · ' + provider)),
          percent !== null ? h('span', { title: t('label'), style: { color: percent >= 90 ? 'var(--dsw-alias-state-warn-primary)' : 'inherit' } }, percent + '%') : null,
          h('svg', { width: 10, height: 10, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'aria-hidden': true },
            h('path', { d: open ? 'm4 10 4-4 4 4' : 'm4 6 4 4 4-4' }))),
        h('div', { ref: panelRef, id: panelId, ...{ popover: 'auto' }, role: 'dialog', 'aria-label': 'Qwen', className: 'qwen-quota-panel' },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, paddingBottom: 10, borderBottom: '0.5px solid var(--dsw-alias-border-l2)' } },
            h('strong', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--dsw-alias-label-primary)', fontWeight: 500 } }, gaugeIcon, ' Qwen'),
            h('button', { className: 'qwen-quota-refresh', type: 'button', disabled: refreshing, onClick: () => setRefreshKey(value => value + 1) }, t('refresh'))),
          h(QwenContextIndicator, { useProjection, t }),
          snapshot?.plan ? h('div', { style: { padding: '10px 0', borderBottom: '0.5px solid var(--dsw-alias-border-l2)' } },
            h('span', { style: { color: 'var(--dsw-alias-label-primary)', fontWeight: 500 } }, t('plan') + ': ' + snapshot.plan)) : null,
          quota ? h('section', { style: { padding: '12px 0', borderBottom: '0.5px solid var(--dsw-alias-border-l2)' } },
            h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 12, marginBottom: 8 } },
              h('span', { style: { color: 'var(--dsw-alias-label-primary)', fontWeight: 500 } }, t('credits') + (quota.memberType ? ' · ' + quota.memberType : '')),
              h('span', null, t('reset', { time: new Date(quota.resetAt).toLocaleString() }))),
            h('div', { style: { color: 'var(--dsw-alias-label-tertiary)' } }, t('untilReset', { time: remainingTime(quota.resetAt) })))
            : h('p', { role: 'status' }, status),
          h('div', { style: { marginTop: 10, color: 'var(--dsw-alias-label-tertiary)' } }, t('updated', { time: updatedAt === undefined ? t('unknown') : new Date(updatedAt).toLocaleString() })),
          h('div', { style: { marginTop: 6, color: 'var(--dsw-alias-label-tertiary)' } }, t('explanation'))));
    }

    function apply(ctx) {
      const subscribeLocale = listener => ctx.locale.subscribe(listener);
      const getLocale = () => ctx.locale.getLocale().active;
      const Section = () => {
        const language = useSyncExternalStore(subscribeLocale, getLocale);
        return h(QwenSection, { language });
      };
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'qwen-oauth',
        order: 12,
        label: () => 'Qwen · OAuth',
      }, Section));
      for (const [lang, dict] of Object.entries(dictionaries)) {
        ctx.effect(() => ctx.locale.register(NS, lang, dict), 'qwen-context.locale.' + lang);
      }
      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock',
        id: 'qwen-account-limits',
        order: 3,
        locale: NS,
      }, QwenLimits));
    }

    return { name: 'qwen-oauth-client', inject: ['slots', 'locale'], apply };
  },
});