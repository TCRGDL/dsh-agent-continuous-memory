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
      const init = value.init || {};
      const [initTarget, setInitTarget] = React.useState(init.target || '');
      const [initAgentId, setInitAgentId] = React.useState(init.agent_id || '');
      const [initStatus, setInitStatus] = React.useState('');
      const [enabled, setEnabled] = React.useState(backup.enabled === true);
      const [outDir, setOutDir] = React.useState(backup.outDir || '');
      const [keep, setKeep] = React.useState(String(backup.keep ?? 0));
      const [maxIntervalHours, setMaxIntervalHours] = React.useState(String(backup.maxIntervalHours ?? 24));
      const [dailyAt, setDailyAt] = React.useState(backup.dailyAt || '03:00');
      const [status, setStatus] = React.useState('');
      const [manualStatus, setManualStatus] = React.useState('');
      const [manualPending, setManualPending] = React.useState(false);
      const [tab, setTab] = React.useState('init');

      React.useEffect(() => {
        const next = (form && form.state && form.state.value && form.state.value.backup) || {};
        setEnabled(next.enabled === true);
        setOutDir(next.outDir || '');
        setKeep(String(next.keep ?? 0));
        setMaxIntervalHours(String(next.maxIntervalHours ?? 24));
        setDailyAt(next.dailyAt || '03:00');
      }, [form && form.state && form.state.revision]);

      React.useEffect(() => {
        const next = (form && form.state && form.state.value && form.state.value.init) || {};
        setInitTarget(next.target || '');
        setInitAgentId(next.agent_id || '');
      }, [form && form.state && form.state.revision]);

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
      const createRepo = async () => {
        if (disabled) return;
        if (initTarget.trim() === '' || initAgentId.trim() === '') {
          setInitStatus('请填写仓库路径和 Agent ID');
          return;
        }
        setInitStatus('提交中…');
        try {
          const accepted = await form.mutate([
            { op: 'set', path: ['init', 'target'], value: initTarget.trim() },
            { op: 'set', path: ['init', 'agent_id'], value: initAgentId.trim() },
            { op: 'set', path: ['init', 'request'], value: String(Date.now()) },
          ]);
          setInitStatus(accepted ? '已请求创建，请检查目标目录' : '创建请求被拒绝');
        } catch (error) {
          setInitStatus(error && error.message ? error.message : '创建请求失败');
        }
      };

      const manualBackup = async () => {        if (!enabled) return;
        const saved = await save(false);
        if (!saved) return;
        const token = String(Date.now());
        setManualPending(true);
        setManualStatus('正在备份…');
        try {
          const accepted = await form.mutate([
            { op: 'set', path: ['backup', 'request'], value: token },
          ]);
          setManualPending(false);
          setManualStatus(accepted ? '备份已完成' : '手动备份请求被拒绝');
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
        h('div', { style: { display: 'flex', gap: '8px', marginBottom: '16px' } },
          ['init', 'backup'].map((item) => h('button', {
            key: item,
            type: 'button',
            onClick: () => setTab(item),
            style: {
              padding: '7px 14px',
              borderRadius: '8px',
              border: '1px solid ' + (tab === item ? 'var(--dsw-alias-accent, #4d7cff)' : 'var(--dsw-alias-border, #444)'),
              background: tab === item ? 'var(--dsw-alias-accent, #4d7cff)' : 'transparent',
              color: tab === item ? '#fff' : 'var(--dsw-alias-text-secondary, #999)',
              cursor: 'pointer',
            },
          }, item === 'init' ? '创建 / Agent' : '备份')),
        ),
        h('div', { style: { display: tab === 'init' ? 'block' : 'none' } },
        h('h3', { style: { margin: '0 0 12px', fontSize: '15px' } }, '创建记忆仓库'),
        field('仓库路径', h('div', { style: { display: 'flex', gap: '8px' } },
          h('input', {
            type: 'text',
            value: initTarget,
            disabled: disabled,
            placeholder: 'C:\\Users\\<you>\\AgentMemory\\<agent_id>',
            style: inputStyle,
            onChange: (event) => setInitTarget(event.target.value),
          }),
          pickDirectory === undefined ? null : h('button', {
            type: 'button',
            disabled: disabled,
            onClick: async () => {
              try {
                const picked = await pickDirectory();
                if (picked) setInitTarget(picked);
              } catch (error) {
                setInitStatus(error && error.message ? error.message : '选择目录失败');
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
        ), '目标必须不存在或为空；不会覆盖已有仓库。'),
        field('Agent ID', h('input', {
          type: 'text',
          value: initAgentId,
          disabled: disabled,
          placeholder: 'feiyu',
          style: inputStyle,
          onChange: (event) => setInitAgentId(event.target.value),
        }), '只允许小写字母、数字、下划线或短横线。'),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '18px' } },
          h('button', {
            type: 'button',
            disabled: disabled,
            onClick: createRepo,
            style: {
              padding: '8px 14px',
              borderRadius: '8px',
              border: '1px solid var(--dsw-alias-accent, #4d7cff)',
              background: 'var(--dsw-alias-accent, #4d7cff)',
              color: '#fff',
              cursor: disabled ? 'default' : 'pointer',
            },
          }, '创建记忆仓库'),
          h('span', {
            style: { color: 'var(--dsw-alias-text-secondary, #999)', fontSize: '12px' },
          }, initStatus),
        ),
        ),
        h('div', { style: { display: tab === 'backup' ? 'block' : 'none' } },
        h('h3', { style: { margin: '0 0 12px', fontSize: '15px' } }, '备份（所有已绑定仓库）'),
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
        ), '所有已绑定仓库都备份到这个目录；必须位于各仓库之外。'),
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
