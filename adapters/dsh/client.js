window.__ModuleLoader__.load({
  id: '@local/agentmemory',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const KEY = '@local/agentmemory';

    function field(label, control, hint) {
      return h('label', {
        style: {
          display: 'grid',
          gap: '6px',
          marginBottom: '14px',
          color: 'var(--dsw-alias-text-primary, #e6e6e6)',
          fontSize: '13px',
        },
      },
        h('span', { style: { fontWeight: 600 } }, label),
        control,
        hint === undefined ? null : h('span', {
          style: { color: 'var(--dsw-alias-text-secondary, #999)', fontSize: '12px' },
        }, hint),
      );
    }

    function AgentMemoryConfig(props) {
      const form = props.form;
      const pickDirectory = props.pickDirectory;
      const listDirectory = props.listDirectory;
      const value = (form && form.state && form.state.value) || {};
      const backup = value.backup || {};
      const [enabled, setEnabled] = React.useState(backup.enabled === true);
      const [outDir, setOutDir] = React.useState(backup.outDir || '');
      const [keep, setKeep] = React.useState(String(backup.keep ?? 0));
      const [maxIntervalHours, setMaxIntervalHours] = React.useState(String(backup.maxIntervalHours ?? 24));
      const [dailyAt, setDailyAt] = React.useState(backup.dailyAt || '03:00');
      const [status, setStatus] = React.useState('');
      const [manualStatus, setManualStatus] = React.useState('');
      const [manualPending, setManualPending] = React.useState(false);
      const [manualToken, setManualToken] = React.useState('');
      const [pollError, setPollError] = React.useState('');

      React.useEffect(() => {
        const next = (form && form.state && form.state.value && form.state.value.backup) || {};
        setEnabled(next.enabled === true);
        setOutDir(next.outDir || '');
        setKeep(String(next.keep ?? 0));
        setMaxIntervalHours(String(next.maxIntervalHours ?? 24));
        setDailyAt(next.dailyAt || '03:00');
      }, [form && form.state && form.state.revision]);

      React.useEffect(() => {
        if (!manualPending || manualToken === '' || listDirectory === undefined) return undefined;
        const statusPath = outDir.replace(/[\\/]+$/, '') + '\\agentmemory-status';
        const statusPaths = [statusPath, statusPath.replace(/\\/g, '/')];
        let stopped = false;
        const tick = async () => {
          if (stopped) return;
          try {
            let listing;
            let lastError;
            for (const candidate of statusPaths) {
              try {
                listing = await listDirectory(candidate);
                break;
              } catch (error) {
                lastError = error;
              }
            }
            if (listing === undefined) throw lastError;
            const names = listing.entries.map((entry) => entry.name);
            if (names.includes('done-' + manualToken)) {
              stopped = true;
              setManualPending(false);
              setPollError('');
              setManualStatus('备份已完成');
            } else if (names.includes('failed-' + manualToken)) {
              stopped = true;
              setManualPending(false);
              setManualStatus('备份失败');
            }
          } catch {
            // The status directory may not exist until the backup starts.
          }
        };
        void tick();
        const timer = setInterval(tick, 700);
        timer.unref?.();
        return () => { stopped = true; clearInterval(timer); };
      }, [manualPending, manualToken, outDir, listDirectory]);

      React.useEffect(() => {
        if (!manualPending) return undefined;
        const timer = setTimeout(() => {
          setManualPending(false);
          setManualStatus('未收到完成状态' +
            (listDirectory === undefined ? '（目录服务不可用）' : '') +
            (pollError === '' ? '' : `（${pollError}）`) +
            '，请检查 H 盘备份目录');
        }, 20000);
        return () => clearTimeout(timer);
      }, [manualPending, pollError]);

      if (props.view === 'summary') {
        return h('span', null, backup.enabled === true
          ? `自动备份已启用 · ${backup.outDir || '未设置目录'} · 每日 ${backup.dailyAt || '03:00'}`
          : '自动备份未启用');
      }
      if (!form) {
        return h('div', { style: { color: 'var(--dsw-alias-text-secondary, #999)' } }, '备份配置尚不可用');
      }

      const disabled = form.state.writable !== true;
      const inputStyle = {
        boxSizing: 'border-box',
        width: '100%',
        padding: '8px 10px',
        borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border, #444)',
        background: 'var(--dsw-alias-bg-secondary, #1b1b1b)',
        color: 'var(--dsw-alias-text-primary, #e6e6e6)',
      };
      const manualBackup = async () => {
        if (!enabled) return;
        const saved = await save(false);
        if (!saved) return;
        const token = String(Date.now());
        setManualToken(token);
        setManualPending(true);
        setManualStatus('正在备份…');
        try {
          const accepted = await form.mutate([
            { op: 'set', path: ['backup', 'request'], value: token },
          ]);
          if (!accepted) {
            setManualPending(false);
            setManualStatus('手动备份请求被拒绝');
          }
        } catch (error) {
          setManualPending(false);
          setManualStatus(error && error.message ? error.message : '手动备份请求失败');
        }
      };

      const save = async (announce = true) => {
        const keepNumber = Number(keep);
        const intervalNumber = Number(maxIntervalHours);
        if (!Number.isInteger(keepNumber) || keepNumber < 0) {
          setStatus('保留份数必须是非负整数');
          return false;
        }
        if (!Number.isInteger(intervalNumber) || intervalNumber < 0) {
          setStatus('检查间隔必须是非负整数');
          return false;
        }
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(dailyAt)) {
          setStatus('时间必须使用 HH:MM');
          return false;
        }
        if (announce) setStatus('保存中…');
        try {
          const accepted = await form.mutate([
            { op: 'set', path: ['backup', 'enabled'], value: enabled },
            { op: 'set', path: ['backup', 'outDir'], value: outDir },
            { op: 'set', path: ['backup', 'keep'], value: keepNumber },
            { op: 'set', path: ['backup', 'maxIntervalHours'], value: intervalNumber },
            { op: 'set', path: ['backup', 'dailyAt'], value: dailyAt },
          ]);
          if (announce) setStatus(accepted ? '已保存' : `保存被拒绝（status=${form.state.status}, writable=${form.state.writable}）`);
          return accepted;
        } catch (error) {
          if (announce) setStatus(error && error.message ? error.message : '保存失败');
          return false;
        }
      };

      return h('section', {
        style: {
          border: '1px solid var(--dsw-alias-border, #333)',
          borderRadius: '12px',
          padding: '16px',
          marginTop: '8px',
          background: 'var(--dsw-alias-bg-secondary, #171717)',
        },
      },
        h('h3', { style: { margin: '0 0 12px', fontSize: '15px' } }, '自动备份'),
        field('启用自动备份', h('input', {
          type: 'checkbox',
          checked: enabled,
          disabled: disabled,
          onChange: (event) => setEnabled(event.target.checked),
        })),
        field('备份目录', h('div', { style: { display: 'flex', gap: '8px' } },
          h('input', {
            type: 'text',
            value: outDir,
            disabled: disabled,
            placeholder: 'D:\\AgentMemoryBackups\\feiyu',
            style: inputStyle,
            onChange: (event) => setOutDir(event.target.value),
          }),
          pickDirectory === undefined ? null : h('button', {
            type: 'button',
            disabled: disabled,
            onClick: async () => {
              try {
                const picked = await pickDirectory();
                if (picked) setOutDir(picked);
              } catch (error) {
                setStatus(error && error.message ? error.message : '选择目录失败');
              }
            },
            style: {
              flex: '0 0 auto',
              padding: '8px 12px',
              borderRadius: '8px',
              border: '1px solid var(--dsw-alias-border, #444)',
              background: 'transparent',
              color: 'var(--dsw-alias-text-primary, #e6e6e6)',
              cursor: disabled ? 'default' : 'pointer',
            },
          }, '选择…'),
        ), '必须位于记忆仓库之外。'),
        field('每日备份时间', h('input', {
          type: 'time',
          value: dailyAt,
          disabled: disabled,
          style: inputStyle,
          onChange: (event) => setDailyAt(event.target.value),
        }), '电脑关机时会错过；下次启动时由遗漏检查补跑。'),
        field('保留份数', h('input', {
          type: 'number',
          min: 0,
          value: keep,
          disabled: disabled,
          style: inputStyle,
          onChange: (event) => setKeep(event.target.value),
        }), '0 表示保留全部。'),
        field('启动检查间隔（小时）', h('input', {
          type: 'number',
          min: 0,
          value: maxIntervalHours,
          disabled: disabled,
          style: inputStyle,
          onChange: (event) => setMaxIntervalHours(event.target.value),
        }), '启动时若最近备份超过该间隔，会立即补备份。'),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '12px' } },
          h('button', {
            type: 'button',
            disabled: disabled || !enabled || manualPending,
            onClick: manualBackup,
            style: {
              padding: '8px 14px',
              borderRadius: '8px',
              border: '1px solid var(--dsw-alias-border, #444)',
              background: 'transparent',
              color: 'var(--dsw-alias-text-primary, #e6e6e6)',
              cursor: disabled || !enabled || manualPending ? 'default' : 'pointer',
            },
          }, '立即进行一次手动备份'),
          h('span', {
            style: { color: 'var(--dsw-alias-text-secondary, #999)', fontSize: '12px' },
          }, manualStatus),
        ),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '12px', marginTop: '12px' } },
          h('button', {
            type: 'button',
            disabled: disabled || status === '保存中…',
            onClick: save,
            style: {
              padding: '8px 14px',
              borderRadius: '8px',
              border: '1px solid var(--dsw-alias-accent, #4d7cff)',
              background: 'var(--dsw-alias-accent, #4d7cff)',
              color: '#fff',
              cursor: disabled ? 'default' : 'pointer',
            },
          }, '保存'),
          h('span', {
            style: { color: 'var(--dsw-alias-text-secondary, #999)', fontSize: '12px' },
          }, status),
        ),
      );
    }

    class Boundary extends React.Component {
      constructor(props) { super(props); this.state = { error: undefined }; }
      static getDerivedStateFromError(error) { return { error }; }
      render() {
        if (this.state.error) {
          return h('pre', {
            style: {
              margin: 0,
              padding: '12px',
              whiteSpace: 'pre-wrap',
              color: 'var(--dsw-alias-danger, #ff6b6b)',
              background: 'var(--dsw-alias-bg-secondary, #171717)',
              borderRadius: '8px',
              fontSize: '12px',
            },
          }, String(this.state.error && (this.state.error.stack || this.state.error.message || this.state.error)));
        }
        return this.props.children;
      }
    }

    return {
      inject: ['slots', 'configForms', 'uiWorkspace'],
      apply(ctx) {
        const uiWorkspace = ctx.uiWorkspace;
        const pickDirectory = () => uiWorkspace.pickDirectory();
        const listDirectory = (path) => uiWorkspace.listDirectory(path);
        function ConfigPage(props) {
          return h(Boundary, null, h(AgentMemoryConfig, { ...props, pickDirectory, listDirectory }));
        }
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: KEY,
        }, ConfigPage));

        function SettingsPage() {
          try {
            const ids = [KEY, 'include:agentmemory', 'agentmemory'];
            const forms = ids.map((id) => ({ id, form: ctx.configForms.get(id) }));
            const [, setRevision] = React.useState(0);
            React.useEffect(() => {
              const offs = forms.map(({ form }) => form.subscribe(() => setRevision((value) => value + 1)));
              return () => { for (const off of offs) off(); };
            }, []);
            const selected = forms.find(({ form }) => {
              const snapshot = form.getSnapshot();
              if (snapshot.status !== 'ready' || !snapshot.value || typeof snapshot.value !== 'object') return false;
              return snapshot.value.backup !== undefined || snapshot.value.presetBindingsPath !== undefined;
            }) || forms.find(({ form }) => form.getSnapshot().status === 'ready') || forms[0];
            const snapshot = selected.form.getSnapshot();
            if (snapshot.status !== 'ready') {
              return h('div', { style: { color: 'var(--dsw-alias-text-secondary, #999)' } },
                'AgentMemory 配置尚不可用：' + forms.map(({ id, form }) => id + '=' + form.getSnapshot().status).join(', '));
            }
            return h(Boundary, null, h(AgentMemoryConfig, {
              view: 'page',
              pickDirectory,
              listDirectory,
              form: { state: snapshot, mutate: (ops, revision) => selected.form.mutate(ops, revision) },
            }));
          } catch (error) {
            return h('pre', {
              style: {
                margin: 0,
                padding: '12px',
                whiteSpace: 'pre-wrap',
                color: 'var(--dsw-alias-danger, #ff6b6b)',
                background: 'var(--dsw-alias-bg-secondary, #171717)',
                borderRadius: '8px',
                fontSize: '12px',
              },
            }, String(error && (error.stack || error.message || error)));
          }
        }

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'agentmemory',
          order: 50,
          label: 'AgentMemory',
        }, SettingsPage));
      },
    };
  },
});
